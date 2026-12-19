import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type AuthStore, OAuthError } from "./auth.ts";
import type { Language } from "./config.ts";

export interface OAuthContext {
  store: AuthStore;
  /** 公网基础地址，例如 https://agent.example.com（无结尾斜杠）。 */
  base: string;
  passphrase: string;
  ip: string;
  language?: Language;
  readBody(): Promise<string>;
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): number {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*", ...headers });
  res.end(text);
  return Buffer.byteLength(text);
}

function html(res: ServerResponse, status: number, body: string, headers: Record<string, string> = {}): number {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
    "Referrer-Policy": "no-referrer",
    ...headers,
  });
  res.end(body);
  return Buffer.byteLength(body);
}

function redirect(res: ServerResponse, location: string): number {
  res.writeHead(302, { Location: location, "Cache-Control": "no-store" });
  res.end();
  return 0;
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function page(title: string, body: string, lang: Language, refreshUrl?: string): string {
  return `<!doctype html><html lang="${lang === "zh" ? "zh-CN" : "en"}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" type="image/png" sizes="128x128" href="/icon.png"><link rel="icon" type="image/svg+xml" href="/icon.svg"><link rel="icon" href="/favicon.ico">
${refreshUrl ? `<meta http-equiv="refresh" content="2;url=${esc(refreshUrl)}">` : ""}<title>${esc(title)}</title>
<style>body{font:15px/1.6 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;background:#f6f7f9;color:#1f2328;margin:0;display:flex;justify-content:center;padding:48px 16px}
.card{background:#fff;border:1px solid #d8dee4;border-radius:12px;padding:28px;max-width:460px;width:100%}h1{font-size:19px;margin:0 0 12px}.muted{color:#6e7781;font-size:13px}
.box{background:#f6f8fa;border-radius:8px;padding:10px 12px;margin:12px 0;word-break:break-all}input{font:inherit;padding:8px 10px;border:1px solid #d8dee4;border-radius:6px;width:100%;box-sizing:border-box}
button{font:inherit;margin-top:10px;padding:8px 14px;border-radius:6px;border:1px solid #2563eb;background:#2563eb;color:#fff;cursor:pointer}details{margin-top:18px}.dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#d97706;margin-right:6px}</style>
</head><body><div class="card">${body}</div></body></html>`;
}

function errorPage(res: ServerResponse, status: number, message: string, lang: Language): number {
  const title = lang === "zh" ? "授权失败" : "Authorization Failed";
  return html(res, status, page(title, `<h1>${title}</h1><p>${esc(message)}</p>`, lang));
}

function finish(res: ServerResponse, request: { redirect_uri: string; state?: string; code?: string }, base: string, error?: string): number {
  const target = new URL(request.redirect_uri);
  if (error) target.searchParams.set("error", error);
  else target.searchParams.set("code", request.code!);
  if (request.state) target.searchParams.set("state", request.state);
  target.searchParams.set("iss", base);
  return redirect(res, target.toString());
}

function parseBasic(req: IncomingMessage): { id: string; secret: string } | undefined {
  const auth = String(req.headers.authorization ?? "");
  if (!auth.toLowerCase().startsWith("basic ")) return undefined;
  const decoded = Buffer.from(auth.slice(6).trim(), "base64").toString("utf8");
  const i = decoded.indexOf(":");
  if (i < 0) return undefined;
  return { id: decodeURIComponent(decoded.slice(0, i)), secret: decodeURIComponent(decoded.slice(i + 1)) };
}

function parseForm(req: IncomingMessage, body: string): URLSearchParams {
  if (String(req.headers["content-type"] ?? "").includes("application/json")) {
    const obj = JSON.parse(body || "{}") as Record<string, unknown>;
    return new URLSearchParams(Object.entries(obj).filter(([, v]) => typeof v === "string") as [string, string][]);
  }
  return new URLSearchParams(body);
}

export function protectedResourceMetadata(base: string): Record<string, unknown> {
  return { resource: `${base}/mcp`, authorization_servers: [base], bearer_methods_supported: ["header"], resource_name: "pi-mcp-bridge" };
}

export function authorizationServerMetadata(base: string): Record<string, unknown> {
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    scopes_supported: ["mcp"],
    authorization_response_iss_parameter_supported: true,
  };
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * OAuth 相关路由。处理了返回写出的字节数，不是 OAuth 路由返回 undefined。
 * 授权页不会自动放行：要么在本机面板里批准，要么输入只在面板里显示的口令。
 */
export async function handleOAuth(req: IncomingMessage, res: ServerResponse, url: URL, ctx: OAuthContext): Promise<number | undefined> {
  const p = url.pathname;
  const method = req.method ?? "GET";

  if (method === "OPTIONS" && (p.startsWith("/.well-known/") || p.startsWith("/oauth/"))) {
    res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "content-type, authorization, mcp-protocol-version" });
    res.end();
    return 0;
  }
  // 临时链接不需要 OAuth：不给它发布受保护资源元数据，客户端就不会尝试授权流程。
  if (p.startsWith("/.well-known/oauth-protected-resource/mcp/t/")) return json(res, 404, { error: "temporary links do not use OAuth" });
  if (method === "GET" && (p === "/.well-known/oauth-protected-resource" || p.startsWith("/.well-known/oauth-protected-resource/"))) {
    return json(res, 200, protectedResourceMetadata(ctx.base));
  }
  if (method === "GET" && (p.startsWith("/.well-known/oauth-authorization-server") || p.startsWith("/.well-known/openid-configuration"))) {
    return json(res, 200, authorizationServerMetadata(ctx.base));
  }

  const lang: Language = ctx.language === "zh" ? "zh" : "en";
  try {
    if (p === "/oauth/register" && method === "POST") {
      const meta = JSON.parse((await ctx.readBody()) || "{}") as Record<string, unknown>;
      return json(res, 201, ctx.store.register(meta));
    }

    if (p === "/oauth/token" && method === "POST") {
      const form = parseForm(req, await ctx.readBody());
      return json(res, 200, ctx.store.exchange(form, parseBasic(req)), { Pragma: "no-cache" });
    }

    if (p === "/oauth/authorize" && method === "GET") {
      let request;
      try {
        request = ctx.store.createRequest(url.searchParams, ctx.ip);
      } catch (error) {
        return errorPage(res, 400, error instanceof Error ? error.message : String(error), lang);
      }
      return redirect(res, `${ctx.base}/oauth/wait?req=${request.id}`);
    }

    if (p === "/oauth/wait" && method === "GET") {
      const request = ctx.store.request(url.searchParams.get("req") ?? "");
      if (!request) {
        return errorPage(
          res,
          404,
          lang === "zh"
            ? "授权请求不存在或已过期（10 分钟）。请回到原应用重新连接。"
            : "Authorization request not found or expired (10 minutes). Return to your client app and try again.",
          lang,
        );
      }
      if (request.status === "approved") return finish(res, request, ctx.base);
      if (request.status === "denied") return finish(res, request, ctx.base, "access_denied");
      const host = new URL(request.redirect_uri).host;
      const self = `${ctx.base}/oauth/wait?req=${request.id}`;
      const body = lang === "zh"
        ? `<h1>请在电脑上确认授权</h1>
<p><span class="dot"></span><b>${esc(request.client_name)}</b> 请求访问这台电脑上的 pi-mcp-bridge（文件读写和命令执行）。</p>
<div class="box muted">回调地址：${esc(host)}<br>请求编号：${esc(request.id.slice(0, 8))}</div>
<p>打开电脑上的 pi-mcp-bridge 面板，核对请求编号后点“允许”。本页面会自动跳转。</p>
<details><summary class="muted">不在电脑前？用口令授权</summary>
<form method="post" action="${esc(ctx.base)}/oauth/passphrase"><input type="hidden" name="req" value="${esc(request.id)}">
<p class="muted">口令只显示在 pi-mcp-bridge 面板的设置页里。</p><input name="passphrase" type="password" autocomplete="off" placeholder="口令"><button type="submit">授权</button></form></details>`
        : `<h1>Approve on your computer</h1>
<p><span class="dot"></span><b>${esc(request.client_name)}</b> is requesting access to pi-mcp-bridge on this PC (file access and shell commands).</p>
<div class="box muted">Redirect host: ${esc(host)}<br>Request ID: ${esc(request.id.slice(0, 8))}</div>
<p>Open the pi-mcp-bridge panel on your PC, verify the request ID, and click <b>Allow</b>. This page will redirect automatically.</p>
<details><summary class="muted">Away from your PC? Authorize with passphrase</summary>
<form method="post" action="${esc(ctx.base)}/oauth/passphrase"><input type="hidden" name="req" value="${esc(request.id)}">
<p class="muted">The passphrase is shown in the Settings tab of your pi-mcp-bridge panel.</p><input name="passphrase" type="password" autocomplete="off" placeholder="Passphrase"><button type="submit">Authorize</button></form></details>`;
      return html(res, 200, page(lang === "zh" ? "等待授权" : "Waiting for approval", body, lang, self));
    }

    if (p === "/oauth/passphrase" && method === "POST") {
      const form = new URLSearchParams(await ctx.readBody());
      const id = form.get("req") ?? "";
      const request = ctx.store.request(id);
      if (!request || request.status !== "pending") {
        return errorPage(res, 404, lang === "zh" ? "授权请求不存在或已处理。" : "Authorization request not found or already settled.", lang);
      }
      const given = form.get("passphrase") ?? "";
      if (!ctx.passphrase || !safeEqual(given, ctx.passphrase)) {
        // 输错一次就作废这个请求，防止暴力尝试。
        ctx.store.decide(id, false, "passphrase");
        return errorPage(
          res,
          403,
          lang === "zh"
            ? "口令不正确，本次授权请求已作废。请回到原应用重新连接。"
            : "Incorrect passphrase. This authorization request has been voided; start again from your client app.",
          lang,
        );
      }
      ctx.store.decide(id, true, "passphrase");
      // 先返回一个页面再跳转：避免浏览器把 form-action 限制套用到后续指向回调地址的重定向上。
      const next = `${ctx.base}/oauth/wait?req=${id}`;
      const title = lang === "zh" ? "已授权" : "Authorized";
      const msg = lang === "zh" ? "正在返回原应用…" : "Returning to your app…";
      return html(res, 200, page(title, `<h1>${title}</h1><p>${msg}</p>`, lang, next).replace('content="2;', 'content="0;'));
    }
  } catch (error) {
    if (error instanceof OAuthError) return json(res, error.status, { error: error.code, error_description: error.message });
    if (error instanceof SyntaxError) return json(res, 400, { error: "invalid_request", error_description: "Malformed request body." });
    throw error;
  }
  return undefined;
}
