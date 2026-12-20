import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { type AuthStore } from "./auth.ts";
import { type Language, type PolicyMode, saveConfigPatch } from "./config.ts";
import type { Hub } from "./hub.ts";
import { FAVICON_ICO, ICON_PNG, ICON_SVG } from "./icon.ts";
import type { Approvals, Decision } from "./policy.ts";
import type { McpRegistry } from "./mcp-registry.ts";
import type { SkillRegistry } from "./skills.ts";
import { tempClient, type TempLinks } from "./temp-links.ts";
import type { Workspace } from "./workspace.ts";

export interface PanelState {
  publicUrl: string;
  tools: string[];
  passphrase: string;
  tunnel: Record<string, unknown> & { status: string; mode: string };
  health?: unknown;
}

export interface TunnelControl {
  save(input: { mode: "none" | "quick" | "named"; hostname?: string; token?: string; clearToken?: boolean }): Promise<void>;
  restart(): void;
  stop(): void;
  health(): Promise<unknown>;
}

export interface UiOptions {
  host: string;
  port: number;
  key: string;
  configPath: string;
  hub: Hub;
  auth: AuthStore;
  tempLinks: TempLinks;
  approvals: Approvals;
  workspace: Workspace;
  skills: SkillRegistry;
  mcpServers: McpRegistry;
  /** 本机 mcp 命令用的密钥，只能访问 /local/mcp/*。 */
  localKey: string;
  /** 桌面外壳退出时调用 /api/shutdown，让后台关闭隧道等子进程后退出。 */
  onShutdown: () => void;
  language: { get(): Language; set(lang: Language): void };
  /** “复制提示词”的自定义文字，空字符串表示用默认文字。 */
  copyPrompt: { get(): string; set(text: string): void };
  state: () => PanelState;
  tunnelControl: TunnelControl;
}

const PAGE = new URL("./ui/index.html", import.meta.url);

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 64 * 1024) throw new Error("body too large");
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

/**
 * 本机面板。只监听回环地址，并做三层校验：
 * - Host 头必须是 127.0.0.1/localhost（防 DNS 重绑定）；
 * - API 需要密钥（页面从 URL 的 # 部分读取，放进请求头；SSE 放在查询参数里）；
 * - 带 Origin 的请求必须同源（防其他网页跨站调用）。
 */
