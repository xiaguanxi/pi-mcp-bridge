import type { Language } from "./config.ts";
import type { TunnelState } from "./tunnel.ts";

export interface HealthItem {
  name: string;
  ok: boolean;
  ms?: number;
  detail: string;
  hint?: string;
}

export interface HealthReport {
  at: string;
  ok: boolean;
  items: HealthItem[];
}

async function timed(url: string, init: RequestInit = {}, timeoutMs = 10_000): Promise<{ res?: Response; body?: string; ms: number; error?: unknown }> {
  const started = Date.now();
  try {
    const res = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    const body = await res.text().catch(() => "");
    return { res, body, ms: Date.now() - started };
  } catch (error) {
    return { ms: Date.now() - started, error };
  }
}

function describeError(error: unknown, zh: boolean): string {
  const e = error as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  if (e?.name === "TimeoutError") return zh ? "超时（10 秒）" : "Timed out (10s)";
  const code = e?.cause?.code;
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return zh ? `域名解析失败（${code}）` : `DNS lookup failed (${code})`;
  if (code === "ECONNREFUSED") return zh ? "连接被拒绝" : "Connection refused";
  if (code === "ECONNRESET") return zh ? "连接被重置" : "Connection reset";
  if (code && /CERT|TLS|SSL/.test(code)) return zh ? `TLS 证书错误（${code}）` : `TLS certificate error (${code})`;
  return e?.cause?.message ?? e?.message ?? String(error);
}

/** Cloudflare 的错误码对应的排查提示。 */
function cloudflareHint(status: number, body: string, port: number, zh: boolean): string | undefined {
  if (status === 530 || /error code: 1033/.test(body)) {
    return zh
      ? "Cloudflare 找不到在线的连接器（1033）：隧道没有连上，或这个主机名指向的是另一条隧道。确认上方隧道状态为“已连接”，并在 Cloudflare 后台核对该主机名属于这条隧道。"
      : "Cloudflare cannot find an active connector (1033): the tunnel is disconnected or this hostname belongs to another tunnel. Verify tunnel status is Connected and check the route in Cloudflare Zero Trust.";
  }
  if (status === 502) {
    return zh
      ? `连接器在线，但连不上本机服务（502）：Cloudflare 后台这个主机名的 Service URL 应为 http://127.0.0.1:${port}。`
      : `Connector is online but cannot reach the local service (502): set the route Service URL in Cloudflare to http://127.0.0.1:${port}.`;
  }
  if (status === 404) {
    return zh
      ? `主机名没有转发到 pi-mcp-bridge：可能 Service URL 指向了别的端口或服务。应为 http://127.0.0.1:${port}。`
      : `Hostname is not routed to pi-mcp-bridge: check that the Service URL points to http://127.0.0.1:${port}.`;
  }
  if (status === 403 || /cf-chl|challenge/i.test(body)) {
    return zh
      ? "被 Cloudflare 安全策略拦截（WAF / Bot Fight Mode / Access）。为这个主机名关闭或放行这些规则，否则 Gemini 等远程客户端也会被拦。"
      : "Blocked by Cloudflare security rules (WAF / Bot Fight Mode / Access). Disable or bypass them for this hostname so remote clients like Gemini can connect.";
  }
  if (status === 1016 || /error code: 1016/.test(body)) {
    return zh
      ? "Cloudflare 找不到源站 DNS 记录（1016）：检查该主机名的 DNS 记录。"
      : "Cloudflare origin DNS error (1016): check the DNS record for this hostname.";
  }
  return undefined;
}

/**
 * 健康检查：本机服务 → 隧道连接 → 公网可达（含 /healthz 是否真的是 pi-mcp-bridge）→ 公网 OAuth 元数据。
 * 公网检查从本机发出，会经过本机的代理或 TUN；远程客户端走的是自己的网络，结果可能不同。
 */
