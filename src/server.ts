import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AuthStore } from "./auth.ts";
import type { Language } from "./config.ts";
import type { FileShare } from "./files.ts";
import { FAVICON_ICO, ICON_PNG, ICON_SVG } from "./icon.ts";
import type { Logger } from "./log.ts";
import type { CallInfo, McpHandler } from "./mcp.ts";
import { handleOAuth } from "./oauth-http.ts";
import { tempClient, type TempLinks } from "./temp-links.ts";

const MAX_BODY_BYTES = 8 * 1024 * 1024;

export interface ServerOptions {
  host: string;
  port: number;
  /** 本机静态 token：只接受 Authorization 头（以及 allowPathToken 时的 /mcp/<token>）。 */
  token: string;
  allowPathToken: boolean;
  /** 当前公网主机名（随隧道设置变化）。 */
  publicHost: () => string | undefined;
  language?: () => Language;
  passphrase: string;
  mcp: McpHandler;
  auth: AuthStore;
  tempLinks: TempLinks;
  logger: Logger;
  files: FileShare;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): number {
  if (body === undefined) {
    res.writeHead(status, headers).end();
    return 0;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers });
  res.end(text);
  return Buffer.byteLength(text);
}

/** 公网基础地址：优先用当前隧道的主机名；否则按 cloudflared 转发的 Host 头推断。 */
function publicBase(req: IncomingMessage, configured?: string): string {
  if (configured) return `https://${configured}`;
  const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "localhost");
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
  const proto = String(req.headers["x-forwarded-proto"] ?? (local ? "http" : "https"));
  return `${proto}://${host}`;
}

/**
 * 路由：
 * - /.well-known/*、/oauth/*：OAuth 2.1 授权服务器
 * - POST /mcp（Authorization: Bearer <access_token>）：MCP 请求；GET/DELETE 回 405
 * - GET /f/<id>：短时图片链接（图片探针用）
 * - GET /healthz：存活检查
 */