export function startUi(opts: UiOptions): Promise<Server> {
  const server = createServer((req, res) => {
    void handle(req, res).catch((error) => {
      if (!res.headersSent) json(res, 500, { error: error instanceof Error ? error.message : String(error) });
    });
  });

  function snapshot() {
    const s = opts.state();
    return {
      status: {
        paused: opts.hub.paused,
        policy: opts.approvals.mode,
        language: opts.language.get(),
        copyPromptText: opts.copyPrompt.get(),
        publicUrl: s.publicUrl,
        folders: opts.workspace.list(),
        tools: s.tools,
        uptimeSeconds: Math.round((Date.now() - opts.hub.startedAt) / 1000),
        stats: opts.hub.stats,
      },
      passphrase: s.passphrase,
      tunnel: s.tunnel,
      health: s.health,
      skills: { workspace: opts.skills.workspaceEnabled, sources: opts.skills.sources() },
      mcp: { sources: opts.mcpServers.sources(), servers: opts.mcpServers.servers() },
      clients: opts.auth.clients().map((c) => ({
        id: c.client_id,
        name: c.client_name,
        redirectHost: safeHost(c.redirect_uris[0]),
        approvedAt: c.approved_at,
        lastUsedAt: c.last_used_at,
        grants: opts.approvals.grantsFor(c.client_id),
      })),
      tempLinks: opts.tempLinks.list().map((l) => {
        const now = Date.now();
        return {
          id: l.id,
          label: l.label,
          url: `${s.publicUrl}/t/${l.id}`,
          status: l.revoked_at ? "revoked" : l.expires_at <= now ? "expired" : "active",
          createdAt: l.created_at,
          expiresAt: l.expires_at,
          revokedAt: l.revoked_at,
          lastUsedAt: l.last_used_at,
          uses: l.uses,
          grants: opts.approvals.grantsFor(tempClient(l).clientId),
        };
      }),
      authRequests: opts.auth.pendingRequests().map((r) => ({ id: r.id, client: r.client_name, redirectHost: safeHost(r.redirect_uri), ip: r.ip, createdAt: r.created_at })),
      approvals: opts.approvals.list(),
      activities: opts.hub.activities.slice(0, 150),
    };
  }

  async function handleLocal(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const key = String(req.headers["x-pb-local"] ?? "");
    if (!safeEqual(key, opts.localKey)) {
      json(res, 401, { error: "bad local key" });
      return;
    }
    const reg = opts.mcpServers;
    const route = url.pathname.slice("/local/mcp/".length);
    try {
      if (route === "servers" && req.method === "GET") {
        json(res, 200, {
          servers: reg.activeServers().map((s) => ({
            name: s.name,
            status: s.status,
            tools: s.toolCount ?? null,
            kind: s.kind,
            ...(s.transport ? { transport: s.transport } : {}),
            ...(s.error ? { error: s.error } : {}),
          })),
        });
        return;
      }
      if (req.method !== "POST") {
        json(res, 405, { error: "method not allowed" });
        return;
      }
      const body = await readJson(req);
      const server = typeof body.server === "string" ? body.server : "";
      if (route === "tools") {
        json(res, 200, { tools: await reg.tools(server) });
        opts.hub.changed("mcp");
        return;
      }
      if (route === "call") {
        const tool = typeof body.tool === "string" ? body.tool : "";
        const args = body.arguments && typeof body.arguments === "object" && !Array.isArray(body.arguments) ? (body.arguments as Record<string, unknown>) : {};
        const activity = opts.hub.start("mcp 命令", `${server}.${tool}`, JSON.stringify(args).slice(0, 200));
        const controller = new AbortController();
        res.on("close", () => {
          if (!res.writableFinished) controller.abort();
        });
        try {
          const result = (await reg.call(server, tool, args, controller.signal)) as { isError?: boolean; content?: { type: string; text?: string }[] };
          const text = (result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
          opts.hub.finish(activity, result?.isError ? "error" : "ok", text, (result?.content ?? []).some((c) => c.type === "image"));
          json(res, 200, { result });
        } catch (error) {
          opts.hub.finish(activity, "error", error instanceof Error ? error.message : String(error), false);
          throw error;
        }
        return;
      }
      if (route === "read") {
        json(res, 200, { result: await reg.read(server, typeof body.uri === "string" ? body.uri : "") });
        return;
      }
      json(res, 404, { error: "not found" });
    } catch (error) {
      json(res, 400, { error: error instanceof Error ? error.message : String(error) });
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const host = String(req.headers.host ?? "");
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : opts.port;
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      json(res, 421, { error: "bad host" });
      return;
    }
    const origin = req.headers.origin;
    if (origin && origin !== `http://${host}`) {
      json(res, 403, { error: "cross-origin request rejected" });
      return;
    }
    const url = new URL(req.url ?? "/", `http://${host}`);

    // 本机 mcp 命令的接口：独立密钥，只能列出和调用本机 MCP。
    if (url.pathname.startsWith("/local/mcp/")) {
      await handleLocal(req, res, url);
      return;
    }

    if (url.pathname === "/" && req.method === "GET") {
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'",
        "Referrer-Policy": "no-referrer",
      });
      res.end(readFileSync(PAGE));
      return;
    }
    if (req.method === "GET" && (url.pathname === "/icon.svg" || url.pathname === "/icon.png" || url.pathname === "/favicon.ico")) {
      const [buf, ct] = url.pathname === "/icon.svg"
        ? [ICON_SVG, "image/svg+xml; charset=utf-8"]
        : url.pathname === "/icon.png"
          ? [ICON_PNG, "image/png"]
          : [FAVICON_ICO, "image/x-icon"];
      res.writeHead(200, { "Content-Type": ct, "Content-Length": String(buf.length), "Cache-Control": "public, max-age=86400" });
      res.end(buf);
      return;
    }

    if (!url.pathname.startsWith("/api/")) {
      json(res, 404, { error: "not found" });
      return;
    }
    const key = String(req.headers["x-pb-key"] ?? url.searchParams.get("k") ?? "");
    if (!safeEqual(key, opts.key)) {
      json(res, 401, { error: "bad key" });
      return;
    }

    if (url.pathname === "/api/state" && req.method === "GET") {
      json(res, 200, snapshot());
      return;
    }

    // 桌面外壳轮询用的轻量状态（托盘图标颜色、通知）。
    if (url.pathname === "/api/summary" && req.method === "GET") {
      const s = opts.state();
      json(res, 200, {
        paused: opts.hub.paused,
        language: opts.language.get(),
        pendingApprovals: opts.approvals.list().length,
        pendingAuth: opts.auth.pendingRequests().length,
        running: opts.hub.activities.filter((a) => a.status === "running").length,
        calls: opts.hub.stats.calls,
        tunnel: s.tunnel.status,
        tunnelMode: s.tunnel.mode,
        tunnelError: s.tunnel.error,
        publicUrl: s.publicUrl,
      });
      return;
    }

    if (url.pathname === "/api/events" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
      res.write("retry: 2000\n\n");
      const onChange = (kind: string) => res.write(`event: change\ndata: ${JSON.stringify({ kind })}\n\n`);
      const heartbeat = setInterval(() => res.write(": ping\n\n"), 25_000);
      opts.hub.on("change", onChange);
      req.on("close", () => {
        clearInterval(heartbeat);
        opts.hub.off("change", onChange);
      });
      return;
    }

    if (req.method !== "POST") {
      json(res, 405, { error: "method not allowed" });
      return;
    }
    // POST 必须带自定义头：浏览器的跨站表单无法设置它。
    if (!req.headers["x-pb-key"]) {
      json(res, 403, { error: "missing header" });
      return;
    }
    const body = await readJson(req);
    let m: RegExpExecArray | null;

    if ((m = /^\/api\/auth\/([\w-]+)$/.exec(url.pathname))) {
      const ok = opts.auth.decide(m[1]!, body.decision === "approve");
      json(res, ok ? 200 : 404, { ok });
      return;
    }
    if ((m = /^\/api\/approvals\/([\w-]+)$/.exec(url.pathname))) {
      const decision = body.decision as Decision;
      if (decision !== "once" && decision !== "grant" && decision !== "deny") {
        json(res, 400, { error: "decision must be once, grant or deny" });
        return;
      }
      const ok = opts.approvals.decide(m[1]!, decision);
      json(res, ok ? 200 : 404, { ok });
      return;
    }
    if ((m = /^\/api\/clients\/([\w-]+)\/revoke$/.exec(url.pathname))) {
      const ok = opts.auth.revoke(m[1]!);
      opts.approvals.clearGrants(m[1]!);
      json(res, ok ? 200 : 404, { ok });
      return;
    }
    if (url.pathname === "/api/temp-links") {
      const action = body.action;
      const id = typeof body.id === "string" ? body.id : "";
      if (action === "create") {
        const link = opts.tempLinks.create({ label: typeof body.label === "string" ? body.label : undefined, minutes: body.minutes });
        json(res, 200, { ok: true, id: link.id, url: `${opts.state().publicUrl}/t/${link.id}`, expiresAt: link.expires_at });
        return;
      }
      let ok: boolean;
      if (action === "expiry") ok = opts.tempLinks.setExpiry(id, body.minutes) !== undefined;
      else if (action === "revoke" || action === "remove") {
        const link = opts.tempLinks.get(id);
        ok = action === "revoke" ? opts.tempLinks.revoke(id) : opts.tempLinks.remove(id);
        if (link) opts.approvals.clearGrants(tempClient(link).clientId);
      } else {
        json(res, 400, { error: "action must be create, expiry, revoke or remove" });
        return;
      }
      json(res, ok ? 200 : 404, { ok });
      return;
    }
    if (url.pathname === "/api/pause") {
      opts.hub.setPaused(body.paused === true);
      json(res, 200, { ok: true, paused: opts.hub.paused });
      return;
    }
    if (url.pathname === "/api/language") {
      const lang = body.language;
      if (lang !== "en" && lang !== "zh") {
        json(res, 400, { error: "language must be en or zh" });
        return;
      }
      opts.language.set(lang);
      json(res, 200, { ok: true, language: lang });
      return;
    }
    if (url.pathname === "/api/copy-prompt") {
      if (typeof body.text !== "string") {
        json(res, 400, { error: "text must be a string" });
        return;
      }
      const text = body.text.trim();
      if (text.length > 4000) {
        json(res, 400, { error: "text is too long (max 4000 characters)" });
        return;
      }
      opts.copyPrompt.set(text);
      json(res, 200, { ok: true, text });
      return;
    }
    if (url.pathname === "/api/policy") {
      const mode = body.mode as PolicyMode;
      if (mode !== "full" && mode !== "auto" && mode !== "ask-writes" && mode !== "ask-all") {
        json(res, 400, { error: "mode must be full, auto, ask-writes or ask-all" });
        return;
      }
      opts.approvals.setMode(mode);
      saveConfigPatch(opts.configPath, { policy: mode });
      opts.hub.changed("status");
      json(res, 200, { ok: true, mode });
      return;
    }
    if (url.pathname === "/api/folders") {
      const action = body.action;
      const dir = typeof body.path === "string" ? body.path.trim() : "";
      if (!dir) {
        json(res, 400, { error: "path is required" });
        return;
      }
      const access = body.access === "ro" ? "ro" : body.access === "rw" ? "rw" : undefined;
      try {
        if (action === "add") opts.workspace.add(dir, access ?? "rw");
        else if (action === "update") opts.workspace.update(dir, { enabled: typeof body.enabled === "boolean" ? body.enabled : undefined, access });
        else if (action === "remove") opts.workspace.remove(dir);
        else if (action === "default") opts.workspace.makeDefault(dir);
        else {
          json(res, 400, { error: "action must be add, update, remove or default" });
          return;
        }
      } catch (error) {
        json(res, 400, { error: error instanceof Error ? error.message : String(error) });
        return;
      }
      json(res, 200, { ok: true, folders: opts.workspace.list() });
      return;
    }
    if (url.pathname === "/api/tunnel") {
      const mode = body.mode;
      if (mode !== "none" && mode !== "quick" && mode !== "named") {
        json(res, 400, { error: "mode must be none, quick or named" });
        return;
      }
      try {
        await opts.tunnelControl.save({
          mode,
          hostname: typeof body.hostname === "string" ? body.hostname : undefined,
          token: typeof body.token === "string" ? body.token : undefined,
          clearToken: body.clearToken === true,
        });
      } catch (error) {
        json(res, 400, { error: error instanceof Error ? error.message : String(error) });
        return;
      }
      json(res, 200, { ok: true });
      return;
    }
    if (url.pathname === "/api/tunnel/restart") {
      opts.tunnelControl.restart();
      json(res, 200, { ok: true });
      return;
    }
    if (url.pathname === "/api/tunnel/stop") {
      opts.tunnelControl.stop();
      json(res, 200, { ok: true });
      return;
    }
    if (url.pathname === "/api/health") {
      json(res, 200, await opts.tunnelControl.health());
      return;
    }
    if (url.pathname === "/api/skills") {
      const action = body.action;
      const target = typeof body.path === "string" ? body.path : typeof body.name === "string" ? body.name : "";
      try {
        if (action === "add-source") opts.skills.addSource(target);
        else if (action === "remove-source") opts.skills.removeSource(target);
        else if (action === "source") opts.skills.setSource(target, body.enabled === true);
        else if (action === "skill") opts.skills.setSkill(target, body.enabled === true);
        else if (action === "workspace") opts.skills.setWorkspace(body.enabled === true);
        else if (action === "refresh") opts.skills.refresh();
        else {
          json(res, 400, { error: "unknown action" });
          return;
        }
      } catch (error) {
        json(res, 400, { error: error instanceof Error ? error.message : String(error) });
        return;
      }
      json(res, 200, { ok: true });
      return;
    }
    if (url.pathname === "/api/mcp") {
      const action = body.action;
      const target = typeof body.path === "string" ? body.path : typeof body.name === "string" ? body.name : "";
      const reg = opts.mcpServers;
      try {
        if (action === "add-source") reg.addSource(target);
        else if (action === "remove-source") reg.removeSource(target);
        else if (action === "source") reg.setSource(target, body.enabled === true);
        else if (action === "server") reg.setServer(target, body.enabled === true);
        else if (action === "start") await reg.start(target);
        else if (action === "stop") reg.stop(target);
        else if (action === "restart") await reg.restart(target);
        else if (action === "refresh") reg.reload();
        else {
          json(res, 400, { error: "unknown action" });
          return;
        }
      } catch (error) {
        json(res, 400, { error: error instanceof Error ? error.message : String(error) });
        return;
      }
      json(res, 200, { ok: true });
      return;
    }
    if (url.pathname === "/api/shutdown") {
      json(res, 200, { ok: true });
      setTimeout(() => opts.onShutdown(), 50);
      return;
    }
    json(res, 404, { error: "not found" });
  }

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}

function safeHost(uri: string | undefined): string {
  try {
    return uri ? new URL(uri).host : "";
  } catch {
    return "";
  }
}
