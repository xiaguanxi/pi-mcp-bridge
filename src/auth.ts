import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Hub } from "./hub.ts";

const ACCESS_TTL_MS = 60 * 60 * 1000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
const AUTH_REQUEST_TTL_MS = 10 * 60 * 1000;
const MAX_CLIENTS = 200;

export interface AuthClient {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  token_endpoint_auth_method: "none" | "client_secret_post" | "client_secret_basic";
  secret_hash?: string;
  created_at: number;
  approved_at?: number;
  last_used_at?: number;
  revoked_at?: number;
}

interface TokenRecord {
  hash: string;
  client_id: string;
  kind: "access" | "refresh";
  expires_at: number;
  resource?: string;
}

interface CodeRecord {
  hash: string;
  client_id: string;
  redirect_uri: string;
  challenge: string;
  resource?: string;
  expires_at: number;
}

export interface AuthRequest {
  id: string;
  client_id: string;
  client_name: string;
  redirect_uri: string;
  state?: string;
  challenge: string;
  resource?: string;
  created_at: number;
  status: "pending" | "approved" | "denied";
  via?: "panel" | "passphrase";
  ip: string;
  /** 批准后生成的授权码，只在跳转时使用一次。 */
  code?: string;
}

interface StoreFile {
  clients: AuthClient[];
  tokens: TokenRecord[];
}

export class OAuthError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function token(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

function safeEqualHex(a: string, b: string): boolean {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && timingSafeEqual(x, y);
}

function validRedirect(uri: string): boolean {
  try {
    const u = new URL(uri);
    if (u.hash) return false;
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]");
  } catch {
    return false;
  }
}

/** 最小可用的 OAuth 2.1 授权服务器存储：动态注册的客户端、访问令牌和刷新令牌（只存哈希）。 */
export class AuthStore {
  private readonly file: string;
  private readonly hub: Hub;
  private data: StoreFile;
  private readonly codes = new Map<string, CodeRecord>();
  private readonly requests = new Map<string, AuthRequest>();

  constructor(dataDir: string, hub: Hub) {
    this.file = path.join(dataDir, "auth.json");
    this.hub = hub;
    this.data = existsSync(this.file) ? (JSON.parse(readFileSync(this.file, "utf8")) as StoreFile) : { clients: [], tokens: [] };
    this.prune();
  }

