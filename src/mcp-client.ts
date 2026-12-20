import { spawn, type ChildProcess } from "node:child_process";
import os from "node:os";
import { expandHome } from "./config.ts";

export type McpTransport = "stdio" | "http" | "sse";

export interface McpServerSpec {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** 远程 MCP 地址（url / serverUrl / httpUrl / sseUrl）。 */
  url?: string;
  /** 远程 MCP 的自定义请求头（例如 Authorization、x-api-key）。 */
  headers?: Record<string, string>;
  /** 显式指定的传输协议；远程服务器留空时先尝试 Streamable HTTP，失败再回退 Legacy SSE。 */
  transport?: McpTransport;
}

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: Record<string, unknown>;
}

export type McpServerStatus = "stopped" | "starting" | "running" | "error";

export interface McpClient {
  readonly name: string;
  readonly running: boolean;
  /** 实际生效的传输方式（远程服务器在连接后确定为 http 或 sse）。 */
  readonly transport: McpTransport;
  status: McpServerStatus;
  error?: string;
  tools: McpToolInfo[];
  instructions: string;
  capabilities: Record<string, unknown>;
  serverInfo?: { name?: string; version?: string };
  lastUsed: number;
  startedAt: number;
  start(timeoutMs?: number): Promise<void>;
  refreshTools(timeoutMs?: number): Promise<void>;
  call(tool: string, args: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown>;
  readResource(uri: string, timeoutMs: number): Promise<unknown>;
  stop(): void;
}

const PROTOCOL_VERSION = "2025-06-18";
const CLIENT_INFO = { name: "pi-mcp-bridge", version: "0.3.0" };

function quoteWinArg(arg: string): string {
  return /[\s"&|<>^]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg;
}

/** 根据配置创建本机 stdio 或远程 HTTP/SSE MCP 客户端。 */
export function createMcpClient(name: string, spec: McpServerSpec, onChange: () => void): McpClient {
  if (spec.command) return new StdioMcpClient(name, spec, onChange);
  return new RemoteMcpClient(name, spec, onChange);
}

/** 通过 stdio（换行分隔的 JSON-RPC）连接一个本机 MCP 服务器。 */
export class StdioMcpClient implements McpClient {
  readonly name: string;
  readonly transport: McpTransport = "stdio";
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
    if (!this.spec.command) throw new Error("缺少 command。");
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

    const init = (await this.request("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO }, timeoutMs)) as {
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
      let message: JsonRpcMessage;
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

interface JsonRpcMessage {
  id?: number | string | null;
  method?: string;
  result?: unknown;
  error?: { message?: string; code?: number };
}

interface SseEvent {
  event: string;
  data: string;
}

class HttpStatusError extends Error {
  readonly status: number;
  readonly body: string;
  readonly wwwAuthenticate?: string;
  constructor(status: number, body: string, wwwAuthenticate?: string) {
    const hint = status === 401 || status === 403
      ? `（需要认证：请在配置文件中为该服务器添加 headers，如 Authorization${wwwAuthenticate ? `；${wwwAuthenticate}` : ""}）`
      : "";
    const detail = body.trim() ? `：${body.trim().slice(0, 300)}` : "";
    super(`HTTP ${status}${hint}${detail}`);
    this.status = status;
    this.body = body;
    this.wwwAuthenticate = wwwAuthenticate;
  }
}

class SessionExpiredError extends Error {
  constructor() {
    super("远程 MCP 会话已过期");
  }
}

/** 增量解析 SSE 字节流；每次收到完整事件块时调用 onEvent，返回 true 表示提前停止读取。 */
async function readSseStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: SseEvent) => boolean | void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName = "";
  let dataLines: string[] = [];

  const flush = (): boolean => {
    if (dataLines.length === 0) {
      eventName = "";
      return false;
    }
    const ev: SseEvent = { event: eventName || "message", data: dataLines.join("\n") };
    eventName = "";
    dataLines = [];
    return onEvent(ev) === true;
  };

  const processLine = (rawLine: string): boolean => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") return flush();
    if (line.startsWith(":")) return false;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") eventName = value;
    else if (field === "data") dataLines.push(value);
    return false;
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const rawLine = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (processLine(rawLine)) {
          await reader.cancel().catch(() => {});
          return;
        }
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0 && processLine(buffer)) return;
    flush();
  } finally {
    reader.releaseLock();
  }
}

function rpcErrorText(err: { message?: string; code?: number }): string {
  return `${err.message ?? "MCP error"}${err.code !== undefined ? `（code ${err.code}）` : ""}`;
}

function findRpcReply(payload: unknown, id: number): { found: true; result?: unknown; error?: { message?: string; code?: number } } | { found: false } {
  const list = Array.isArray(payload) ? payload : [payload];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const msg = item as JsonRpcMessage;
    if (msg.id !== undefined && msg.id !== null && Number(msg.id) === id && msg.method === undefined) {
      return { found: true, result: msg.result, error: msg.error };
    }
  }
  return { found: false };
}

