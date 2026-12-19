#!/usr/bin/env node
import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { startApp } from "./app.ts";
import { loadConfig } from "./config.ts";

const { values } = parseArgs({
  options: {
    config: { type: "string" },
    port: { type: "string" },
    root: { type: "string", multiple: true },
    tunnel: { type: "string" },
    "image-probe": { type: "boolean" },
    "no-open": { type: "boolean" },
    /** 由桌面外壳启动：不打开浏览器，输出一行 PI_MCP_BRIDGE_READY {json} 供外壳解析。 */
    shell: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
});

if (values.help) {
  console.log(`pi-mcp-bridge [--config <file>] [--port <n>] [--root <dir> ...] [--tunnel quick|named|none] [--no-open]

  --config       配置文件路径（默认 %APPDATA%\\pi-mcp-bridge\\config.json）
  --port         MCP 端口（默认 8787；本机面板用下一个端口）
  --root         临时指定可读写目录，可重复（不写回配置文件）
  --tunnel       临时覆盖隧道模式（默认使用面板“连接”页里保存的设置）
  --no-open      启动时不自动打开本机面板
  --image-probe  测试用：read 读图片时同时返回 4 种编码，确认客户端能接收哪种`);
  process.exit(0);
}

const tunnelOverride = values.tunnel === "named" || values.tunnel === "quick" || values.tunnel === "none" ? values.tunnel : undefined;
const config = loadConfig({
  configPath: values.config ?? (process.env.PI_MCP_BRIDGE_CONFIG || undefined),
  port: values.port ? Number(values.port) : undefined,
  roots: values.root,
  imageProbe: values["image-probe"],
  tunnel: tunnelOverride,
  defaultEmptyFolders: values.shell === true,
});
const app = await startApp(config);

function openBrowser(url: string): void {
  try {
    if (process.platform === "win32") spawn("rundll32", ["url.dll,FileProtocolHandler", url], { detached: true, stdio: "ignore" }).unref();
    else spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
  } catch {
    // 打不开就算了，地址已经打印出来
  }
}

const policyText = { full: "完全访问（不需要任何审批）", auto: "全部自动（危险命令仍需确认）", "ask-writes": "写入和命令需确认", "ask-all": "每次确认" }[config.policy];
const folders = app.workspace.list();
console.log("");
console.log(`pi-mcp-bridge 已启动`);
console.log(`  配置文件:   ${config.configPath}`);
console.log(`  本机面板:   ${values.shell ? `http://127.0.0.1:${app.uiPort}/（由桌面程序打开）` : app.panelUrl}`);
console.log(`  工具:       ${app.toolNames.join(", ")}`);
console.log(`  目录:       ${folders.filter((f) => f.enabled).map((f) => `${f.path}${f.access === "ro" ? "（只读）" : ""}`).join("; ") || "（未启用任何目录）"}`);
console.log(`  审批策略:   ${policyText}`);
console.log(`  Skill:      ${app.skills.activeSkills().length} 个`);
console.log(`  本机 MCP:   ${app.mcpServers.activeServers().map((s) => s.name).join(", ") || "无"}`);
console.log(`  隧道:       ${{ none: "未启用（在面板“连接”页设置）", quick: "Quick Tunnel", named: "Named Tunnel" }[config.tunnel]}`);
console.log(`  MCP 地址:   ${app.publicUrl()}`);
if (config.allowPathToken) console.log(`  兼容模式:   允许 /mcp/<token> 地址（密钥在 URL 里，建议关闭 allowPathToken）`);
if (config.imageProbe) console.log(`  图片探针:   已开启`);
console.log("");

// 隧道状态变化时在控制台打印一行。
let lastTunnel = "";
app.hub.on("change", (kind: string) => {
  if (kind !== "tunnel") return;
  const s = app.tunnel.state;
  const line = s.status === "connected" ? `隧道已连接：${app.publicUrl()}` : s.status === "error" ? `隧道出错：${s.error}` : "";
  if (line && line !== lastTunnel) console.log(line);
  lastTunnel = line;
});

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  await app.close();
  process.exit(0);
};
(app as typeof app & { onShutdown(fn: () => void): void }).onShutdown(() => void shutdown());
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

if (values.shell) {
  // 外壳退出或崩溃时 stdin 会关闭：跟着退出，避免留下孤儿进程和隧道。
  process.stdin.on("end", () => void shutdown());
  process.stdin.on("error", () => void shutdown());
  process.stdin.resume();
  console.log(`PI_MCP_BRIDGE_READY ${JSON.stringify({ panelUrl: app.panelUrl, uiPort: app.uiPort, uiKey: config.uiKey, port: app.port, publicUrl: app.publicUrl(), tunnel: config.tunnel, tunnelError: null })}`);
} else if (config.openPanel && !values["no-open"]) {
  openBrowser(app.panelUrl);
}
