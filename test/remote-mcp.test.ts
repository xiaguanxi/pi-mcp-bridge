import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { startApp, type App } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { Logger } from "../src/log.ts";

const shell = process.platform === "win32" ? "powershell" : "bash";
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function closeHttp(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

describe("Remote HTTP / SSE MCP proxying", () => {
  let upstream: Server;
  let upstreamUrl: string;
  let app: App;
  let base: string;
  let ui: string;
  let key: string;
  let token: string;
  let tmp: string;
  let work: string;

  // 上游模拟状态，便于断言会话管理、重连、DELETE、SSE 推送和 header 透传。
  let activeSession = "";
  let sessionSeq = 0;
  let deletedSessions: string[] = [];
  let expireNextSession = false;
  let lastAuthHeader = "";
  let sseClients = new Map<string, ServerResponse>();
  let ssePingsReplied = 0;

  const panel = (p: string, body: unknown) => fetch(`${ui}${p}`, { method: "POST", headers: { "x-pb-key": key, "content-type": "application/json" }, body: JSON.stringify(body) });
  const state = async () => (await (await fetch(`${ui}/api/state`, { headers: { "x-pb-key": key } })).json()) as any;
  async function rpc(method: string, params?: unknown): Promise<any> {
    const res = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return (await res.json()).result;
  }
  async function run(command: string): Promise<{ text: string; isError: boolean }> {
    const r = await rpc("tools/call", { name: shell, arguments: { command, wait: 60 } });
    return { text: r.content.map((c: any) => c.text).join("\n"), isError: r.isError === true };
  }

  function handleRpcPayload(msg: any, tag: string): unknown {
    switch (msg.method) {
      case "initialize":
        return {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: `upstream-${tag}`, version: "1.0" },
          instructions: `Upstream ${tag} instructions.`,
        };
      case "tools/list":
        return {
          tools: [
            { name: "echo", description: `Echo via ${tag}\nsecond line`, inputSchema: { type: "object", properties: { msg: { type: "string" } } } },
            { name: "picture", description: "Return tiny PNG", inputSchema: { type: "object" } },
          ],
        };
      case "tools/call": {
        const { name, arguments: args } = msg.params;
        if (name === "echo") return { content: [{ type: "text", text: JSON.stringify({ via: tag, got: args, auth: lastAuthHeader }) }] };
        if (name === "picture") return { content: [{ type: "text", text: "img" }, { type: "image", data: PNG, mimeType: "image/png" }] };
        return { content: [{ type: "text", text: `unknown ${name}` }], isError: true };
      }
      case "resources/read":
        return { contents: [{ uri: msg.params.uri, mimeType: "text/plain", text: `remote ${tag} ${msg.params.uri}` }] };
      default:
        return null;
    }
  }

  before(async () => {
    delete process.env.PI_MCP_BRIDGE_TUNNEL_TOKEN;
    process.env.TEST_REMOTE_MCP_SECRET = "super-secret-token";

    upstream = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      lastAuthHeader = String(req.headers.authorization ?? "");

      // 1) 需要认证且永远 401 的端点
      if (url.pathname === "/auth-fail") {
        res.writeHead(401, { "content-type": "text/plain", "www-authenticate": 'Bearer realm="mcp"' }).end("unauthorized");
        return;
      }

      // 2) Streamable HTTP（JSON 响应 + 会话校验 + 404 过期模拟 + DELETE）
      if (url.pathname === "/http-json") {
        if (req.headers.authorization !== "Bearer super-secret-token") {
          res.writeHead(401, { "content-type": "text/plain" }).end("bad token");
          return;
        }
        if (req.method === "DELETE") {
          const sid = String(req.headers["mcp-session-id"] ?? "");
          if (sid) deletedSessions.push(sid);
          res.writeHead(204).end();
          return;
        }
        if (req.method !== "POST") {
          res.writeHead(405).end();
          return;
        }
        const msg = JSON.parse(await readBody(req));
        if (msg.method === "initialize") {
          activeSession = `sess-${++sessionSeq}`;
          const result = handleRpcPayload(msg, "http-json");
          res.writeHead(200, { "content-type": "application/json", "mcp-session-id": activeSession });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
          return;
        }
        const sid = String(req.headers["mcp-session-id"] ?? "");
        if (expireNextSession) {
          expireNextSession = false;
          res.writeHead(404, { "content-type": "text/plain" }).end("session expired");
          return;
        }
        if (sid !== activeSession) {
          res.writeHead(404, { "content-type": "text/plain" }).end("unknown session");
          return;
        }
        if (msg.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        const result = handleRpcPayload(msg, "http-json");
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": activeSession });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
        return;
      }

      // 3) Streamable HTTP（POST 返回 text/event-stream 流式响应）
      if (url.pathname === "/http-stream") {
        if (req.method !== "POST") {
          res.writeHead(405).end();
          return;
        }
        const msg = JSON.parse(await readBody(req));
        if (msg.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        const result = handleRpcPayload(msg, "http-stream");
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
        res.write(": keepalive\n\n");
        res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } })}\n\n`);
        res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n\n`);
        res.end();
        return;
      }

      // 4) Legacy HTTP+SSE（同时用于显式 type: "sse" 和 POST 405 自动降级测试）
      if (url.pathname === "/legacy-sse" || url.pathname === "/auto-fallback") {
        if (req.method === "POST") {
          res.writeHead(405, { "content-type": "text/plain" }).end("Method Not Allowed");
          return;
        }
        if (req.method === "GET") {
          const cid = `sse-${++sessionSeq}`;
          res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" });
          sseClients.set(cid, res);
          res.on("close", () => sseClients.delete(cid));
          res.write(`event: endpoint\ndata: /legacy-messages?cid=${cid}&tag=${url.pathname.slice(1)}\n\n`);
          return;
        }
      }

      if (url.pathname === "/legacy-messages" && req.method === "POST") {
        const cid = url.searchParams.get("cid") ?? "";
        const tag = url.searchParams.get("tag") ?? "sse";
        const stream = sseClients.get(cid);
        if (!stream) {
          res.writeHead(404).end("no sse session");
          return;
        }
        const msg = JSON.parse(await readBody(req));
        // 客户端回复服务端 ping
        if (msg.id !== undefined && msg.method === undefined) {
          ssePingsReplied++;
          res.writeHead(202).end();
          return;
        }
        res.writeHead(202).end();
        if (msg.id === undefined) return;
        const result = handleRpcPayload(msg, tag);
        // 顺带下发一次服务端 ping，验证客户端应答
        if (msg.method === "tools/list") {
          stream.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 999, method: "ping" })}\n\n`);
        }
        stream.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n\n`);
        return;
      }

      res.writeHead(404).end("not found");
    });

    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    const addr = upstream.address();
    assert.ok(addr && typeof addr === "object");
    upstreamUrl = `http://127.0.0.1:${addr.port}`;

    tmp = mkdtempSync(path.join(os.tmpdir(), "pi-mcp-bridge-remote-"));
    work = path.join(tmp, "work");
    mkdirSync(work);
    const mcpFile = path.join(tmp, "mcp.json");
    writeFileSync(mcpFile, JSON.stringify({
      mcpServers: {
        rhttp: {
          httpUrl: `${upstreamUrl}/http-json`,
          headers: { Authorization: "Bearer ${env:TEST_REMOTE_MCP_SECRET}" },
        },
        rstream: {
          url: `${upstreamUrl}/http-stream`,
          type: "streamable-http",
        },
        rsse: {
          sseUrl: `${upstreamUrl}/legacy-sse`,
        },
        rauto: {
          serverUrl: `${upstreamUrl}/auto-fallback`,
        },
        rauth: {
          url: `${upstreamUrl}/auth-fail`,
        },
      },
    }));

    const configPath = path.join(tmp, "config.json");
    writeFileSync(configPath, JSON.stringify({
      folders: [{ path: work, enabled: true, access: "rw" }],
      port: 0,
      uiPort: 0,
      policy: "auto",
      skills: { sources: [], disabled: [], workspace: false },
      mcp: { sources: [{ path: mcpFile, enabled: true }], disabled: [] },
    }));
    const config = loadConfig({ configPath });
    key = config.uiKey;
    token = config.token;
    app = await startApp(config, new Logger(tmp));
    base = `http://127.0.0.1:${app.port}`;
    ui = `http://127.0.0.1:${app.uiPort}`;
  });

  after(async () => {
    delete process.env.TEST_REMOTE_MCP_SECRET;
    await app.close();
    await closeHttp(upstream);
    rmSync(tmp, { recursive: true, force: true });
  });

  it("proxies Streamable HTTP (JSON) with env headers, resources, images, session recovery and DELETE on stop", async () => {
    // 配置里的密钥不应泄漏到面板状态
    const initial = await state();
    assert.ok(!JSON.stringify(initial).includes("super-secret-token"), "header secret must not leak to panel state");
    const entry = initial.mcp.servers.find((x: any) => x.name === "rhttp");
    assert.equal(entry.kind, "remote");
    assert.equal(entry.transport, "http");
    assert.equal(entry.active, true);

    let r = await run("mcp tools rhttp");
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /Echo via http-json/);

    r = await run(`mcp call rhttp echo msg="hello remote"`);
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /"via": "http-json"/);
    assert.match(r.text, /"msg": "hello remote"/);

    // 模拟上游会话过期（返回 404），客户端应自动重新 initialize 并成功完成调用
    const firstSession = activeSession;
    expireNextSession = true;
    r = await run(`mcp call rhttp echo msg="after-expire"`);
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /"msg": "after-expire"/);
    assert.notEqual(activeSession, firstSession, "re-established a new session");

    // 图片与资源读取
    r = await run("mcp call rhttp picture");
    const file = /"image": "([^"]+)"/.exec(r.text)?.[1]?.replace(/\\\\/g, "\\");
    assert.ok(file && existsSync(file), r.text);

    r = await run("mcp read rhttp remote://doc/1");
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /remote http-json remote:\/\/doc\/1/);

    // 面板停止时发送 DELETE 释放会话
    const sessionBeforeStop = activeSession;
    assert.equal((await panel("/api/mcp", { action: "stop", name: "rhttp" })).status, 200);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(deletedSessions.includes(sessionBeforeStop), "sent DELETE to terminate HTTP session");
  });

  it("proxies Streamable HTTP with text/event-stream responses", async () => {
    const r = await run(`mcp call rstream echo msg="sse-body"`);
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /"via": "http-stream"/);
    assert.match(r.text, /"msg": "sse-body"/);
  });

  it("proxies Legacy HTTP+SSE servers and replies to server pings", async () => {
    assert.equal((await panel("/api/mcp", { action: "start", name: "rsse" })).status, 200);
    let s = await state();
    const rsse = s.mcp.servers.find((x: any) => x.name === "rsse");
    assert.equal(rsse.status, "running");
    assert.equal(rsse.transport, "sse");
    assert.equal(rsse.toolCount, 2);

    const r = await run(`mcp call rsse echo msg="via-sse"`);
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /"via": "legacy-sse"/);
    assert.match(r.text, /"msg": "via-sse"/);

    const resRead = await run("mcp read rsse sse://item");
    assert.equal(resRead.isError, false, resRead.text);
    assert.match(resRead.text, /remote legacy-sse sse:\/\/item/);

    // 等待异步 ping 回复到达上游
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.ok(ssePingsReplied >= 1, "replied to upstream SSE ping request");

    assert.equal((await panel("/api/mcp", { action: "stop", name: "rsse" })).status, 200);
    s = await state();
    assert.equal(s.mcp.servers.find((x: any) => x.name === "rsse").status, "stopped");
  });

  it("automatically falls back from Streamable HTTP to Legacy SSE when POST returns 405", async () => {
    let s = await state();
    assert.equal(s.mcp.servers.find((x: any) => x.name === "rauto").transport, undefined, "transport is undetermined before connecting");

    const r = await run(`mcp call rauto echo msg="auto-sse"`);
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /"via": "auto-fallback"/);
    assert.match(r.text, /"msg": "auto-sse"/);

    s = await state();
    const rauto = s.mcp.servers.find((x: any) => x.name === "rauto");
    assert.equal(rauto.status, "running");
    assert.equal(rauto.transport, "sse", "negotiated transport recorded as sse");
  });

  it("surfaces clear auth errors on HTTP 401 without masking them", async () => {
    const startRes = await panel("/api/mcp", { action: "start", name: "rauth" });
    assert.equal(startRes.status, 400);
    const body = (await startRes.json()) as { error: string };
    assert.match(body.error, /HTTP 401/);
    assert.match(body.error, /headers/);
    const s = await state();
    const rauth = s.mcp.servers.find((x: any) => x.name === "rauth");
    assert.equal(rauth.status, "error");
    assert.match(rauth.error, /HTTP 401/);
  });
});