/**
 * 通过远程 HTTP（Streamable HTTP）或 Legacy HTTP+SSE 连接一个远程 MCP 服务器。
 * - 默认优先尝试 Streamable HTTP（POST JSON / SSE 响应，支持 Mcp-Session-Id 与 404 会话过期自动重连）；
 * - 未显式指定为 http 时，若握手遇到 405/404/400/501 等不支持 POST 的响应，自动回退到 Legacy HTTP+SSE。
 */
export class RemoteMcpClient implements McpClient {
  readonly name: string;
  private readonly spec: McpServerSpec;
  private activeTransport: "http" | "sse";
  private nextId = 1;
  private starting?: Promise<void>;
  private sessionId?: string;
  private protocolVersion?: string;
  /** Legacy SSE 状态 */
  private sseAbort?: AbortController;
  private sseEndpoint?: string;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  /** 停止时中止所有在途请求 */
  private runAbort = new AbortController();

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
    this.activeTransport = spec.transport === "sse" ? "sse" : "http";
    this.onChange = onChange;
  }

  get running(): boolean {
    return this.status === "running";
  }

  get transport(): McpTransport {
    return this.activeTransport;
  }

  start(timeoutMs = 30_000): Promise<void> {
    if (this.status === "running") return Promise.resolve();
    this.starting ??= this.startInner(timeoutMs)
      .catch((error: unknown) => {
        this.teardown(false);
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
    const url = this.spec.url?.trim();
    if (!url) throw new Error("缺少 url。");
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`无效的远程 MCP 地址：${url}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`远程 MCP 地址仅支持 http/https：${url}`);
    }

    this.teardown(false);
    this.runAbort = new AbortController();
    this.status = "starting";
    this.error = undefined;
    this.onChange();

    let init: {
      protocolVersion?: string;
      capabilities?: Record<string, unknown>;
      instructions?: string;
      serverInfo?: { name?: string; version?: string };
    };

    if (this.spec.transport === "sse") {
      init = await this.connectSse(url, timeoutMs);
    } else {
      try {
        init = await this.connectStreamableHttp(url, timeoutMs);
      } catch (error) {
        if (this.shouldFallbackToSse(url, error)) {
          this.sessionId = undefined;
          this.protocolVersion = undefined;
          init = await this.connectSse(url, timeoutMs);
        } else {
          throw error;
        }
      }
    }

    this.protocolVersion = typeof init?.protocolVersion === "string" ? init.protocolVersion : PROTOCOL_VERSION;
    this.capabilities = init?.capabilities ?? {};
    this.instructions = typeof init?.instructions === "string" ? init.instructions : "";
    this.serverInfo = init?.serverInfo;
    await this.notify("notifications/initialized", undefined, Math.min(timeoutMs, 10_000));
    await this.refreshTools(timeoutMs);
    this.status = "running";
    this.startedAt = Date.now();
    this.lastUsed = Date.now();
  }

  private shouldFallbackToSse(url: string, error: unknown): boolean {
    if (this.spec.transport === "http") return false;
    if (!(error instanceof HttpStatusError)) return false;
    // 认证错误直接暴露给用户，不要回退掩盖原因。
    if (error.status === 401 || error.status === 403) return false;
    if (error.status === 405 || error.status === 404 || error.status === 400 || error.status === 501) return true;
    try {
      return /\/sse\/?$/i.test(new URL(url).pathname) && error.status >= 400 && error.status < 500;
    } catch {
      return false;
    }
  }

  private async connectStreamableHttp(url: string, timeoutMs: number): Promise<any> {
    this.activeTransport = "http";
    this.sessionId = undefined;
    this.protocolVersion = undefined;
    return this.requestHttp(url, "initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO }, timeoutMs);
  }

  private async connectSse(url: string, timeoutMs: number): Promise<any> {
    this.activeTransport = "sse";
    this.sseEndpoint = undefined;
    const sseAbort = new AbortController();
    this.sseAbort = sseAbort;
    const onRunAbort = () => sseAbort.abort();
    this.runAbort.signal.addEventListener("abort", onRunAbort, { once: true });

    const headers = this.buildHeaders({ accept: "text/event-stream", "cache-control": "no-cache" });
    const connectTimer = setTimeout(() => sseAbort.abort(new Error("timeout")), timeoutMs);
    let res: Response;
    try {
      res = await fetch(url, { method: "GET", headers, signal: sseAbort.signal });
    } catch (error) {
      clearTimeout(connectTimer);
      this.runAbort.signal.removeEventListener("abort", onRunAbort);
      if (sseAbort.signal.reason instanceof Error && sseAbort.signal.reason.message === "timeout") {
        throw new Error(`连接远程 SSE MCP 服务器 ${this.name} 超时（${Math.round(timeoutMs / 1000)} 秒）。`);
      }
      throw new Error(`连接远程 SSE MCP 服务器 ${this.name} 失败：${error instanceof Error ? error.message : String(error)}`);
    }

    if (!res.ok) {
      clearTimeout(connectTimer);
      this.runAbort.signal.removeEventListener("abort", onRunAbort);
      const body = await res.text().catch(() => "");
      throw new HttpStatusError(res.status, body, res.headers.get("www-authenticate") ?? undefined);
    }
    const contentType = res.headers.get("content-type") ?? "";
    if (!res.body || !contentType.toLowerCase().includes("text/event-stream")) {
      clearTimeout(connectTimer);
      this.runAbort.signal.removeEventListener("abort", onRunAbort);
      await res.body?.cancel().catch(() => {});
      throw new Error(`远程 SSE 端点未返回 text/event-stream（实际：${contentType || "无"}）。`);
    }

    // 等待首个 endpoint 事件，同时启动后台事件循环处理后续 message 事件。
    let resolveEndpoint!: (ep: string) => void;
    let rejectEndpoint!: (err: Error) => void;
    const endpointReady = new Promise<string>((resolve, reject) => {
      resolveEndpoint = resolve;
      rejectEndpoint = reject;
    });
    let resolved = false;

    const loop = readSseStream(res.body, (ev) => {
      if (ev.event === "endpoint") {
        const raw = ev.data.trim();
        if (!raw) return;
        try {
          const resolvedUrl = new URL(raw, url);
          if (resolvedUrl.protocol !== "http:" && resolvedUrl.protocol !== "https:") {
            throw new Error(`不支持的 SSE endpoint 协议：${resolvedUrl.protocol}`);
          }
          this.sseEndpoint = resolvedUrl.toString();
          if (!resolved) {
            resolved = true;
            clearTimeout(connectTimer);
            resolveEndpoint(this.sseEndpoint);
          }
        } catch (err) {
          if (!resolved) {
            resolved = true;
            clearTimeout(connectTimer);
            rejectEndpoint(err instanceof Error ? err : new Error(String(err)));
          }
          return true;
        }
        return;
      }
      if (ev.event === "message" || ev.event === "") {
        this.onSseMessage(ev.data);
      }
    })
      .then(() => {
        if (!resolved) {
          resolved = true;
          clearTimeout(connectTimer);
          rejectEndpoint(new Error("远程 SSE 流在返回 endpoint 之前已关闭。"));
        }
        this.onSseDisconnect(sseAbort, "SSE 连接已关闭");
      })
      .catch((error: unknown) => {
        const isTimeout = sseAbort.signal.reason instanceof Error && sseAbort.signal.reason.message === "timeout";
        const msg = isTimeout
          ? `等待远程 SSE MCP 服务器 ${this.name} 返回 endpoint 超时（${Math.round(timeoutMs / 1000)} 秒）。`
          : `SSE 连接断开：${error instanceof Error ? error.message : String(error)}`;
        if (!resolved) {
          resolved = true;
          clearTimeout(connectTimer);
          rejectEndpoint(new Error(msg));
        }
        this.onSseDisconnect(sseAbort, msg);
      })
      .finally(() => {
        this.runAbort.signal.removeEventListener("abort", onRunAbort);
      });
    void loop;

    await endpointReady;
    return this.requestSse("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO }, timeoutMs);
  }

  private onSseMessage(data: string): void {
    const trimmed = data.trim();
    if (!trimmed) return;
    let payload: unknown;
    try {
      payload = JSON.parse(trimmed);
    } catch {
      return;
    }
    const list = Array.isArray(payload) ? payload : [payload];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const msg = item as JsonRpcMessage;
      if (msg.id !== undefined && msg.id !== null && msg.method === undefined) {
        const waiter = this.pending.get(Number(msg.id));
        if (!waiter) continue;
        this.pending.delete(Number(msg.id));
        clearTimeout(waiter.timer);
        if (msg.error) waiter.reject(new Error(rpcErrorText(msg.error)));
        else waiter.resolve(msg.result);
      } else if (msg.id !== undefined && msg.id !== null && typeof msg.method === "string") {
        // 服务端通过 SSE 发来的请求（如 ping）。
        const reply = msg.method === "ping"
          ? { jsonrpc: "2.0", id: msg.id, result: {} }
          : { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Not supported by pi-mcp-bridge" } };
        if (this.sseEndpoint) {
          void fetch(this.sseEndpoint, {
            method: "POST",
            headers: this.buildHeaders({ "content-type": "application/json", accept: "application/json, text/event-stream" }),
            body: JSON.stringify(reply),
            signal: this.sseAbort?.signal,
          }).catch(() => {});
        }
      }
    }
  }

  private onSseDisconnect(owner: AbortController, reason: string): void {
    if (this.sseAbort !== owner) return;
    this.sseAbort = undefined;
    this.sseEndpoint = undefined;
    if (this.status !== "stopped" && this.status !== "starting") {
      this.status = "error";
      this.error = reason;
    }
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`远程 MCP 服务器 ${this.name} ${reason}`));
    }
    this.pending.clear();
    this.onChange();
  }

  private buildHeaders(defaults: Record<string, string>): Headers {
    const headers = new Headers();
    for (const [k, v] of Object.entries(this.spec.headers ?? {})) headers.set(k, v);
    for (const [k, v] of Object.entries(defaults)) {
      if (!headers.has(k)) headers.set(k, v);
    }
    if (this.activeTransport === "http") {
      if (this.sessionId) headers.set("mcp-session-id", this.sessionId);
      if (this.protocolVersion) headers.set("mcp-protocol-version", this.protocolVersion);
    }
    return headers;
  }

  private makeSignal(timeoutMs: number, external?: AbortSignal): { signal: AbortSignal; timedOut: () => boolean; cleanup: () => void } {
    const controller = new AbortController();
    let isTimeout = false;
    const timer = setTimeout(() => {
      isTimeout = true;
      controller.abort();
    }, timeoutMs);
    const onAbort = () => controller.abort();
    if (this.runAbort.signal.aborted || external?.aborted) controller.abort();
    else {
      this.runAbort.signal.addEventListener("abort", onAbort, { once: true });
      external?.addEventListener("abort", onAbort, { once: true });
    }
    return {
      signal: controller.signal,
      timedOut: () => isTimeout,
      cleanup: () => {
        clearTimeout(timer);
        this.runAbort.signal.removeEventListener("abort", onAbort);
        external?.removeEventListener("abort", onAbort);
      },
    };
  }

  private async requestHttp(url: string, method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    const id = this.nextId++;
    const body = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    const headers = this.buildHeaders({ "content-type": "application/json", accept: "application/json, text/event-stream" });
    const ctl = this.makeSignal(timeoutMs, signal);
    let res: Response;
    try {
      res = await fetch(url, { method: "POST", headers, body, signal: ctl.signal });
    } catch (error) {
      ctl.cleanup();
      if (ctl.timedOut()) throw new Error(`远程 MCP 服务器 ${this.name} 在 ${Math.round(timeoutMs / 1000)} 秒内没有响应 ${method}。`);
      if (signal?.aborted || this.runAbort.signal.aborted) throw new Error("已取消");
      throw new Error(`请求远程 MCP 服务器 ${this.name} 失败：${error instanceof Error ? error.message : String(error)}`);
    }

    try {
      if (res.status === 404 && this.sessionId && method !== "initialize") {
        await res.body?.cancel().catch(() => {});
        throw new SessionExpiredError();
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new HttpStatusError(res.status, text, res.headers.get("www-authenticate") ?? undefined);
      }
      const sid = res.headers.get("mcp-session-id");
      if (sid) this.sessionId = sid;

      const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.includes("text/event-stream")) {
        if (!res.body) throw new Error(`远程 MCP 服务器 ${this.name} 返回了空的 SSE 响应。`);
        let matched: { result?: unknown; error?: { message?: string; code?: number } } | undefined;
        await readSseStream(res.body, (ev) => {
          if (ev.event !== "message" && ev.event !== "") return;
          let parsed: unknown;
          try {
            parsed = JSON.parse(ev.data);
          } catch {
            return;
          }
          const found = findRpcReply(parsed, id);
          if (found.found) {
            matched = found;
            return true;
          }
        });
        if (!matched) throw new Error(`远程 MCP 服务器 ${this.name} 的 SSE 响应未包含 ${method} 的结果。`);
        if (matched.error) throw new Error(rpcErrorText(matched.error));
        return matched.result;
      }

      const text = await res.text();
      if (!text.trim()) throw new Error(`远程 MCP 服务器 ${this.name} 对 ${method} 返回了空响应。`);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error(`远程 MCP 服务器 ${this.name} 返回了无效 JSON：${text.slice(0, 200)}`);
      }
      const found = findRpcReply(parsed, id);
      if (!found.found) throw new Error(`远程 MCP 服务器 ${this.name} 返回了未知的 JSON-RPC 响应。`);
      if (found.error) throw new Error(rpcErrorText(found.error));
      return found.result;
    } catch (error) {
      if (ctl.timedOut()) throw new Error(`远程 MCP 服务器 ${this.name} 在 ${Math.round(timeoutMs / 1000)} 秒内没有响应 ${method}。`);
      if (signal?.aborted || this.runAbort.signal.aborted) throw new Error("已取消");
      throw error;
    } finally {
      ctl.cleanup();
    }
  }

  private async requestSse(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    const endpoint = this.sseEndpoint;
    if (!endpoint || !this.sseAbort || this.sseAbort.signal.aborted) {
      throw new Error(`远程 SSE MCP 服务器 ${this.name} 未连接。`);
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.pending.delete(id);
        signal?.removeEventListener("abort", onAbort);
      };
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        cleanup();
        void this.notify("notifications/cancelled", { requestId: id, reason: "timeout" }, 5_000);
        reject(new Error(`远程 MCP 服务器 ${this.name} 在 ${Math.round(timeoutMs / 1000)} 秒内没有响应 ${method}。`));
      }, timeoutMs);
      const onAbort = () => {
        if (!this.pending.has(id)) return;
        cleanup();
        void this.notify("notifications/cancelled", { requestId: id, reason: "cancelled" }, 5_000);
        reject(new Error("已取消"));
      };
      this.pending.set(id, {
        resolve: (v) => {
          cleanup();
          resolve(v);
        },
        reject: (e) => {
          cleanup();
          reject(e);
        },
        timer,
      });
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      const headers = this.buildHeaders({ "content-type": "application/json", accept: "application/json, text/event-stream" });
      void fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: this.sseAbort?.signal,
      })
        .then(async (res) => {
          if (!res.ok) {
            const text = await res.text().catch(() => "");
            this.pending.get(id)?.reject(new HttpStatusError(res.status, text, res.headers.get("www-authenticate") ?? undefined));
            return;
          }
          // 兼容部分 SSE 服务器直接在 POST 响应中返回 JSON-RPC 结果，而非通过 SSE 推回。
          const ct = (res.headers.get("content-type") ?? "").toLowerCase();
          if (ct.includes("application/json")) {
            const text = await res.text().catch(() => "");
            if (text.trim()) {
              try {
                const found = findRpcReply(JSON.parse(text), id);
                if (found.found) {
                  if (found.error) this.pending.get(id)?.reject(new Error(rpcErrorText(found.error)));
                  else this.pending.get(id)?.resolve(found.result);
                }
              } catch {
                // 等待 SSE 流返回
              }
            }
          } else {
            await res.body?.cancel().catch(() => {});
          }
        })
        .catch((error: unknown) => {
          this.pending.get(id)?.reject(new Error(`发送请求到远程 SSE MCP 服务器 ${this.name} 失败：${error instanceof Error ? error.message : String(error)}`));
        });
    });
  }

  private async notify(method: string, params: unknown, timeoutMs: number): Promise<void> {
    const url = this.activeTransport === "sse" ? this.sseEndpoint : this.spec.url?.trim();
    if (!url) return;
    const payload = params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params };
    const ctl = this.makeSignal(timeoutMs);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: this.buildHeaders({ "content-type": "application/json", accept: "application/json, text/event-stream" }),
        body: JSON.stringify(payload),
        signal: ctl.signal,
      });
      await res.body?.cancel().catch(() => {});
    } catch {
      // 通知发送失败不中断流程
    } finally {
      ctl.cleanup();
    }
  }

  private request(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (this.activeTransport === "sse") return this.requestSse(method, params, timeoutMs, signal);
    const url = this.spec.url?.trim();
    if (!url) return Promise.reject(new Error("缺少 url。"));
    return this.requestHttp(url, method, params, timeoutMs, signal);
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

  private async callWithReconnect(method: string, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    await this.start();
    this.lastUsed = Date.now();
    try {
      return await this.request(method, params, timeoutMs, signal);
    } catch (error) {
      if (error instanceof SessionExpiredError && !signal?.aborted) {
        this.teardown(false);
        this.status = "stopped";
        await this.start();
        this.lastUsed = Date.now();
        return await this.request(method, params, timeoutMs, signal);
      }
      throw error;
    } finally {
      this.lastUsed = Date.now();
    }
  }

  call(tool: string, args: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    return this.callWithReconnect("tools/call", { name: tool, arguments: args }, timeoutMs, signal);
  }

  readResource(uri: string, timeoutMs: number): Promise<unknown> {
    return this.callWithReconnect("resources/read", { uri }, timeoutMs);
  }

  stop(): void {
    this.status = "stopped";
    this.error = undefined;
    this.teardown(true);
    this.onChange();
  }

  private teardown(notifyDelete: boolean): void {
    const sid = this.sessionId;
    const url = this.spec.url?.trim();
    const isHttp = this.activeTransport === "http";
    if (notifyDelete && isHttp && sid && url) {
      const headers = this.buildHeaders({});
      void fetch(url, { method: "DELETE", headers, signal: AbortSignal.timeout(5_000) })
        .then((res) => res.body?.cancel().catch(() => {}))
        .catch(() => {});
    }
    this.sessionId = undefined;
    this.protocolVersion = undefined;
    this.sseEndpoint = undefined;
    const sseAbort = this.sseAbort;
    this.sseAbort = undefined;
    sseAbort?.abort();
    this.runAbort.abort();
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`远程 MCP 服务器 ${this.name} 已停止`));
    }
    this.pending.clear();
  }
}
