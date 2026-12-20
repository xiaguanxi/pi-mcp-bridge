import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { expandHome, type McpConfig, saveConfigPatch } from "./config.ts";
import type { Hub } from "./hub.ts";
import { createMcpClient, type McpClient, type McpServerSpec, type McpServerStatus, type McpTransport } from "./mcp-client.ts";

export interface McpServerView {
  name: string;
  source: string;
  enabled: boolean;
  /** 来源启用且服务器启用，并且没有被前面来源里的同名服务器覆盖。 */
  active: boolean;
  shadowedBy?: string;
  kind: "stdio" | "remote";
  transport?: McpTransport;
  command: string;
  status: McpServerStatus;
  error?: string;
  tools: { name: string; description: string }[];
  toolCount?: number;
  lastUsed?: number;
  instructions?: string;
}

export interface McpSourceView {
  path: string;
  enabled: boolean;
  exists: boolean;
  error?: string;
  servers: string[];
}

interface Entry {
  name: string;
  source: string;
  spec: McpServerSpec;
  specKey: string;
}

const caseInsensitive = process.platform === "win32";
const same = (a: string, b: string) => (caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b);

/** 展开配置字符串里的 ${env:VAR} 引用；未定义的环境变量保持原样。 */
function expandEnv(value: string): string {
  return value.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (match, key: string) => process.env[key] ?? match);
}

function parseRemoteTransport(raw: Record<string, unknown>, fromHttpUrl: boolean, fromSseUrl: boolean): "http" | "sse" | undefined {
  const hint = (typeof raw.type === "string" ? raw.type : typeof raw.transport === "string" ? raw.transport : "").trim().toLowerCase();
  if (hint === "sse") return "sse";
  if (hint === "http" || hint === "streamable-http" || hint === "streamablehttp" || hint === "streamable_http") return "http";
  if (fromSseUrl) return "sse";
  if (fromHttpUrl) return "http";
  return undefined;
}

function parseSource(file: string): { servers: Entry[]; error?: string; exists: boolean } {
  const full = expandHome(file);
  if (!existsSync(full)) return { servers: [], exists: false };
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(full, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    return { servers: [], exists: true, error: `不是有效的 JSON：${error instanceof Error ? error.message : String(error)}` };
  }
  const obj = (json ?? {}) as Record<string, unknown>;
  const map = (obj.mcpServers ?? (obj.mcp as Record<string, unknown> | undefined)?.servers ?? obj.servers) as Record<string, unknown> | undefined;
  if (!map || typeof map !== "object") return { servers: [], exists: true, error: "文件里没有 mcpServers" };
  const servers: Entry[] = [];
  for (const [name, raw] of Object.entries(map)) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    if (r.disabled === true) continue;
    const command = typeof r.command === "string" && r.command.trim() ? r.command : undefined;
    const url = typeof r.url === "string"
      ? r.url
      : typeof r.serverUrl === "string"
        ? r.serverUrl
        : typeof r.httpUrl === "string"
          ? r.httpUrl
          : typeof r.sseUrl === "string"
            ? r.sseUrl
            : undefined;
    const headers = r.headers && typeof r.headers === "object" && !Array.isArray(r.headers)
      ? Object.fromEntries(Object.entries(r.headers as Record<string, unknown>).map(([k, v]) => [k, expandEnv(String(v))]))
      : undefined;
    const transport: McpTransport | undefined = command
      ? "stdio"
      : url
        ? parseRemoteTransport(r, typeof r.httpUrl === "string" && !r.url && !r.serverUrl, typeof r.sseUrl === "string" && !r.url && !r.serverUrl && !r.httpUrl)
        : undefined;
    const spec: McpServerSpec = {
      command,
      args: Array.isArray(r.args) ? r.args.map(String) : undefined,
      env: r.env && typeof r.env === "object" ? Object.fromEntries(Object.entries(r.env as Record<string, unknown>).map(([k, v]) => [k, String(v)])) : undefined,
      cwd: typeof r.cwd === "string" ? r.cwd : undefined,
      url: url ? expandEnv(url) : undefined,
      headers,
      transport,
    };
    servers.push({ name, source: file, spec, specKey: JSON.stringify(spec) });
  }
  return { servers, exists: true };
}

