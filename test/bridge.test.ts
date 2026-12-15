import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { deflateSync } from "node:zlib";
import { startApp, type App } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { Logger } from "../src/log.ts";

/** 生成一张有效的 2000x2000 PNG（带像素噪声确保体积大于缩放阈值），供图片缩放测试使用。 */
function makeLargePng(width = 2000, height = 2000): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const t = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 2; // RGB
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);
  let seed = 0x12345678;
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    raw[row] = 0;
    for (let i = 1; i < stride; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      raw[row + i] = seed >>> 24;
    }
  }
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 1 })), chunk("IEND", Buffer.alloc(0))]);
}

let app: App;
let base: string;
let token: string;
let root: string;
let outside: string;
let tmp: string;

async function rpc(method: string, params?: unknown, opts: { auth?: "path" | "bearer" | "none"; id?: number | null } = {}) {
  const auth = opts.auth ?? "bearer";
  const url = auth === "path" ? `${base}/mcp/${token}` : `${base}/mcp`;
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (auth === "bearer") headers.authorization = `Bearer ${token}`;
  const body: Record<string, unknown> = { jsonrpc: "2.0", method };
  if (opts.id !== null) body.id = opts.id ?? 1;
  if (params !== undefined) body.params = params;
  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await res.text();
  return { res, json: text ? JSON.parse(text) : undefined };
}

async function call(name: string, args: Record<string, unknown>) {
  const { json } = await rpc("tools/call", { name, arguments: args });
  assert.ok(json.result, `tools/call ${name} returned ${JSON.stringify(json)}`);
  const text = json.result.content.filter((c: { type: string }) => c.type === "text").map((c: { text: string }) => c.text).join("\n");
  return { result: json.result, text };
}

