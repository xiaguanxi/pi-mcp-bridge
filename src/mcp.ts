import { adaptResult, type ImageEncoding } from "./encoding.ts";
import type { Hub } from "./hub.ts";
import { serverIcons } from "./icon.ts";
import type { Approvals } from "./policy.ts";
import type { BridgeTool, ToolResult } from "./types.ts";

export const SERVER_NAME = "pi-mcp-bridge";
export const SERVER_VERSION = "0.2.0";
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface CallInfo {
  rpc: string[];
  /** 请求的 User-Agent，用于按客户端调整编码。 */
  userAgent: string;
  /** 当前请求的公网基础地址（用于生成 serverInfo.icons 的 HTTPS 图标链接）。 */
  publicBase?: string;
  /** 已认证的客户端（OAuth client_id，或本机 token 的 "local"）。 */
  clientId: string;
  clientName: string;
  tool?: string;
  summary?: string;
  isError?: boolean;
}

class Semaphore {
  private active = 0;
  private readonly queue: (() => void)[] = [];
  private readonly limit: number;
  constructor(limit: number) {
    this.limit = limit;
  }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>((resolve) => this.queue.push(resolve));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}

/**
 * 无状态 MCP（Streamable HTTP 的 JSON 响应模式）。不发 Mcp-Session-Id，每个 POST 独立处理，
 * 所以客户端重连、服务重启都不会出现“会话失效”。
 */
export interface McpOptions {
  instructions: () => string;
  maxConcurrentCalls: number;
  imageEncoding?: ImageEncoding;
  hub?: Hub;
  approvals?: Approvals;
}

export class McpHandler {
  private readonly getTools: () => BridgeTool[];
  private readonly gate: Semaphore;
  private readonly instructions: () => string;
  private readonly imageEncoding: ImageEncoding;
  private readonly hub?: Hub;
  private readonly approvals?: Approvals;

  constructor(tools: () => BridgeTool[], options: McpOptions) {
    this.getTools = tools;
    this.instructions = options.instructions;
    this.gate = new Semaphore(options.maxConcurrentCalls);
    this.imageEncoding = options.imageEncoding ?? "auto";
    this.hub = options.hub;
    this.approvals = options.approvals;
  }

  private toolList(): unknown[] {
    return this.getTools().map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations }));
  }

  /** 返回要写回的 JSON；全是通知时返回 undefined（HTTP 202）。 */
  async handle(body: unknown, info: CallInfo, signal: AbortSignal): Promise<unknown | undefined> {
    if (Array.isArray(body)) {
      const replies = (await Promise.all(body.map((m) => this.handleOne(m as JsonRpcMessage, info, signal)))).filter((r) => r !== undefined);
      return replies.length ? replies : undefined;
    }
    return this.handleOne(body as JsonRpcMessage, info, signal);
  }

  private async handleOne(msg: JsonRpcMessage, info: CallInfo, signal: AbortSignal): Promise<unknown | undefined> {
    if (!msg || typeof msg !== "object" || typeof msg.method !== "string") {
      // 客户端发来的响应（例如对 ping 的回复）或无法识别的内容：没有可回复的 id 就忽略。
      if (msg && typeof msg === "object" && msg.id !== undefined && msg.method === undefined) return undefined;
      return rpcError(null, -32600, "Invalid Request");
    }
    info.rpc.push(msg.method);
    const isNotification = msg.id === undefined || msg.id === null;
    if (isNotification) return undefined;
    const id = msg.id as string | number;
    try {
      switch (msg.method) {
        case "initialize":
          return rpcResult(id, this.initialize(msg.params, info));
        case "ping":
          return rpcResult(id, {});
        case "tools/list":
          return rpcResult(id, { tools: this.toolList() });
        case "tools/call":
          return await this.callTool(id, msg.params, info, signal);
        case "resources/list":
          return rpcResult(id, { resources: [] });
        case "prompts/list":
          return rpcResult(id, { prompts: [] });
        default:
          return rpcError(id, -32601, `Method not found: ${msg.method}`);
      }
    } catch (error) {
      return rpcError(id, -32603, error instanceof Error ? error.message : String(error));
    }
  }

  private initialize(params: Record<string, unknown> | undefined, info: CallInfo): unknown {
    const requested = typeof params?.protocolVersion === "string" ? params.protocolVersion : "";
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
    return {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: SERVER_NAME, title: "pi-mcp-bridge", version: SERVER_VERSION, icons: serverIcons(info.publicBase) },
      instructions: this.instructions(),
    };
  }

  private async callTool(id: string | number, params: Record<string, unknown> | undefined, info: CallInfo, signal: AbortSignal): Promise<unknown> {
    const name = typeof params?.name === "string" ? params.name : "";
    const tools = this.getTools();
    const tool = tools.find((t) => t.name === name);
    info.tool = name || "(none)";
    if (!tool) return rpcError(id, -32602, `Unknown tool: ${name}. Available: ${tools.map((t) => t.name).join(", ")}`);
    const args = params?.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? (params.arguments as Record<string, unknown>) : {};
    info.summary = tool.summarize(args);
    const activity = this.hub?.start(info.clientName, tool.name, info.summary);

    const deny = (text: string): unknown => {
      info.isError = true;
      if (activity) this.hub!.finish(activity, "denied", text, false);
      return rpcResult(id, { content: [{ type: "text", text }], isError: true });
    };
    if (this.hub?.paused) return deny("Remote access to this PC is paused by the user (pi-mcp-bridge panel). Ask the user to resume it.");
    if (this.approvals) {
      const check = await this.approvals.check({ clientId: info.clientId, client: info.clientName, tool: tool.name, category: tool.category, summary: info.summary, args, signal });
      if (!check.ok) return deny(check.reason);
    }

    let raw: ToolResult;
    try {
      raw = await this.gate.run(() => tool.call(args, signal));
    } catch (error) {
      raw = { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true };
    }
    const result = adaptResult(raw, info.userAgent, this.imageEncoding);
    info.isError = result.isError === true;
    if (activity) {
      const text = raw.content.filter((c) => c.type === "text").map((c) => (c as { text: string }).text).join("\n");
      this.hub!.finish(activity, result.isError ? "error" : "ok", text, raw.content.some((c) => c.type === "image"));
    }
    return rpcResult(id, result.isError ? result : { content: result.content });
  }
}

function rpcResult(id: string | number, result: unknown): unknown {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: string | number | null, code: number, message: string): unknown {
  return { jsonrpc: "2.0", id, error: { code, message } };
}
