import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import type { Hub } from "./hub.ts";

export type TunnelMode = "none" | "quick" | "named";
export type TunnelStatus = "stopped" | "starting" | "connected" | "error";

export interface TunnelState {
  mode: TunnelMode;
  status: TunnelStatus;
  /** Quick Tunnel 分配的地址，或 Named Tunnel 的 https://<主机名>。 */
  url?: string;
  error?: string;
  since: number;
  /** cloudflared 最近的输出（已去掉 token）。 */
  log: string[];
  /** 当前 cloudflared 与 Cloudflare 边缘的连接数。 */
  connections: number;
}

export interface TunnelSettings {
  mode: TunnelMode;
  hostname?: string;
  token?: string;
}

const MAX_LOG = 60;
const STARTUP_TIMEOUT_MS = 90_000;
const RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000];

export function findCloudflared(configured?: string): string {
  if (configured) return configured;
  const binName = process.platform === "win32" ? "cloudflared.exe" : "cloudflared";
  const bundled = [
    process.env.PI_MCP_BRIDGE_CLOUDFLARED,
    path.join(path.dirname(process.execPath), binName),
  ].filter((c): c is string => Boolean(c));
  const candidates = process.platform === "win32"
    ? [
        ...bundled,
        path.join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "cloudflared", "cloudflared.exe"),
        path.join(process.env.ProgramFiles ?? "C:\\Program Files", "cloudflared", "cloudflared.exe"),
        path.join(process.env.LOCALAPPDATA ?? "", "Microsoft", "WinGet", "Links", "cloudflared.exe"),
      ]
    : bundled;
  return candidates.find((c) => c && existsSync(c)) ?? "cloudflared";
}

/** 查询 cloudflared 版本；找不到时返回 undefined。 */
export function cloudflaredVersion(bin: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(bin, ["--version"], { windowsHide: true, timeout: 10_000 }, (error, stdout) => {
      if (error) resolve(undefined);
      else resolve(stdout.trim().split("\n")[0]?.trim());
    });
  });
}

/**
 * 托管 cloudflared 进程。模式和参数可以在运行中切换（面板里保存后调用 apply）。
 * Named Tunnel 意外退出时按退避时间自动重启；Quick Tunnel 不自动重试，避免触发 trycloudflare 的 429 限流。
 */
export class TunnelManager {
  private child?: ChildProcess;
  private settings: TunnelSettings = { mode: "none" };
  private startTimer?: NodeJS.Timeout;
  private retryTimer?: NodeJS.Timeout;
  private retries = 0;
  private generation = 0;
  readonly state: TunnelState = { mode: "none", status: "stopped", since: Date.now(), log: [], connections: 0 };
  private readonly bin: string;
  private readonly port: number;
  private readonly hub: Hub;

  constructor(options: { port: number; cloudflaredPath?: string; hub: Hub }) {
    this.bin = findCloudflared(options.cloudflaredPath);
    this.port = options.port;
    this.hub = options.hub;
  }

  get binary(): string {
    return this.bin;
  }

  /** 按新设置重启隧道。 */
  apply(settings: TunnelSettings): void {
    this.settings = { ...settings };
    this.retries = 0;
    this.launch();
  }

  /** 用当前设置重新连接。 */
  restart(): void {
    this.retries = 0;
    this.launch();
  }

  stop(): void {
    this.generation++;
    clearTimeout(this.startTimer);
    clearTimeout(this.retryTimer);
    this.kill();
    this.set({ status: "stopped", error: undefined, url: this.settings.mode === "named" && this.settings.hostname ? `https://${this.settings.hostname}` : undefined, connections: 0 });
  }

  /** 公网地址的主机名：Named 用配置的主机名；Quick 用分配到的地址。 */
  publicHost(): string | undefined {
    if (this.settings.mode === "named") return this.settings.hostname || undefined;
    if (this.settings.mode === "quick" && this.state.url) return new URL(this.state.url).host;
    return undefined;
  }

  private kill(): void {
    const child = this.child;
    this.child = undefined;
    if (!child || child.exitCode !== null) return;
    try {
      if (process.platform === "win32" && child.pid) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      else child.kill();
    } catch {
      // 进程可能已经退出
    }
  }

  private set(patch: Partial<TunnelState>): void {
    const statusChanged = patch.status !== undefined && patch.status !== this.state.status;
    Object.assign(this.state, patch);
    if (statusChanged) this.state.since = Date.now();
    this.hub.changed("tunnel");
  }

  private append(text: string): void {
    const token = this.settings.token;
    for (const raw of text.split(/\r?\n/)) {
      let line = raw.trim();
      if (!line) continue;
      if (token) line = line.split(token).join("<token>");
      line = line.replace(/eyJ[A-Za-z0-9_-]{20,}={0,2}/g, "<token>");
      this.state.log.push(line.length > 400 ? `${line.slice(0, 400)}…` : line);
    }
    if (this.state.log.length > MAX_LOG) this.state.log.splice(0, this.state.log.length - MAX_LOG);
  }

