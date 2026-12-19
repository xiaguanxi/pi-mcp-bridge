import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { startApp, type App } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { Logger } from "../src/log.ts";

const shell = process.platform === "win32" ? "powershell" : "bash";
let app: App;
let base: string;
let ui: string;
let key: string;
let tmp: string;
let configPath: string;

function uiApi(p: string, body?: unknown) {
  return fetch(`${ui}${p}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "x-pb-key": key, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

interface LinkView { id: string; label: string; url: string; status: string; expiresAt: number; uses: number }
async function state() {
  return (await (await uiApi("/api/state")).json()) as {
    tempLinks: LinkView[];
    approvals: { id: string; tool: string; client: string; danger?: string }[];
    activities: { tool: string; status: string; client: string }[];
    status: { policy: string };
  };
}

async function until<T>(fn: () => Promise<T | undefined>, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

let rpcId = 0;
function rpc(url: string, method: string, params?: unknown, headers: Record<string, string> = {}) {
  return fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) });
}

describe("temporary links and full access", () => {
  before(async () => {
    tmp = mkdtempSync(path.join(os.tmpdir(), "pi-mcp-bridge-temp-"));
    configPath = path.join(tmp, "config.json");
    writeFileSync(configPath, JSON.stringify({ folders: [{ path: tmp, enabled: true, access: "rw" }], port: 0, uiPort: 0, skillRoots: [], policy: "ask-writes", approvalTimeoutSeconds: 5 }));
    const config = loadConfig({ configPath });
    key = config.uiKey;
    app = await startApp(config, new Logger(tmp));
    base = `http://127.0.0.1:${app.port}`;
    ui = `http://127.0.0.1:${app.uiPort}`;
  });

  after(async () => {
    await app.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("creates a link with a 24 h default expiry and a UUID suffix", async () => {
    const before = Date.now();
    const res = await uiApi("/api/temp-links", { action: "create", label: "demo" });
    assert.equal(res.status, 200);
    const created = (await res.json()) as { id: string; url: string; expiresAt: number };
    assert.match(created.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(created.url, `${base}/mcp/t/${created.id}`);
    const day = 24 * 3600 * 1000;
    assert.ok(created.expiresAt >= before + day - 1000 && created.expiresAt <= Date.now() + day + 1000);
    const link = (await state()).tempLinks.find((l) => l.id === created.id)!;
    assert.equal(link.status, "active");
    assert.equal(link.label, "demo");
    // 持久化到数据目录，重启后仍在
    assert.ok(readFileSync(path.join(tmp, "temp-links.json"), "utf8").includes(created.id));
  });

  it("serves MCP through the link without any Authorization header", async () => {
    const link = (await state()).tempLinks[0]!;
    const init = await rpc(link.url, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } });
    assert.equal(init.status, 200);
    assert.equal(((await init.json()) as { result: { serverInfo: { name: string } } }).result.serverInfo.name, "pi-mcp-bridge");
    const list = await rpc(link.url, "tools/list");
    const tools = ((await list.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    assert.ok(tools.includes("read"));
    writeFileSync(path.join(tmp, "hello.txt"), "hi from temp link\n");
    const read = await rpc(link.url, "tools/call", { name: "read", arguments: { path: "hello.txt" } });
    assert.match(JSON.stringify(await read.json()), /hi from temp link/);
    const s = await state();
    assert.ok(s.tempLinks[0]!.uses >= 3);
    assert.ok(s.activities.some((a) => a.tool === "read" && a.client.includes("demo")));
    // OAuth 元数据不对临时链接发布，避免客户端改走授权流程
    assert.equal((await fetch(`${base}/.well-known/oauth-protected-resource/mcp/t/${link.id}`)).status, 404);
    // 日志里不出现链接 UUID
    const logDir = path.join(tmp, "logs");
    const logs = readdirSync(logDir).map((f) => readFileSync(path.join(logDir, f), "utf8")).join("\n");
    assert.ok(logs.includes("/mcp/t/<link>"));
    assert.ok(!logs.includes(link.id));
  });

  it("still applies the approval policy to link calls", async () => {
    const link = (await state()).tempLinks[0]!;
    const call = rpc(link.url, "tools/call", { name: "write", arguments: { path: "w.txt", content: "x" } });
    const appr = await until(async () => (await state()).approvals.find((a) => a.tool === "write"));
    assert.match(appr.client, /demo/);
    await uiApi(`/api/approvals/${appr.id}`, { decision: "deny" });
    const body = (await (await call).json()) as { result: { isError?: boolean } };
    assert.equal(body.result.isError, true);
  });

  it("rejects unknown links with 404 and no OAuth challenge", async () => {
    const res = await rpc(`${base}/mcp/t/00000000-0000-4000-8000-000000000000`, "tools/list");
    assert.equal(res.status, 404);
    assert.equal(res.headers.get("www-authenticate"), null);
  });

  it("changes the expiry and stops working once expired", async () => {
    const created = (await (await uiApi("/api/temp-links", { action: "create", minutes: 120 })).json()) as { id: string; url: string; expiresAt: number };
    assert.ok(Math.abs(created.expiresAt - (Date.now() + 2 * 3600 * 1000)) < 5000);
    assert.equal((await uiApi("/api/temp-links", { action: "expiry", id: created.id, minutes: 2 * 24 * 60 })).status, 200);
    const extended = (await state()).tempLinks.find((l) => l.id === created.id)!;
    assert.ok(Math.abs(extended.expiresAt - (Date.now() + 2 * 24 * 3600 * 1000)) < 5000);
    // 模拟到期
    app.tempLinks.get(created.id)!.expires_at = Date.now() - 1;
    const res = await rpc(created.url, "tools/list");
    assert.equal(res.status, 403);
    assert.match(JSON.stringify(await res.json()), /expired/);
    assert.equal((await state()).tempLinks.find((l) => l.id === created.id)!.status, "expired");
  });

  it("revokes a link immediately and cannot extend it afterwards", async () => {
    const created = (await (await uiApi("/api/temp-links", { action: "create", minutes: 60 })).json()) as { id: string; url: string };
    assert.equal((await rpc(created.url, "tools/list")).status, 200);
    assert.equal((await uiApi("/api/temp-links", { action: "revoke", id: created.id })).status, 200);
    const res = await rpc(created.url, "tools/list");
    assert.equal(res.status, 403);
    assert.match(JSON.stringify(await res.json()), /revoked/);
    assert.equal((await state()).tempLinks.find((l) => l.id === created.id)!.status, "revoked");
    assert.equal((await uiApi("/api/temp-links", { action: "expiry", id: created.id, minutes: 60 })).status, 404);
    assert.equal((await uiApi("/api/temp-links", { action: "remove", id: created.id })).status, 200);
    assert.equal((await state()).tempLinks.some((l) => l.id === created.id), false);
  });

  it("saves, returns and resets the copy prompt text", async () => {
    const html = await (await fetch(`${ui}/`)).text();
    assert.ok(html.includes("data-copy-prompt="), "temp link rows have a copy prompt button");
    assert.ok(html.includes('id="cpText"'), "settings has the prompt text editor");
    const s0 = (await (await uiApi("/api/state")).json()) as { status: { copyPromptText: string } };
    assert.equal(s0.status.copyPromptText, "");
    assert.equal((await uiApi("/api/copy-prompt", { text: "  连上后先列出工具  " })).status, 200);
    const s1 = (await (await uiApi("/api/state")).json()) as { status: { copyPromptText: string } };
    assert.equal(s1.status.copyPromptText, "连上后先列出工具");
    assert.equal(JSON.parse(readFileSync(configPath, "utf8")).copyPromptText, "连上后先列出工具");
    assert.equal((await uiApi("/api/copy-prompt", { text: 1 })).status, 400);
    assert.equal((await uiApi("/api/copy-prompt", { text: "x".repeat(4001) })).status, 400);
    assert.equal((await uiApi("/api/copy-prompt", { text: "" })).status, 200);
    assert.equal(JSON.parse(readFileSync(configPath, "utf8")).copyPromptText, "");
  });

  it("full access runs writes and dangerous commands without approval", async () => {
    assert.equal((await uiApi("/api/policy", { mode: "full" })).status, 200);
    assert.equal((await state()).status.policy, "full");
    assert.equal(JSON.parse(readFileSync(configPath, "utf8")).policy, "full");
    const link = (await state()).tempLinks.find((l) => l.status === "active")!;
    const write = (await (await rpc(link.url, "tools/call", { name: "write", arguments: { path: "full.txt", content: "ok" } })).json()) as { result: { isError?: boolean } };
    assert.notEqual(write.result.isError, true);
    assert.equal(readFileSync(path.join(tmp, "full.txt"), "utf8"), "ok");
    // 命令文本命中危险规则（git reset --hard），但只是 echo，不会真的执行。
    const res = await rpc(link.url, "tools/call", { name: shell, arguments: { command: "echo 'git reset --hard'" } });
    const body = (await res.json()) as { result: { isError?: boolean; content: { text: string }[] } };
    assert.notEqual(body.result.isError, true);
    assert.match(body.result.content.map((c) => c.text).join("\n"), /git reset --hard/);
    assert.equal((await state()).approvals.length, 0);
  });

  it("switching to full access releases pending approvals", async () => {
    await uiApi("/api/policy", { mode: "ask-writes" });
    const call = rpc(`${base}/mcp`, "tools/call", { name: "write", arguments: { path: "pending.txt", content: "p" } }, { authorization: `Bearer ${loadConfig({ configPath }).token}` });
    await until(async () => (await state()).approvals.find((a) => a.tool === "write"));
    await uiApi("/api/policy", { mode: "full" });
    const body = (await (await call).json()) as { result: { isError?: boolean } };
    assert.notEqual(body.result.isError, true);
    assert.equal(readFileSync(path.join(tmp, "pending.txt"), "utf8"), "p");
    await uiApi("/api/policy", { mode: "ask-writes" });
  });
});
