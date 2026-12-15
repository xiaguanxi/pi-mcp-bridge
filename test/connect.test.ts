import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { startApp, type App } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { Logger } from "../src/log.ts";

let app: App;
let ui: string;
let key: string;
let tmp: string;
let configPath: string;

const post = (p: string, body: unknown) => fetch(`${ui}${p}`, { method: "POST", headers: { "x-pb-key": key, "content-type": "application/json" }, body: JSON.stringify(body) });
const state = async () => (await (await fetch(`${ui}/api/state`, { headers: { "x-pb-key": key } })).json()) as {
  status: { publicUrl: string };
  tunnel: { mode: string; status: string; error?: string; hostname: string; tokenSet: boolean; tokenHint: string; servicePort: number; log: string[] };
};

async function until<T>(fn: () => Promise<T | undefined>, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("connection settings", () => {
  before(async () => {
    delete process.env.PI_MCP_BRIDGE_TUNNEL_TOKEN;
    tmp = mkdtempSync(path.join(os.tmpdir(), "pi-mcp-bridge-connect-"));
    configPath = path.join(tmp, "config.json");
    // 不存在的 cloudflared：测试“找不到程序”的提示，且不会真的连 Cloudflare。
    writeFileSync(configPath, JSON.stringify({ folders: [{ path: tmp, enabled: true, access: "rw" }], port: 0, uiPort: 0, skillRoots: [], cloudflaredPath: path.join(tmp, "no-cloudflared.exe") }));
    const config = loadConfig({ configPath });
    key = config.uiKey;
    app = await startApp(config, new Logger(tmp));
    ui = `http://127.0.0.1:${app.uiPort}`;
  });

  after(async () => {
    await app.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("starts with no tunnel and a local address", async () => {
    const s = await state();
    assert.equal(s.tunnel.mode, "none");
    assert.equal(s.tunnel.status, "stopped");
    assert.match(s.status.publicUrl, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    assert.equal(s.tunnel.servicePort, app.port);
  });

  it("requires a token for Named Tunnel", async () => {
    assert.equal((await post("/api/tunnel", { mode: "named", hostname: "agent.example.com" })).status, 200);
    const s = await state();
    assert.equal(s.tunnel.status, "error");
    assert.match(s.tunnel.error ?? "", /Tunnel Token/);
    assert.equal(s.status.publicUrl, "https://agent.example.com/mcp");
  });

  it("normalizes the hostname, saves settings and never returns the token", async () => {
    const token = "eyJhIjoiMTIzNDU2Nzg5MCIsInQiOiJhYmNkIn0secretTOKEN";
    assert.equal((await post("/api/tunnel", { mode: "named", hostname: "https://Agent.Example.com/mcp", token })).status, 200);
    const s = await state();
    assert.equal(s.tunnel.hostname, "agent.example.com");
    assert.equal(s.tunnel.tokenSet, true);
    assert.equal(s.tunnel.tokenHint, "…OKEN");
    assert.ok(!JSON.stringify(s).includes(token), "token not exposed to the panel");
    const saved = JSON.parse(readFileSync(configPath, "utf8"));
    assert.equal(saved.tunnel, "named");
    assert.equal(saved.publicHostname, "agent.example.com");
    assert.equal(saved.tunnelToken, token);
    // cloudflared 不存在：给出安装提示
    const err = await until(async () => {
      const t = (await state()).tunnel;
      return t.status === "error" && /cloudflared/.test(t.error ?? "") ? t.error : undefined;
    });
    assert.match(err!, process.platform === "win32" ? /winget install/ : /cloudflared/);
    // 保存时留空 token：保留原值
    await post("/api/tunnel", { mode: "named", hostname: "agent.example.com" });
    assert.equal(JSON.parse(readFileSync(configPath, "utf8")).tunnelToken, token);
  });

  it("rejects invalid hostnames", async () => {
    const r = await post("/api/tunnel", { mode: "named", hostname: "not a host" });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /主机名/);
  });

  it("clears the token and switches modes", async () => {
    await post("/api/tunnel", { mode: "named", clearToken: true });
    assert.equal((await state()).tunnel.tokenSet, false);
    assert.equal(JSON.parse(readFileSync(configPath, "utf8")).tunnelToken, undefined);
    await post("/api/tunnel", { mode: "none" });
    const s = await state();
    assert.equal(s.tunnel.mode, "none");
    assert.equal(s.tunnel.status, "stopped");
    assert.match(s.status.publicUrl, /^http:\/\/127\.0\.0\.1/);
  });

  it("runs a health check", async () => {
    const r = await post("/api/health", {});
    const report = (await r.json()) as { ok: boolean; items: { name: string; ok: boolean; hint?: string }[] };
    const local = report.items.find((i) => i.name === "Local service");
    assert.equal(local?.ok, true);
    const tunnel = report.items.find((i) => i.name === "Tunnel");
    assert.equal(tunnel?.ok, false);
    assert.match(tunnel?.hint ?? "", /public URL/i);
    assert.equal(report.ok, false);
  });

  it("defaults to English and persists language switches", async () => {
    let sum = await (await fetch(`${ui}/api/summary`, { headers: { "x-pb-key": key } })).json();
    assert.equal(sum.language, "en");
    assert.equal((await post("/api/language", { language: "zh" })).status, 200);
    sum = await (await fetch(`${ui}/api/summary`, { headers: { "x-pb-key": key } })).json();
    assert.equal(sum.language, "zh");
    assert.equal(JSON.parse(readFileSync(configPath, "utf8")).language, "zh");
    const report = (await (await post("/api/health", {})).json()) as { items: { name: string; ok: boolean }[] };
    assert.equal(report.items.find((i) => i.name === "本机服务")?.ok, true);
    assert.equal((await post("/api/language", { language: "en" })).status, 200);
  });

  it("exposes tunnel status in the summary", async () => {
    const s = await (await fetch(`${ui}/api/summary`, { headers: { "x-pb-key": key } })).json();
    assert.equal(s.tunnel, "stopped");
    assert.equal(s.tunnelMode, "none");
  });
});