  private launch(): void {
    const gen = ++this.generation;
    clearTimeout(this.startTimer);
    clearTimeout(this.retryTimer);
    this.kill();
    const { mode, hostname, token } = this.settings;
    this.state.log = [];
    this.set({ mode, connections: 0, error: undefined, url: mode === "named" && hostname ? `https://${hostname}` : undefined });
    if (mode === "none") {
      this.set({ status: "stopped" });
      return;
    }
    if (mode === "named" && !token) {
      this.set({ status: "error", error: "还没有填写 Tunnel Token。在 Cloudflare 后台的隧道页面复制连接器 token 后粘贴到这里。" });
      return;
    }
    if (mode === "named" && !hostname) {
      this.set({ status: "error", error: "还没有填写公网主机名（Cloudflare 里给这个隧道配置的 Published application 主机名）。" });
      return;
    }

    const args = mode === "quick" ? ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${this.port}`] : ["tunnel", "--no-autoupdate", "run"];
    // Named Tunnel 的 token 通过环境变量传递，不出现在进程命令行里。
    const env = mode === "named" ? { ...process.env, TUNNEL_TOKEN: token } : process.env;
    let child: ChildProcess;
    try {
      child = spawn(this.bin, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env });
    } catch (error) {
      this.set({ status: "error", error: `无法启动 cloudflared（${this.bin}）：${error instanceof Error ? error.message : String(error)}` });
      return;
    }
    this.child = child;
    this.set({ status: "starting" });
    const startTimer = setTimeout(() => {
      if (gen === this.generation && this.state.status === "starting") {
        this.set({ status: "error", error: "cloudflared 在 90 秒内没有连上 Cloudflare。检查网络或代理是否允许访问 Cloudflare（QUIC/UDP 7844 或 HTTP/2 TCP 7844）。" });
      }
    }, STARTUP_TIMEOUT_MS);
    startTimer.unref();
    this.startTimer = startTimer;

    const onData = (chunk: Buffer) => {
      if (gen !== this.generation) return;
      const text = chunk.toString();
      this.append(text);
      if (mode === "quick" && !this.state.url) {
        const url = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(text)?.[0];
        if (url) this.set({ url });
      }
      const registered = (text.match(/Registered tunnel connection/gi) ?? []).length;
      const lost = (text.match(/(Connection terminated|Unregistered tunnel connection|Lost connection)/gi) ?? []).length;
      if (registered || lost) {
        const connections = Math.max(0, this.state.connections + registered - lost);
        if (connections > 0 && (mode === "named" || this.state.url)) {
          clearTimeout(startTimer);
          this.retries = 0;
          this.set({ status: "connected", connections, error: undefined });
        } else {
          this.set({ connections });
        }
      } else {
        this.hub.changed("tunnel");
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("error", (error) => {
      if (gen !== this.generation) return;
      clearTimeout(startTimer);
      const notFound = (error as NodeJS.ErrnoException).code === "ENOENT";
      const installHint = process.platform === "win32"
        ? "安装命令：winget install --id Cloudflare.cloudflared，或把 cloudflared.exe 放到程序旁的 runtime\\ 目录，然后点“重新连接”。"
        : "请先安装 cloudflared（例如 macOS：brew install cloudflared），装好后点“重新连接”。";
      this.set({
        status: "error",
        error: notFound ? `找不到 cloudflared。${installHint}` : `cloudflared 启动失败：${error.message}`,
      });
    });
    child.once("exit", (code) => {
      if (gen !== this.generation) return;
      clearTimeout(startTimer);
      this.child = undefined;
      const tail = this.state.log.slice(-3).join(" ");
      const hint = /status 429/.test(tail)
        ? "trycloudflare.com 限流（HTTP 429）：同一出口 IP 短时间内申请了太多临时隧道。换个代理节点、稍后再试，或改用 Named Tunnel。"
        : /Unauthorized|invalid.*token|failed to unmarshal|token/i.test(tail) && mode === "named"
          ? "Tunnel Token 无效或已被删除。请在 Cloudflare 后台重新复制 token。"
          : `cloudflared 退出（代码 ${code}）。${tail}`;
      this.set({ status: "error", error: hint, connections: 0 });
      if (mode === "named" && this.retries < RETRY_DELAYS_MS.length) {
        const delay = RETRY_DELAYS_MS[this.retries++]!;
        this.append(`[pi-mcp-bridge] ${delay / 1000} 秒后自动重连（第 ${this.retries} 次）`);
        this.retryTimer = setTimeout(() => {
          if (gen === this.generation) this.launch();
        }, delay);
        this.retryTimer.unref();
      }
    });
  }
}