  private save(): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 1), "utf8");
    renameSync(tmp, this.file);
  }

  private prune(): void {
    const now = Date.now();
    this.data.tokens = this.data.tokens.filter((t) => t.expires_at > now);
    for (const [k, c] of this.codes) if (c.expires_at < now) this.codes.delete(k);
    for (const [k, r] of this.requests) if (r.created_at + AUTH_REQUEST_TTL_MS < now) this.requests.delete(k);
    // 注册了但从未批准、超过一天的客户端清掉，避免无限注册把文件撑大。
    this.data.clients = this.data.clients.filter((c) => c.approved_at || c.created_at + 24 * 3600 * 1000 > now);
  }

  client(id: string): AuthClient | undefined {
    return this.data.clients.find((c) => c.client_id === id);
  }

  clients(): AuthClient[] {
    return this.data.clients.filter((c) => c.approved_at);
  }

  pendingRequests(): AuthRequest[] {
    this.prune();
    return [...this.requests.values()].filter((r) => r.status === "pending");
  }

  /** RFC 7591 动态客户端注册。 */
  register(meta: Record<string, unknown>): Record<string, unknown> {
    this.prune();
    if (this.data.clients.length >= MAX_CLIENTS) throw new OAuthError("invalid_client_metadata", "Too many registered clients.");
    const uris = Array.isArray(meta.redirect_uris) ? meta.redirect_uris.filter((u): u is string => typeof u === "string") : [];
    if (uris.length === 0 || uris.length > 10 || !uris.every(validRedirect)) {
      throw new OAuthError("invalid_redirect_uri", "redirect_uris must be 1-10 https URLs (http only for localhost).");
    }
    const requested = typeof meta.token_endpoint_auth_method === "string" ? meta.token_endpoint_auth_method : "none";
    const method: AuthClient["token_endpoint_auth_method"] = requested === "client_secret_post" || requested === "client_secret_basic" ? requested : "none";
    const name = typeof meta.client_name === "string" && meta.client_name.trim() ? meta.client_name.trim().slice(0, 80) : new URL(uris[0]!).hostname;
    const client: AuthClient = { client_id: `c_${token(16)}`, client_name: name, redirect_uris: uris, token_endpoint_auth_method: method, created_at: Date.now() };
    let secret: string | undefined;
    if (method !== "none") {
      secret = token(32);
      client.secret_hash = sha256(secret);
    }
    this.data.clients.push(client);
    this.save();
    return {
      client_id: client.client_id,
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: Math.floor(client.created_at / 1000),
      client_name: client.client_name,
      redirect_uris: client.redirect_uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: method,
    };
  }

  /** 校验授权请求参数，创建一个等待本机确认的请求。 */
  createRequest(params: URLSearchParams, ip: string): AuthRequest {
    this.prune();
    const clientId = params.get("client_id") ?? "";
    const client = this.client(clientId);
    if (!client) throw new OAuthError("invalid_client", "Unknown client_id. Register the client again.");
    const redirectUri = params.get("redirect_uri") ?? (client.redirect_uris.length === 1 ? client.redirect_uris[0]! : "");
    if (!client.redirect_uris.includes(redirectUri)) throw new OAuthError("invalid_request", "redirect_uri does not match the registered value.");
    if (params.get("response_type") !== "code") throw new OAuthError("unsupported_response_type", "Only response_type=code is supported.");
    const challenge = params.get("code_challenge") ?? "";
    if (params.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) {
      throw new OAuthError("invalid_request", "PKCE with code_challenge_method=S256 is required.");
    }
    const request: AuthRequest = {
      id: token(12),
      client_id: client.client_id,
      client_name: client.client_name,
      redirect_uri: redirectUri,
      state: params.get("state") ?? undefined,
      challenge,
      resource: params.get("resource") ?? undefined,
      created_at: Date.now(),
      status: "pending",
      ip,
    };
    this.requests.set(request.id, request);
    this.hub.changed("auth");
    return request;
  }

  request(id: string): AuthRequest | undefined {
    this.prune();
    return this.requests.get(id);
  }

  decide(id: string, approve: boolean, via: "panel" | "passphrase" = "panel"): boolean {
    const request = this.request(id);
    if (!request || request.status !== "pending") return false;
    request.status = approve ? "approved" : "denied";
    request.via = via;
    if (approve) {
      const code = token(32);
      request.code = code;
      this.codes.set(sha256(code), {
        hash: sha256(code),
        client_id: request.client_id,
        redirect_uri: request.redirect_uri,
        challenge: request.challenge,
        resource: request.resource,
        expires_at: Date.now() + CODE_TTL_MS,
      });
      const client = this.client(request.client_id);
      if (client) {
        client.approved_at = Date.now();
        delete client.revoked_at;
        this.save();
      }
    }
    this.hub.changed("auth");
    return true;
  }

  private authenticateClient(form: URLSearchParams, basic: { id: string; secret: string } | undefined): AuthClient {
    const clientId = basic?.id ?? form.get("client_id") ?? "";
    const client = this.client(clientId);
    if (!client || client.revoked_at) throw new OAuthError("invalid_client", "Unknown or revoked client.", 401);
    if (client.secret_hash) {
      const secret = basic?.secret ?? form.get("client_secret") ?? "";
      if (!secret || !safeEqualHex(sha256(secret), client.secret_hash)) throw new OAuthError("invalid_client", "Client authentication failed.", 401);
    }
    return client;
  }

  private issue(client: AuthClient, resource: string | undefined): Record<string, unknown> {
    const access = token(32);
    const refresh = token(32);
    const now = Date.now();
    this.data.tokens.push(
      { hash: sha256(access), client_id: client.client_id, kind: "access", expires_at: now + ACCESS_TTL_MS, resource },
      { hash: sha256(refresh), client_id: client.client_id, kind: "refresh", expires_at: now + REFRESH_TTL_MS, resource },
    );
    client.last_used_at = now;
    this.prune();
    this.save();
    this.hub.changed("clients");
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_MS / 1000, refresh_token: refresh };
  }

  /** /oauth/token：授权码换令牌（校验 PKCE）或刷新令牌轮换。 */
  exchange(form: URLSearchParams, basic: { id: string; secret: string } | undefined): Record<string, unknown> {
    this.prune();
    const grant = form.get("grant_type");
    const client = this.authenticateClient(form, basic);
    if (grant === "authorization_code") {
      const raw = form.get("code") ?? "";
      const record = this.codes.get(sha256(raw));
      if (!record || record.expires_at < Date.now() || record.client_id !== client.client_id) throw new OAuthError("invalid_grant", "Invalid or expired authorization code.");
      this.codes.delete(record.hash);
      const redirect = form.get("redirect_uri");
      if (redirect && redirect !== record.redirect_uri) throw new OAuthError("invalid_grant", "redirect_uri mismatch.");
      const verifier = form.get("code_verifier") ?? "";
      const expected = createHash("sha256").update(verifier).digest("base64url");
      if (!verifier || expected !== record.challenge) throw new OAuthError("invalid_grant", "PKCE verification failed.");
      return this.issue(client, record.resource ?? form.get("resource") ?? undefined);
    }
    if (grant === "refresh_token") {
      const hash = sha256(form.get("refresh_token") ?? "");
      const record = this.data.tokens.find((t) => t.kind === "refresh" && t.hash === hash && t.client_id === client.client_id);
      if (!record || record.expires_at < Date.now()) throw new OAuthError("invalid_grant", "Invalid or expired refresh token.");
      this.data.tokens = this.data.tokens.filter((t) => t !== record);
      return this.issue(client, record.resource);
    }
    throw new OAuthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token.");
  }

  /** 校验 MCP 请求的 Bearer 令牌，返回对应客户端。 */
  verify(accessToken: string): AuthClient | undefined {
    const hash = sha256(accessToken);
    const record = this.data.tokens.find((t) => t.kind === "access" && t.hash === hash);
    if (!record || record.expires_at < Date.now()) return undefined;
    const client = this.client(record.client_id);
    if (!client || client.revoked_at) return undefined;
    if (!client.last_used_at || Date.now() - client.last_used_at > 60_000) {
      client.last_used_at = Date.now();
      this.save();
    }
    return client;
  }

  revoke(clientId: string): boolean {
    const client = this.client(clientId);
    if (!client) return false;
    client.revoked_at = Date.now();
    delete client.approved_at;
    this.data.tokens = this.data.tokens.filter((t) => t.client_id !== clientId);
    this.save();
    this.hub.changed("clients");
    return true;
  }
}