/**
 * MCP 服务器注册表（支持本机 stdio 与远程 HTTP / SSE）：从各 Agent 的配置文件读取，来源和单个服务器都能开关。
 * 服务器按需连接/启动（第一次调用时），空闲一段时间后自动停止。模型通过 shell 里的 mcp 命令使用它们，
 * 所以远程工具列表不会因为服务器数量而膨胀。
 */
export class McpRegistry {
  private config: McpConfig;
  private readonly configPath?: string;
  private readonly hub: Hub;
  private readonly clients = new Map<string, { client: McpClient; specKey: string }>();
  private entries: Entry[] = [];
  private sourceViews: McpSourceView[] = [];
  private readonly idleTimer: NodeJS.Timeout;

  constructor(options: { config: McpConfig; configPath?: string; hub: Hub }) {
    this.config = { ...options.config, sources: [...options.config.sources], disabled: [...options.config.disabled] };
    this.configPath = options.configPath;
    this.hub = options.hub;
    this.reload();
    this.idleTimer = setInterval(() => this.stopIdle(), 60_000);
    this.idleTimer.unref();
  }

  get callTimeoutMs(): number {
    return this.config.callTimeoutSeconds * 1000;
  }

  /** 重新读取所有配置文件。启动参数没变的服务器保持运行。 */
  reload(): void {
    const entries: Entry[] = [];
    const views: McpSourceView[] = [];
    for (const src of this.config.sources) {
      const parsed = parseSource(src.path);
      views.push({ path: src.path, enabled: src.enabled, exists: parsed.exists, error: parsed.error, servers: parsed.servers.map((s) => s.name) });
      if (src.enabled) entries.push(...parsed.servers);
    }
    this.sourceViews = views;
    // 同名服务器以排在前面的来源为准
    const seen = new Set<string>();
    this.entries = entries.filter((e) => {
      if (seen.has(e.name)) return false;
      seen.add(e.name);
      return true;
    });
    for (const [name, { client, specKey }] of this.clients) {
      const entry = this.entries.find((e) => e.name === name);
      if (!entry || entry.specKey !== specKey || !this.isEnabled(name)) {
        client.stop();
        this.clients.delete(name);
      }
    }
    this.hub.changed("mcp");
  }

  private isEnabled(name: string): boolean {
    return !this.config.disabled.includes(name);
  }

  private clientFor(name: string): McpClient {
    const entry = this.entries.find((e) => e.name === name);
    if (!entry) throw new Error(`没有名为 ${name} 的 MCP 服务器。用 mcp list 查看可用的服务器。`);
    if (!this.isEnabled(name)) throw new Error(`MCP 服务器 ${name} 已被用户关闭。`);
    let slot = this.clients.get(name);
    if (!slot) {
      slot = { client: createMcpClient(name, entry.spec, () => this.hub.changed("mcp")), specKey: entry.specKey };
      this.clients.set(name, slot);
    }
    return slot.client;
  }

  /** 对模型可见的服务器。 */
  activeServers(): McpServerView[] {
    return this.servers().filter((s) => s.active);
  }

  servers(): McpServerView[] {
    const views: McpServerView[] = [];
    const owners = new Map<string, string>();
    for (const src of this.config.sources) {
      if (!src.enabled) continue;
      for (const name of this.sourceViews.find((v) => v.path === src.path)?.servers ?? []) if (!owners.has(name)) owners.set(name, src.path);
    }
    for (const src of this.config.sources) {
      const parsed = this.sourceViews.find((v) => v.path === src.path);
      for (const name of parsed?.servers ?? []) {
        const entry = src.enabled ? this.entries.find((e) => e.name === name && e.source === src.path) : parseSource(src.path).servers.find((e) => e.name === name);
        const owner = owners.get(name);
        const shadowed = src.enabled && owner !== undefined && owner !== src.path;
        const client = !shadowed ? this.clients.get(name)?.client : undefined;
        const enabled = this.isEnabled(name);
        const spec = entry?.spec ?? {};
        views.push({
          name,
          source: src.path,
          enabled,
          active: src.enabled && enabled && !shadowed,
          shadowedBy: shadowed ? owner : undefined,
          kind: spec.command ? "stdio" : "remote",
          transport: client?.transport ?? spec.transport ?? (spec.command ? "stdio" : undefined),
          command: spec.command ? [spec.command, ...(spec.args ?? [])].join(" ") : spec.url ?? "",
          status: client?.status ?? "stopped",
          error: client?.error ?? (!spec.command && !spec.url ? "缺少 command 或 url" : undefined),
          tools: client ? client.tools.map((t) => ({ name: t.name, description: (t.description ?? "").split("\n")[0]!.slice(0, 200) })) : [],
          toolCount: client && client.tools.length ? client.tools.length : undefined,
          lastUsed: client?.lastUsed || undefined,
          instructions: client?.instructions || undefined,
        });
      }
    }
    return views;
  }