describe("pi-mcp-bridge", () => {
  before(async () => {
    delete process.env.PI_MCP_BRIDGE_TUNNEL_TOKEN;
    tmp = mkdtempSync(path.join(os.tmpdir(), "pi-mcp-bridge-test-"));
    root = path.join(tmp, "root");
    outside = path.join(tmp, "outside");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(root);
    mkdirSync(outside);
    writeFileSync(path.join(outside, "secret.txt"), "nope");
    writeFileSync(path.join(root, "hello.txt"), "line one\nline two\n");
    const configPath = path.join(tmp, "config.json");
    writeFileSync(configPath, JSON.stringify({ roots: [root], port: 0, shellWaitSeconds: 20, skillRoots: [], policy: "auto" }));
    const config = loadConfig({ configPath });
    token = config.token;
    app = await startApp(config, new Logger(tmp));
    base = `http://127.0.0.1:${app.port}`;
  });

  after(async () => {
    await app.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("negotiates the protocol without a session id", async () => {
    const { res, json } = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal(res.headers.get("mcp-session-id"), null);
    assert.equal(json.result.protocolVersion, "2025-11-25");
    assert.match(json.result.instructions, /Default working directory/);
    const old = await rpc("initialize", { protocolVersion: "2024-11-05" });
    assert.equal(old.json.result.protocolVersion, "2025-11-25");
  });

  it("answers notifications with 202 and rejects GET with 405", async () => {
    const { res } = await rpc("notifications/initialized", undefined, { id: null });
    assert.equal(res.status, 202);
    const get = await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(get.status, 405);
    assert.equal(get.headers.get("allow"), "POST");
  });

  it("requires a token and keeps secrets out of the URL", async () => {
    const none = await rpc("tools/list", undefined, { auth: "none" });
    assert.equal(none.res.status, 401);
    assert.match(none.res.headers.get("www-authenticate") ?? "", /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource\/mcp"/);
    assert.equal((await fetch(`${base}/mcp/wrong-token`, { method: "POST", body: "{}" })).status, 401);
    assert.equal((await rpc("tools/list", undefined, { auth: "path" })).res.status, 401, "path token is off by default");
    assert.equal((await rpc("tools/list", undefined, { auth: "bearer" })).res.status, 200);
  });

  it("lists the four pi tools", async () => {
    const { json } = await rpc("tools/list");
    const names = json.result.tools.map((t: { name: string }) => t.name);
    assert.deepEqual(names, ["read", "write", "edit", process.platform === "win32" ? "powershell" : "bash"]);
    assert.ok(JSON.stringify(json.result.tools).length < 6000, "tool definitions stay small");
  });

  it("writes, reads and edits inside the root", async () => {
    let r = await call("write", { path: "sub/new.txt", content: "alpha\nbeta\n" });
    assert.notEqual(r.result.isError, true, r.text);
    r = await call("edit", { path: "sub/new.txt", edits: [{ oldText: "beta", newText: "gamma" }] });
    assert.notEqual(r.result.isError, true, r.text);
    assert.equal(readFileSync(path.join(root, "sub", "new.txt"), "utf8"), "alpha\ngamma\n");
    r = await call("read", { path: "hello.txt" });
    assert.match(r.text, /line two/);
  });

  it("rejects paths outside the allowed roots", async () => {
    let r = await call("read", { path: path.join(outside, "secret.txt") });
    assert.equal(r.result.isError, true);
    assert.match(r.text, /outside the allowed/);
    r = await call("write", { path: path.join(outside, "x.txt"), content: "x" });
    assert.equal(r.result.isError, true);
    assert.equal(existsSync(path.join(outside, "x.txt")), false);
    r = await call("write", { path: "../outside/y.txt", content: "x" });
    assert.equal(r.result.isError, true);
  });

  it("validates arguments and unknown tools", async () => {
    const r = await call("read", {});
    assert.equal(r.result.isError, true);
    const { json } = await rpc("tools/call", { name: "nope", arguments: {} });
    assert.equal(json.error.code, -32602);
  });

  it("returns images as a single downscaled image block", async () => {
    const sample = makeLargePng(1800, 1800);
    const bigPath = path.join(root, "big.png");
    writeFileSync(bigPath, sample);
    const r = await call("read", { path: "big.png" });
    const images = r.result.content.filter((c: { type: string }) => c.type === "image");
    assert.equal(images.length, 1);
    const bytes = Buffer.from(images[0].data, "base64").length;
    assert.ok(bytes <= 1_500_000, `image is ${bytes} bytes`);
    assert.ok(bytes < sample.length, `image ${bytes} should be smaller than original ${sample.length}`);
  });

  it("encodes images as an embedded resource and merges text for Gemini", async () => {
    writeFileSync(path.join(root, "dot.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64"));
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read", arguments: { path: "dot.png" } } });
    const asGemini = await (await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", "user-agent": "Google", authorization: `Bearer ${token}` }, body })).json();
    const types = asGemini.result.content.map((c: { type: string }) => c.type);
    assert.deepEqual(types, ["resource", "text"]);
    assert.equal(asGemini.result.content[0].resource.mimeType, "image/png");
    assert.ok(asGemini.result.content[0].resource.blob.length > 0);
    const asOther = await (await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", "user-agent": "openai-mcp/1.0", authorization: `Bearer ${token}` }, body })).json();
    assert.deepEqual(asOther.result.content.map((c: { type: string }) => c.type), ["text", "image"]);
  });

  it("runs shell commands with UTF-8 output and exit codes", async () => {
    const nodeCmd = process.platform === "win32"
      ? `Write-Output '中文 ok'; & '${process.execPath.replace(/'/g, "''")}' -e "console.log('中文 node')"`
      : "echo '中文 ok'";
    const ok = await call(process.platform === "win32" ? "powershell" : "bash", { command: nodeCmd });
    assert.notEqual(ok.result.isError, true, ok.text);
    assert.match(ok.text, /中文 ok/);
    if (process.platform === "win32") assert.match(ok.text, /中文 node/);
    assert.match(ok.text, /Exit code 0/);
    const bad = await call(process.platform === "win32" ? "powershell" : "bash", { command: "exit 3" });
    assert.equal(bad.result.isError, true);
    assert.match(bad.text, /Exit code 3/);
  });

  it("starts with empty folders on first desktop shell launch", () => {
    const freshDir = mkdtempSync(path.join(os.tmpdir(), "pi-mcp-bridge-fresh-"));
    try {
      const cfg = loadConfig({ configPath: path.join(freshDir, "config.json"), defaultEmptyFolders: true });
      assert.deepEqual(cfg.folders, []);
    } finally {
      rmSync(freshDir, { recursive: true, force: true });
    }
  });

  it("moves long commands to the background and polls them", async () => {
    const shell = process.platform === "win32" ? "powershell" : "bash";
    const sleep = process.platform === "win32" ? "Write-Output start; Start-Sleep -Seconds 3; Write-Output done" : "echo start; sleep 3; echo done";
    const first = await call(shell, { command: sleep, wait: 1 });
    assert.match(first.text, /Still running/);
    const id = /task_id=(t\d+)/.exec(first.text)?.[1];
    assert.ok(id, first.text);
    const second = await call(shell, { task_id: id, wait: 15 });
    assert.match(second.text, /done/);
    assert.match(second.text, /Exit code 0/);
    assert.doesNotMatch(second.text, /start/, "poll returns only new output");
  });

  it("caps wait below the client timeout", async () => {
    const shell = process.platform === "win32" ? "powershell" : "bash";
    const { json } = await rpc("tools/list");
    const tool = json.result.tools.find((t: { name: string }) => t.name === shell);
    assert.match(tool.inputSchema.properties.wait.description, /max 90/);
  });

  it("kills background tasks", async () => {
    const shell = process.platform === "win32" ? "powershell" : "bash";
    const first = await call(shell, { command: process.platform === "win32" ? "Start-Sleep -Seconds 60" : "sleep 60", wait: 1 });
    const id = /task_id=(t\d+)/.exec(first.text)?.[1];
    const killed = await call(shell, { task_id: id, kill: true });
    assert.equal(killed.result.isError, true);
    assert.match(killed.text, /Killed/);
  });

  it("rejects a cwd outside the roots", async () => {
    const r = await call(process.platform === "win32" ? "powershell" : "bash", { command: "pwd", cwd: outside });
    assert.equal(r.result.isError, true);
  });

  it("exposes serverInfo.icons and serves public icon endpoints", async () => {
    const init = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "x-forwarded-proto": "https", "x-forwarded-host": "agent.example.test" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }),
    });
    const { result } = await init.json();
    const icons = result.serverInfo.icons as { src: string; mimeType: string; sizes: string[] }[];
    assert.ok(Array.isArray(icons) && icons.length >= 2);
    assert.equal(icons[0]!.src, "https://agent.example.test/icon.png");
    assert.equal(icons[0]!.mimeType, "image/png");
    assert.equal(icons[1]!.src, "https://agent.example.test/icon.svg");
    assert.equal(icons[1]!.mimeType, "image/svg+xml");

    for (const [p, ct] of [["/icon.png", "image/png"], ["/icon.svg", "image/svg+xml"], ["/favicon.ico", "image/x-icon"], ["/", "text/html"]] as const) {
      const res = await fetch(`${base}${p}`);
      assert.equal(res.status, 200, p);
      assert.ok((res.headers.get("content-type") ?? "").includes(ct), `${p}: ${res.headers.get("content-type")}`);
      assert.equal(res.headers.get("access-control-allow-origin"), "*");
    }
  });
});

describe("image probe", () => {
  let probeApp: App;
  let probeBase: string;
  let probeToken: string;
  let dir: string;

  before(async () => {
    delete process.env.PI_MCP_BRIDGE_TUNNEL_TOKEN;
    dir = mkdtempSync(path.join(os.tmpdir(), "pi-mcp-bridge-probe-"));
    // 1x1 PNG
    writeFileSync(path.join(dir, "dot.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64"));
    const configPath = path.join(dir, "config.json");
    writeFileSync(configPath, JSON.stringify({ roots: [dir], port: 0, skillRoots: [], publicHostname: "example.test", imageProbe: true }));
    const config = loadConfig({ configPath });
    probeToken = config.token;
    probeApp = await startApp(config, new Logger(dir));
    probeBase = `http://127.0.0.1:${probeApp.port}`;
  });

  after(async () => {
    await probeApp.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns the image in four encodings and serves the link", async () => {
    const res = await fetch(`${probeBase}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${probeToken}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read", arguments: { path: "dot.png" } } }) });
    const json = await res.json();
    const types = json.result.content.map((c: { type: string }) => c.type);
    assert.ok(types.includes("image") && types.includes("resource") && types.includes("resource_link"), types.join(","));
    const link = json.result.content.find((c: { type: string }) => c.type === "resource_link").uri as string;
    assert.match(link, /^https:\/\/example\.test\/f\//);
    const file = await fetch(`${probeBase}${new URL(link).pathname}`);
    assert.equal(file.status, 200);
    assert.equal(file.headers.get("content-type"), "image/png");
    assert.equal((await fetch(`${probeBase}/f/unknown.png`)).status, 404);
  });
});