export async function runHealthCheck(options: { port: number; tunnel: TunnelState; publicHost?: string; language?: Language }): Promise<HealthReport> {
  const zh = options.language === "zh";
  const items: HealthItem[] = [];

  const local = await timed(`http://127.0.0.1:${options.port}/healthz`, {}, 5_000);
  const localOk = local.res?.status === 200 && /"pi-mcp-bridge"/.test(local.body ?? "");
  items.push({
    name: zh ? "本机服务" : "Local service",
    ok: localOk,
    ms: local.ms,
    detail: localOk
      ? (zh ? `http://127.0.0.1:${options.port} 正常` : `http://127.0.0.1:${options.port} OK`)
      : local.error
        ? describeError(local.error, zh)
        : `HTTP ${local.res?.status}`,
  });

  const t = options.tunnel;
  if (t.mode === "none") {
    items.push({
      name: zh ? "隧道" : "Tunnel",
      ok: false,
      detail: zh ? "未启用隧道" : "Tunnel disabled",
      hint: zh
        ? "远程客户端（Gemini、ChatGPT）需要公网地址。在上方选择 Named Tunnel 或 Quick Tunnel。"
        : "Remote web clients (Gemini, ChatGPT, Claude) require a public URL. Select Quick Tunnel or Named Tunnel above.",
    });
  } else {
    const ok = t.status === "connected";
    const statusText = zh
      ? { stopped: "已停止", starting: "连接中", connected: `已连接（${t.connections} 条边缘连接）`, error: "出错" }[t.status]
      : { stopped: "Stopped", starting: "Connecting", connected: `Connected (${t.connections} edge connections)`, error: "Error" }[t.status];
    items.push({
      name: zh ? "隧道" : "Tunnel",
      ok,
      detail: `${t.mode === "named" ? "Named Tunnel" : "Quick Tunnel"}: ${statusText}`,
      hint: ok ? undefined : t.error,
    });
  }

  if (options.publicHost) {
    const base = `https://${options.publicHost}`;
    const pub = await timed(`${base}/healthz`);
    if (pub.error) {
      items.push({
        name: zh ? "公网访问" : "Public endpoint",
        ok: false,
        ms: pub.ms,
        detail: describeError(pub.error, zh),
        hint: zh
          ? "本机访问不到公网地址。如果你在用代理，确认代理放行了这个域名；也可能是 DNS 还没生效。"
          : "Cannot reach the public URL from this PC. Check proxy/TUN rules or wait for DNS propagation.",
      });
    } else {
      const ok = pub.res!.status === 200 && /"pi-mcp-bridge"/.test(pub.body ?? "");
      items.push({
        name: zh ? "公网访问" : "Public endpoint",
        ok,
        ms: pub.ms,
        detail: ok
          ? (zh ? `${base}/healthz 正常` : `${base}/healthz OK`)
          : `HTTP ${pub.res!.status}${pub.body ? ` · ${pub.body.replace(/\s+/g, " ").slice(0, 80)}` : ""}`,
        hint: ok ? undefined : cloudflareHint(pub.res!.status, pub.body ?? "", options.port, zh),
      });
      if (ok) {
        const meta = await timed(`${base}/.well-known/oauth-protected-resource/mcp`);
        let metaOk = false;
        let detail = meta.error ? describeError(meta.error, zh) : `HTTP ${meta.res?.status}`;
        if (meta.res?.status === 200) {
          try {
            const doc = JSON.parse(meta.body ?? "{}") as { resource?: string; authorization_servers?: string[] };
            metaOk = doc.resource === `${base}/mcp` && (doc.authorization_servers ?? []).includes(base);
            detail = metaOk
              ? (zh ? "OAuth 元数据指向本地址" : "OAuth metadata matches this URL")
              : (zh ? `元数据地址不一致：${doc.resource}` : `Metadata resource mismatch: ${doc.resource}`);
          } catch {
            detail = zh ? "元数据不是有效的 JSON" : "Metadata is not valid JSON";
          }
        }
        items.push({
          name: zh ? "OAuth 授权" : "OAuth metadata",
          ok: metaOk,
          ms: meta.ms,
          detail,
          hint: metaOk
            ? undefined
            : (zh
              ? "授权服务器的地址和访问地址不一致，远程客户端授权会失败。确认“公网主机名”填写的就是实际访问的域名。"
              : "Authorization server metadata URL does not match the public hostname. Verify the configured public hostname."),
        });
      }
    }
  } else if (t.mode !== "none") {
    items.push({
      name: zh ? "公网访问" : "Public endpoint",
      ok: false,
      detail: zh ? "还没有公网地址" : "No public URL yet",
      hint: t.mode === "quick"
        ? (zh ? "Quick Tunnel 连上后会分配地址。" : "A temporary URL will be assigned once Quick Tunnel connects.")
        : (zh ? "填写公网主机名后再检查。" : "Enter your public hostname and try again."),
    });
  }

  return { at: new Date().toISOString(), ok: items.every((i) => i.ok), items };
}
