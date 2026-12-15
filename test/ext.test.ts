import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { startApp, type App } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { Logger } from "../src/log.ts";

const shell = process.platform === "win32" ? "powershell" : "bash";
const fakeServer = fileURLToPath(new URL("./fixtures/fake-mcp.mjs", import.meta.url));

let app: App;
let base: string;
let ui: string;
let key: string;
let token: string;
let tmp: string;
let work: string;
let skillsA: string;
let skillsB: string;
let mcpFile: string;
let configPath: string;

function skill(root: string, name: string, description: string): void {
  mkdirSync(path.join(root, name), { recursive: true });
  writeFileSync(path.join(root, name, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\nBody of ${name}.\n`);
}

const panel = (p: string, body: unknown) => fetch(`${ui}${p}`, { method: "POST", headers: { "x-pb-key": key, "content-type": "application/json" }, body: JSON.stringify(body) });
const state = async () => (await (await fetch(`${ui}/api/state`, { headers: { "x-pb-key": key } })).json()) as any;
async function rpc(method: string, params?: unknown): Promise<any> {
  const res = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return (await res.json()).result;
}
const instructions = async () => (await rpc("initialize", { protocolVersion: "2025-11-25" })).instructions as string;
async function run(command: string): Promise<{ text: string; isError: boolean }> {
  const r = await rpc("tools/call", { name: shell, arguments: { command, wait: 60 } });
  return { text: r.content.map((c: any) => c.text).join("\n"), isError: r.isError === true };
}

describe("M3: skills and local MCP", () => {
  before(async () => {
    delete process.env.PI_MCP_BRIDGE_TUNNEL_TOKEN;
    tmp = mkdtempSync(path.join(os.tmpdir(), "pi-mcp-bridge-ext-"));
    work = path.join(tmp, "work");
    skillsA = path.join(tmp, "skills-a");
    skillsB = path.join(tmp, "skills-b");
    mkdirSync(work);
    skill(skillsA, "alpha", "First skill for testing.");
    skill(skillsA, "shared", "Shared name from A.");
    skill(skillsB, "beta", "Second skill for testing.");
    skill(skillsB, "shared", "Shared name from B.");
    skill(path.join(work, ".agents", "skills"), "local-one", "Workspace skill.");
    mcpFile = path.join(tmp, "mcp.json");
    writeFileSync(mcpFile, JSON.stringify({ mcpServers: { fake: { command: process.execPath, args: [fakeServer], env: { FAKE_ENV: "from-config" } }, remote: { serverUrl: "https://example.com/mcp" } } }));
    configPath = path.join(tmp, "config.json");
    writeFileSync(configPath, JSON.stringify({
      folders: [{ path: work, enabled: true, access: "rw" }],
      port: 0,
      uiPort: 0,
      policy: "auto",
      skills: { sources: [{ path: skillsA, enabled: true }, { path: skillsB, enabled: true }], disabled: [], workspace: true },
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
    await app.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("lists skills from all sources with workspace first and dedupes by name", async () => {
    const s = await state();
    const names = s.skills.sources.flatMap((src: any) => src.skills.filter((k: any) => k.active).map((k: any) => k.name));
    assert.deepEqual(names, ["local-one", "alpha", "shared", "beta"]);
    const shadowed = s.skills.sources.find((src: any) => src.path === skillsB).skills.find((k: any) => k.name === "shared");
    assert.equal(shadowed.active, false);
    assert.equal(shadowed.shadowedBy, skillsA);
    const text = await instructions();
    assert.match(text, /alpha: First skill/);
    assert.match(text, /local-one/);
  });

  it("only exposes enabled skills to read", async () => {
    const r = await rpc("tools/call", { name: "read", arguments: { path: path.join(skillsA, "alpha", "SKILL.md") } });
    assert.notEqual(r.isError, true);
    await panel("/api/skills", { action: "skill", name: "alpha", enabled: false });
    const r2 = await rpc("tools/call", { name: "read", arguments: { path: path.join(skillsA, "alpha", "SKILL.md") } });
    assert.equal(r2.isError, true, "disabled skill directory is no longer readable");
    assert.doesNotMatch(await instructions(), /alpha: First skill/);
    assert.deepEqual(JSON.parse(readFileSync(configPath, "utf8")).skills.disabled, ["alpha"]);
    await panel("/api/skills", { action: "skill", name: "alpha", enabled: true });
  });

  it("toggles a whole source and the workspace source", async () => {
    await panel("/api/skills", { action: "source", path: skillsA, enabled: false });
    let s = await state();
    const active = () => s.skills.sources.flatMap((src: any) => src.skills.filter((k: any) => k.active).map((k: any) => k.name));
    assert.deepEqual(active(), ["local-one", "beta", "shared"], "B's shared becomes visible when A is off");
    await panel("/api/skills", { action: "workspace", enabled: false });
    s = await state();
    assert.ok(!active().includes("local-one"));
    await panel("/api/skills", { action: "workspace", enabled: true });
    await panel("/api/skills", { action: "source", path: skillsA, enabled: true });
  });

  it("adds and removes skill sources", async () => {
    const extra = path.join(tmp, "skills-c");
    skill(extra, "gamma", "Third.");
    assert.equal((await panel("/api/skills", { action: "add-source", path: extra })).status, 200);
    assert.match(await instructions(), /gamma: Third/);
    assert.equal((await panel("/api/skills", { action: "add-source", path: path.join(tmp, "missing") })).status, 400);
    await panel("/api/skills", { action: "remove-source", path: extra });
    assert.doesNotMatch(await instructions(), /gamma/);
  });

  it("lists MCP servers and mentions them in the instructions", async () => {
    const s = await state();
    const fake = s.mcp.servers.find((x: any) => x.name === "fake");
    assert.equal(fake.active, true);
    assert.equal(fake.status, "stopped", "servers start lazily");
    const remote = s.mcp.servers.find((x: any) => x.name === "remote");
    assert.equal(remote.kind, "remote");
    assert.match(remote.error, /暂不支持/);
    const text = await instructions();
    assert.match(text, /`mcp` command/);
    assert.match(text, /- fake/);
    assert.doesNotMatch(text, /- remote/);
  });

  it("calls local MCP tools through the mcp command in the shell", async () => {
    let r = await run("mcp list");
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /"name": "fake"/);
    r = await run("mcp tools fake");
    assert.match(r.text, /"name": "echo"/);
    assert.match(r.text, /Echo the arguments back"/, "only the first description line");
    r = await run(`mcp call fake echo text="hello world" n=3 flag=true`);
    assert.equal(r.isError, false, r.text);
    assert.match(r.text, /"text": "hello world"/);
    assert.match(r.text, /"n": 3/);
    assert.match(r.text, /"env": "from-config"/);
    // 复杂参数用 JSON 文件
    writeFileSync(path.join(work, "args.json"), JSON.stringify({ text: "带 \"引号\" 的中文" }));
    r = await run("mcp call fake echo --args args.json");
    assert.match(r.text, /带 \\"引号\\" 的中文/);
    r = await run(`mcp call fake echo '{"text":"json \\"inline\\""}'`);
    assert.match(r.text, /json \\"inline\\"/);
    // 图片保存到文件
    r = await run("mcp call fake picture");
    const file = /"image": "([^"]+)"/.exec(r.text)?.[1]?.replace(/\\\\/g, "\\");
    assert.ok(file && existsSync(file), r.text);
    // 资源
    r = await run("mcp read fake doc://x");
    assert.match(r.text, /resource doc:\/\/x/);
    // 工具报错时退出码非 0
    r = await run("mcp call fake fail");
    assert.equal(r.isError, true);
    const s = await state();
    assert.equal(s.mcp.servers.find((x: any) => x.name === "fake").status, "running");
    assert.ok(s.activities.some((a: any) => a.tool === "fake.echo" && a.status === "ok"));
  });

  it("refuses disabled servers and sources", async () => {
    await panel("/api/mcp", { action: "server", name: "fake", enabled: false });
    let r = await run("mcp call fake echo");
    assert.equal(r.isError, true);
    assert.match(r.text, /关闭/);
    assert.doesNotMatch(await instructions(), /- fake/);
    assert.equal((await state()).mcp.servers.find((x: any) => x.name === "fake").status, "stopped", "disabling stops the process");
    await panel("/api/mcp", { action: "server", name: "fake", enabled: true });
    await panel("/api/mcp", { action: "source", path: mcpFile, enabled: false });
    r = await run("mcp list");
    assert.doesNotMatch(r.text, /fake/);
    await panel("/api/mcp", { action: "source", path: mcpFile, enabled: true });
  });

  it("starts and stops servers from the panel", async () => {
    assert.equal((await panel("/api/mcp", { action: "start", name: "fake" })).status, 200);
    let fake = (await state()).mcp.servers.find((x: any) => x.name === "fake");
    assert.equal(fake.status, "running");
    assert.equal(fake.toolCount, 3);
    await panel("/api/mcp", { action: "stop", name: "fake" });
    fake = (await state()).mcp.servers.find((x: any) => x.name === "fake");
    assert.equal(fake.status, "stopped");
  });

  it("protects the local endpoint with its own key", async () => {
    assert.equal((await fetch(`${ui}/local/mcp/servers`)).status, 401);
    assert.equal((await fetch(`${ui}/local/mcp/servers`, { headers: { "x-pb-local": key } })).status, 401, "panel key is not accepted");
    assert.equal((await fetch(`${base}/local/mcp/servers`)).status, 404, "not served on the public MCP port");
  });

  it("adds MCP config files and rejects invalid ones", async () => {
    const bad = path.join(tmp, "bad.json");
    writeFileSync(bad, "{ not json");
    const r = await panel("/api/mcp", { action: "add-source", path: bad });
    assert.equal(r.status, 400);
    const other = path.join(tmp, "other.json");
    writeFileSync(other, JSON.stringify({ mcpServers: { fake: { command: "x" }, second: { command: process.execPath, args: [fakeServer] } } }));
    assert.equal((await panel("/api/mcp", { action: "add-source", path: other })).status, 200);
    const s = await state();
    const dup = s.mcp.servers.find((x: any) => x.name === "fake" && x.source === other);
    assert.equal(dup.active, false);
    assert.equal(dup.shadowedBy, mcpFile);
    assert.ok(s.mcp.servers.some((x: any) => x.name === "second" && x.active));
  });
});