  sources(): McpSourceView[] {
    return this.sourceViews;
  }

  async tools(name: string): Promise<{ name: string; description?: string; inputSchema?: unknown }[]> {
    const client = this.clientFor(name);
    await client.start();
    return client.tools;
  }

  async call(name: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    return this.clientFor(name).call(tool, args, this.callTimeoutMs, signal);
  }

  async read(name: string, uri: string): Promise<unknown> {
    return this.clientFor(name).readResource(uri, 60_000);
  }

  async start(name: string): Promise<void> {
    await this.clientFor(name).start();
  }

  stop(name: string): void {
    this.clients.get(name)?.client.stop();
    this.clients.delete(name);
    this.hub.changed("mcp");
  }

  async restart(name: string): Promise<void> {
    this.stop(name);
    await this.start(name);
  }

  setServer(name: string, enabled: boolean): void {
    this.config.disabled = this.config.disabled.filter((n) => n !== name);
    if (!enabled) this.config.disabled.push(name);
    if (!enabled) this.stop(name);
    this.commit();
  }

  addSource(file: string): void {
    const p = path.resolve(expandHome(file.trim()));
    if (!existsSync(p)) throw new Error(`文件不存在：${file}`);
    const parsed = parseSource(p);
    if (parsed.error) throw new Error(parsed.error);
    const existing = this.config.sources.find((s) => same(path.resolve(expandHome(s.path)), p));
    if (existing) existing.enabled = true;
    else this.config.sources.push({ path: p, enabled: true });
    this.commit();
  }

  removeSource(src: string): void {
    const before = this.config.sources.length;
    this.config.sources = this.config.sources.filter((s) => s.path !== src);
    if (before === this.config.sources.length) throw new Error(`来源不在列表中：${src}`);
    this.commit();
  }

  setSource(src: string, enabled: boolean): void {
    const source = this.config.sources.find((s) => s.path === src);
    if (!source) throw new Error(`来源不在列表中：${src}`);
    source.enabled = enabled;
    this.commit();
  }

  private stopIdle(): void {
    const limit = this.config.idleMinutes * 60_000;
    for (const [name, { client }] of this.clients) {
      if (client.running && client.lastUsed && Date.now() - client.lastUsed > limit) {
        client.stop();
        this.clients.delete(name);
      }
    }
  }

  stopAll(): void {
    clearInterval(this.idleTimer);
    for (const { client } of this.clients.values()) client.stop();
    this.clients.clear();
  }

  private commit(): void {
    if (this.configPath) saveConfigPatch(this.configPath, { mcp: this.config });
    this.reload();
  }
}

/** 服务器说明里的 MCP 代理段落（本机 stdio 与远程 HTTP/SSE 均通过 mcp 命令调用）。 */
export function mcpSection(servers: McpServerView[], shellName: string): string {
  const usable = servers.filter((s) => Boolean(s.command));
  if (usable.length === 0) return "";
  const list = usable.map((s) => `- ${s.name}${s.toolCount ? ` (${s.toolCount} tools)` : ""}`).join("\n");
  const lines = [
    `MCP servers are available through the \`mcp\` command inside ${shellName} (they are not separate tools):`,
    list,
    "Usage: `mcp list`; `mcp tools <server>` (names and one-line descriptions); `mcp schema <server> <tool>` (full parameters); `mcp call <server> <tool> key=value ...` (values are parsed as JSON when possible), `mcp call <server> <tool> '{\"key\":\"value\"}'`, or for complex arguments write a JSON file and use `mcp call <server> <tool> --args args.json`; `mcp read <server> <uri>` (resources). Output is JSON; images returned by a tool are saved to files whose paths are printed, view them with read. A failed call makes the command exit non-zero. Several calls can be batched in one script.",
  ];
  for (const s of usable) if (s.instructions) lines.push(`Notes from ${s.name} (when they mention its tools, call them with \`mcp call ${s.name} <tool>\`): ${s.instructions.replace(/\s+/g, " ").slice(0, 800)}`);
  return lines.join("\n");
}
