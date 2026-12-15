import { spawn, type ChildProcess } from "node:child_process";
import os from "node:os";
import { expandHome } from "./config.ts";

export interface McpServerSpec {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** 远程 MCP（url / serverUrl）暂不支持，只用于在面板里提示。 */
  url?: string;
}

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: Record<string, unknown>;
}

export type McpServerStatus = "stopped" | "starting" | "running" | "error";

const PROTOCOL_VERSION = "2025-06-18";

function quoteWinArg(arg: string): string {
  return /[\s"&|<>^]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg;
}

/** 通过 stdio（换行分隔的 JSON-RPC）连接一个本机 MCP 服务器。 */
export class StdioMcpClient {
  readonly name: string;
  private readonly spec: McpServerSpec;
  private child?: ChildProcess;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private buffer = "";
  private starting?: Promise<void>;
  stderrTail = "";
  status: McpServerStatus = "stopped";
  error?: string;
  tools: McpToolInfo[] = [];
  instructions = "";
  capabilities: Record<string, unknown> = {};
  serverInfo?: { name?: string; version?: string };
  lastUsed = 0;
  startedAt = 0;
  private readonly onChange: () => void;

  constructor(name: string, spec: McpServerSpec, onChange: () => void) {
    this.name = name;
    this.spec = spec;
    this.onChange = onChange;
  }

  get running(): boolean {
    return this.status === "running";
  }

  start(timeoutMs = 30_000): Promise<void> {
    if (this.status === "running") return Promise.resolve();
    this.starting ??= this.startInner(timeoutMs)
      .catch((error: unknown) => {
        this.kill();
        this.status = "error";
        this.error = error instanceof Error ? error.message : String(error);
        throw error;
      })
      .finally(() => {
        this.starting = undefined;
        this.onChange();
      });
    return this.starting;
  }

  private async startInner(timeoutMs: number): Promise<void> {
    if (!this.spec.command) throw new Error(this.spec.url ? "远程（URL）MCP 服务器暂不支持，只支持本机命令启动的服务器。" : "缺少 command。");
    this.status = "starting";
    this.error = undefined;
    this.stderrTail = "";
    this.onChange();
    const command = expandHome(this.spec.command);
    const args = (this.spec.args ?? []).map(String);
    const env = { ...process.env, ...(this.spec.env ?? {}) };
    const cwd = this.spec.cwd ? expandHome(this.spec.cwd) : os.homedir();
    // .cmd / .bat / npx 这类需要经过 shell；.exe 直接启动。
    const useShell = process.platform === "win32" && !/\.(exe|com)$/i.test(command);
    const child = useShell
      ? spawn([command, ...args].map(quoteWinArg).join(" "), { cwd, env, shell: true, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
      : spawn(command, args, { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    this.child = child;
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => this.onStdout(chunk));
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-4000);
    });
    child.on("error", (error) => this.onExit(child, `无法启动：${error.message}`));
    child.on("exit", (code, signal) => this.onExit(child, `已退出（代码 ${code}${signal ? `，信号 ${signal}` : ""}）`));

    const init = (await this.request("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "pi-mcp-bridge", version: "0.3.0" } }, timeoutMs)) as {
      capabilities?: Record<string, unknown>;
      instructions?: string;
      serverInfo?: { name?: string; version?: string };
    };
    this.capabilities = init?.capabilities ?? {};
    this.instructions = typeof init?.instructions === "string" ? init.instructions : "";
    this.serverInfo = init?.serverInfo;
    this.notify("notifications/initialized");
    await this.refreshTools(timeoutMs);
    this.status = "running";
    this.startedAt = Date.now();
    this.lastUsed = Date.now();
  }

  async refreshTools(timeoutMs = 30_000): Promise<void> {
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const result = (await this.request("tools/list", cursor ? { cursor } : {}, timeoutMs)) as { tools?: McpToolInfo[]; nextCursor?: string };
      if (Array.isArray(result?.tools)) tools.push(...result.tools);
      cursor = result?.nextCursor;
      if (!cursor) break;
    }
    this.tools = tools;
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message: { id?: number | string; method?: string; result?: unknown; error?: { message?: string; code?: number } };
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.id !== undefined && message.method === undefined) {
        const waiter = this.pending.get(Number(message.id));
        if (!waiter) continue;
        this.pending.delete(Number(message.id));
        clearTimeout(waiter.timer);
        if (message.error) waiter.reject(new Error(`${message.error.message ?? "MCP error"}（code ${message.error.code}）`));
        else waiter.resolve(message.result);
      } else if (message.id !== undefined && typeof message.method === "string") {
        // 服务器发来的请求：只应答 ping，其余能力（sampling、roots 等）未声明。
        if (message.method === "ping") this.send({ jsonrpc: "2.0", id: message.id, result: {} });
        else this.send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Not supported by pi-mcp-bridge" } });
      }
    }
  }

  private onExit(child: ChildProcess, reason: string): void {
    if (this.child !== child) return;
    this.child = undefined;
    const detail = this.stderrTail.trim() ? `\n${this.stderrTail.trim().slice(-800)}` : "";
    if (this.status !== "stopped") {
      this.status = "error";
      this.error = `${reason}${detail}`;
    }
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`MCP 服务器 ${this.name} ${reason}`));
    }
    this.pending.clear();
    this.onChange();
  }

  private send(message: unknown): void {
    if (!this.child?.stdin?.writable) throw new Error(`MCP 服务器 ${this.name} 没有运行。`);
    this.child.stdin.write(JSON.stringify(message) + "\n");
  }

  private notify(method: string, params?: unknown): void {
    try {
      this.send(params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params });
    } catch {
      // 进程已退出
    }
  }

  request(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.notify("notifications/cancelled", { requestId: id, reason: "timeout" });
        reject(new Error(`MCP 服务器 ${this.name} 在 ${Math.round(timeoutMs / 1000)} 秒内没有响应 ${method}。`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      if (signal) {
        const onAbort = () => {
          if (!this.pending.has(id)) return;
          clearTimeout(timer);
          this.pending.delete(id);
          this.notify("notifications/cancelled", { requestId: id, reason: "cancelled" });
          reject(new Error("已取消"));
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
      try {
        this.send({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error as Error);
      }
    });
  }

  async call(tool: string, args: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    await this.start();
    this.lastUsed = Date.now();
    try {
      return await this.request("tools/call", { name: tool, arguments: args }, timeoutMs, signal);
    } finally {
      this.lastUsed = Date.now();
    }
  }

  async readResource(uri: string, timeoutMs: number): Promise<unknown> {
    await this.start();
    this.lastUsed = Date.now();
    return this.request("resources/read", { uri }, timeoutMs);
  }

  stop(): void {
    this.status = "stopped";
    this.error = undefined;
    this.kill();
    this.onChange();
  }

  private kill(): void {
    const child = this.child;
    this.child = undefined;
    if (!child) return;
    try {
      child.stdin?.end();
    } catch {
      // 忽略
    }
    try {
      if (process.platform === "win32" && child.pid) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      else child.kill();
    } catch {
      // 忽略
    }
  }
}