export function startServer(opts: ServerOptions): Promise<Server> {
  const server = createServer((req, res) => {
    void handle(req, res).catch((error) => {
      opts.logger.info(`[http] unhandled error: ${error instanceof Error ? error.stack : String(error)}`);
      if (!res.headersSent) send(res, 500, { error: "internal error" });
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = Date.now();
    const url = new URL(req.url ?? "/", "http://localhost");
    const logPath = url.pathname.replace(opts.token, "<token>").replace(/\/mcp\/t\/[^/]+/, "/mcp/t/<link>");
    const ua = String(req.headers["user-agent"] ?? "").slice(0, 60);
    const ip = String(req.headers["cf-connecting-ip"] ?? req.socket.remoteAddress ?? "");
    const base = { method: req.method ?? "?", path: logPath, ua, ip };
    const done = (status: number, bytes: number, extra: Record<string, unknown> = {}) => opts.logger.request({ ...base, status, ms: Date.now() - started, bytes, ...extra });

    if (url.pathname === "/healthz") {
      done(200, send(res, 200, { ok: true, name: "pi-mcp-bridge" }));
      return;
    }

    // 公开图标与根页元数据（免鉴权）：供 Gemini / ChatGPT / Claude 与浏览器获取应用图标。
    if (req.method === "GET" || req.method === "HEAD") {
      const sendAsset = (buf: Buffer, contentType: string) => {
        res.writeHead(200, {
          "Content-Type": contentType,
          "Content-Length": String(buf.length),
          "Cache-Control": "public, max-age=86400",
          "Access-Control-Allow-Origin": "*",
        });
        res.end(req.method === "HEAD" ? undefined : buf);
        done(200, req.method === "HEAD" ? 0 : buf.length);
      };
      if (url.pathname === "/favicon.ico") {
        sendAsset(FAVICON_ICO, "image/x-icon");
        return;
      }
      if (url.pathname === "/icon.png" || url.pathname === "/favicon.png" || url.pathname === "/apple-touch-icon.png" || url.pathname === "/apple-touch-icon-precomposed.png") {
        sendAsset(ICON_PNG, "image/png");
        return;
      }
      if (url.pathname === "/icon.svg" || url.pathname === "/favicon.svg") {
        sendAsset(ICON_SVG, "image/svg+xml; charset=utf-8");
        return;
      }
      if (url.pathname === "/") {
        const html = Buffer.from(
          '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>pi-mcp-bridge</title>'
          + '<link rel="icon" type="image/png" sizes="128x128" href="/icon.png">'
          + '<link rel="icon" type="image/svg+xml" href="/icon.svg">'
          + '<link rel="icon" href="/favicon.ico">'
          + '<link rel="apple-touch-icon" href="/icon.png">'
          + "</head><body>pi-mcp-bridge MCP endpoint: <code>/mcp</code></body></html>",
          "utf8",
        );
        sendAsset(html, "text/html; charset=utf-8");
        return;
      }
    }

    if (url.pathname.startsWith("/f/") && (req.method === "GET" || req.method === "HEAD")) {
      const entry = opts.files.get(url.pathname.slice(3));
      if (!entry) {
        done(404, send(res, 404, { error: "not found or expired" }), { path: "/f/<id>" });
        return;
      }
      res.writeHead(200, { "Content-Type": entry.mimeType, "Content-Length": String(entry.data.length), "Cache-Control": "private, max-age=900" });
      res.end(req.method === "HEAD" ? undefined : entry.data);
      done(200, entry.data.length, { path: "/f/<id>", note: "image fetched" });
      return;
    }

    const publicUrl = publicBase(req, opts.publicHost());
    if (url.pathname.startsWith("/.well-known/") || url.pathname.startsWith("/oauth/")) {
      const bytes = await handleOAuth(req, res, url, { store: opts.auth, base: publicUrl, passphrase: opts.passphrase, ip, language: opts.language?.(), readBody: () => readBody(req) });
      if (bytes !== undefined) {
        done(res.statusCode, bytes, { path: logPath.replace(/^(\/oauth\/\w+).*/, "$1") });
        return;
      }
      done(404, send(res, 404, { error: "not found" }));
      return;
    }

    // 临时访问链接：/mcp/t/<uuid>，凭链接本身访问，不需要 OAuth。
    const tempMatch = /^\/mcp\/t\/([^/]+)\/?$/.exec(url.pathname);
    const pathToken = !tempMatch && url.pathname.startsWith("/mcp/") ? url.pathname.slice(5) : undefined;
    if (url.pathname !== "/mcp" && pathToken === undefined && !tempMatch) {
      done(404, send(res, 404, { error: "not found" }));
      return;
    }

    // 认证：临时链接 → OAuth 访问令牌 → 本机静态 token（Bearer 头）→ 兼容模式的路径 token。
    const auth = String(req.headers.authorization ?? "");
    const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
    let clientId: string | undefined;
    let clientName = "";
    if (tempMatch) {
      const check = opts.tempLinks.check(tempMatch[1]!);
      if (!check.ok) {
        // 不返回 WWW-Authenticate，避免客户端转去走 OAuth。
        const status = check.reason === "unknown" ? 404 : 403;
        const error = check.reason === "unknown" ? "unknown temporary link" : `temporary link ${check.reason}`;
        done(status, send(res, status, { error }), { note: `temp link ${check.reason}` });
        return;
      }
      ({ clientId, clientName } = tempClient(check.link));
    } else if (bearer) {
      const client = opts.auth.verify(bearer);
      if (client) {
        clientId = client.client_id;
        clientName = client.client_name;
      } else if (safeEqual(bearer, opts.token)) {
        clientId = "local";
        clientName = "本机 token";
      }
    } else if (pathToken !== undefined && opts.allowPathToken && safeEqual(pathToken, opts.token)) {
      clientId = "path-token";
      clientName = "路径 token（兼容模式）";
    }
    if (!clientId) {
      const metadata = `${publicUrl}/.well-known/oauth-protected-resource/mcp`;
      const error = bearer ? ', error="invalid_token"' : "";
      done(401, send(res, 401, { error: bearer ? "invalid_token" : "unauthorized" }, { "WWW-Authenticate": `Bearer resource_metadata="${metadata}"${error}` }));
      return;
    }

    if (req.method !== "POST") {
      done(405, send(res, 405, { error: "method not allowed" }, { Allow: "POST" }), { note: clientName });
      return;
    }

    let body: unknown;
    try {
      body = JSON.parse(await readBody(req));
    } catch (error) {
      done(400, send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: error instanceof Error ? error.message : "Parse error" } }));
      return;
    }

    // 客户端提前断开时记录时长，并中止正在等待的审批或命令等待。
    const controller = new AbortController();
    let closedAfter: number | undefined;
    res.on("close", () => {
      if (!res.writableFinished) {
        closedAfter = Date.now() - started;
        controller.abort();
      }
    });

    const info: CallInfo = { rpc: [], userAgent: String(req.headers["user-agent"] ?? ""), publicBase: publicUrl, clientId, clientName };
    const reply = await opts.mcp.handle(body, info, controller.signal);
    const status = closedAfter !== undefined ? 499 : reply === undefined ? 202 : 200;
    const bytes = closedAfter !== undefined ? 0 : reply === undefined ? send(res, 202) : send(res, 200, reply);
    done(status, bytes, {
      rpc: info.rpc.join(",") || "(empty)",
      tool: info.tool,
      summary: info.summary,
      isError: info.isError,
      clientClosedAfterMs: closedAfter,
      note: clientName,
    });
  }

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host, () => {
      server.off("error", reject);
      resolve(server);
    });
  });
}
