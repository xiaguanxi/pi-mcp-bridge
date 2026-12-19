import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import { fileURLToPath } from "node:url";
import { AuthStore } from "./auth.ts";
import { type Config, type Language, saveConfigPatch } from "./config.ts";
import { FileShare } from "./files.ts";
import { Hub } from "./hub.ts";
import { Logger } from "./log.ts";
import { McpHandler } from "./mcp.ts";
import { McpRegistry, mcpSection, type McpServerView } from "./mcp-registry.ts";
import { Approvals } from "./policy.ts";
import { startServer } from "./server.ts";
import { TempLinks } from "./temp-links.ts";
import { SkillRegistry, skillsSection, type Skill } from "./skills.ts";
import { createTools } from "./tools.ts";
import { TunnelManager, type TunnelMode, cloudflaredVersion } from "./tunnel.ts";
import { runHealthCheck, type HealthReport } from "./health.ts";
import { startUi } from "./ui.ts";
import { Workspace } from "./workspace.ts";

export interface App {
  server: Server;
  ui: Server;
  port: number;
  uiPort: number;
  panelUrl: string;
  /** 当前公网 MCP 地址（随隧道设置变化）。 */
  publicUrl(): string;
  tunnel: TunnelManager;
  skills: SkillRegistry;
  mcpServers: McpRegistry;
  toolNames: string[];
  hub: Hub;
  auth: AuthStore;
  tempLinks: TempLinks;
  approvals: Approvals;
  workspace: Workspace;
  close(): Promise<void>;
}

function instructions(config: Config, approvals: Approvals, shellName: string, workspace: Workspace, skills: Skill[], servers: McpServerView[]): string {
  const def = workspace.defaultDir();
  const writable = workspace.writable().slice(1);
  const readOnly = workspace.readOnly();
  const where = def
    ? `Default working directory: ${def}.${writable.length ? ` Other writable folders: ${writable.join("; ")}.` : ""}${readOnly.length ? ` Read-only folders: ${readOnly.join("; ")}.` : ""}`
    : readOnly.length
      ? `No writable folder is enabled. Read-only folders: ${readOnly.join("; ")}.`
      : "The user has not enabled any folder yet; file and shell tools will be rejected until they enable one in the pi-mcp-bridge app.";
  const lines = [
    `pi-mcp-bridge gives you file and ${shellName} access to the user's ${process.platform === "win32" ? "Windows" : process.platform} PC.`,
    `${where} Paths may be absolute or relative to the default directory; access outside these folders is rejected.`,
    `Each tool call crosses an intercontinental tunnel (about 0.5 s per call), so batch work: for multi-step tasks write one script with write, run it once with ${shellName}, and have it print the numbers, paths and pass/fail checks the next decision needs. Chain dependent commands in one call.`,
    `Long commands return a task_id instead of blocking; call ${shellName} again with that task_id to collect more output.`,
    ...(approvals.mode === "full" ? [] : [`Some calls need the user's approval on the PC; such a call waits up to ${config.approvalTimeoutSeconds}s. If a call is denied, do not retry it unchanged.`]),
    `Use read to view images (png, jpg, gif, webp, bmp); large images are downscaled automatically.`,
  ];
  const section = skillsSection(skills, shellName);
  if (section) lines.push("", section);
  const mcpText = mcpSection(servers, shellName);
  if (mcpText) lines.push("", mcpText);
  if (config.instructionsExtra.trim()) lines.push("", config.instructionsExtra.trim());
  return lines.join("\n");
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

export async function startApp(config: Config, logger = new Logger(config.dataDir)): Promise<App> {
  const files = new FileShare();
  const hub = new Hub();
  const auth = new AuthStore(config.dataDir, hub);
  const tempLinks = new TempLinks(config.dataDir, hub);
  const approvals = new Approvals({ mode: config.policy, timeoutSeconds: config.approvalTimeoutSeconds, extraPatterns: config.dangerousPatterns, hub });

  // 目录 → Skill（工作区里的 .agents/skills 跟随启用的目录）→ 只读白名单。
  const persist = config.foldersFromCli ? undefined : config.configPath;
  const workspace = new Workspace({ folders: config.folders, extraReadOnly: [], configPath: persist, hub });
  const skills = new SkillRegistry({ config: config.skills, configPath: config.configPath, hub, workspaceFolders: () => workspace.enabled().map((f) => f.path) });
  skills.onDirsChange((dirs) => workspace.setExtraReadOnly(dirs));
  skills.sources(true);
  workspace.onChange(() => skills.sources(true));
  const mcpServers = new McpRegistry({ config: config.mcp, configPath: config.configPath, hub });

  // shell 里的 mcp 命令通过本机面板端口的 /local/mcp/* 接口调用后台。密钥每次启动随机生成，
  // 只能访问这几个接口（不能审批、不能改设置），所以即使模型读到它也不会扩大权限。
  const localKey = randomBytes(24).toString("base64url");
  let uiPortRef = 0;
  const cliPath = fileURLToPath(new URL("./mcp-cli.ts", import.meta.url));
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const shellSetup = () => {
    const env = { PI_MCP_BRIDGE_LOCAL_URL: `http://127.0.0.1:${uiPortRef}`, PI_MCP_BRIDGE_LOCAL_KEY: localKey, PI_MCP_BRIDGE_MCP_CLI: `"${process.execPath}" --no-warnings "${cliPath}"` };
    if (config.shell !== "powershell") {
      const sq = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
      return { env, prelude: `mcp() { ${sq(process.execPath)} --no-warnings ${sq(cliPath)} "$@"; }; ` };
    }
    // 参数以 JSON 放进环境变量，避开 PowerShell 调用原生程序时的引号转义问题。
    // pwsh -Command 不会把函数里原生命令的退出码带出来，所以失败时记在全局变量里，命令结束时统一退出。
    const prelude = `$global:__pbMcpExit = 0; function mcp { $env:PI_MCP_BRIDGE_ARGV = ConvertTo-Json -InputObject @($args) -Compress; try { & ${q(process.execPath)} --no-warnings ${q(cliPath)} } finally { Remove-Item Env:PI_MCP_BRIDGE_ARGV -ErrorAction SilentlyContinue }; if ($LASTEXITCODE) { $global:__pbMcpExit = $LASTEXITCODE } }; `;
    const suffix = "\n;\n$__pbOk = $?; if ($global:__pbMcpExit) { exit $global:__pbMcpExit }; if (-not $__pbOk) { if ($LASTEXITCODE) { exit $LASTEXITCODE } else { exit 1 } }";
    return { env, prelude, suffix };
  };

  const toolSet = createTools(config, workspace.guard, files, () => workspace.cwd(), shellSetup);
  const mcp = new McpHandler(() => toolSet.tools(), {
    instructions: () => instructions(config, approvals, toolSet.shell.name, workspace, skills.activeSkills(), mcpServers.activeServers()),
    maxConcurrentCalls: config.maxConcurrentCalls,
    imageEncoding: config.imageEncoding,
    hub,
    approvals,
  });

  // 隧道设置可在面板里修改；这里保存当前值，修改后写回配置文件。
  let language: Language = config.language;
  let copyPromptText = config.copyPromptText;
  const tunnelSettings = { mode: config.tunnel as TunnelMode, hostname: config.publicHostname, token: config.tunnelToken };
  // 隧道在服务监听后创建，这样 Quick Tunnel 指向的是实际绑定的端口。
  let tunnel: TunnelManager | undefined;
  const server = await startServer({
    host: config.host,
    port: config.port,
    token: config.token,
    allowPathToken: config.allowPathToken,
    publicHost: () => tunnel?.publicHost(),
    language: () => language,
    passphrase: config.passphrase,
    mcp,
    auth,
    tempLinks,
    logger,
    files,
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : config.port;
  const tm = new TunnelManager({ port, cloudflaredPath: config.cloudflaredPath, hub });
  tunnel = tm;
  const publicUrl = () => {
    const host = tm.publicHost();
    return host ? `https://${host}/mcp` : `http://127.0.0.1:${port}/mcp`;
  };
  const toolNames = toolSet.tools().map((t) => t.name);

  // 健康检查：手动触发，或隧道连上后自动跑一次。
  let lastHealth: HealthReport | undefined;
  let healthRunning: Promise<HealthReport> | undefined;
  const checkHealth = () => {
    healthRunning ??= runHealthCheck({ port, tunnel: tm.state, publicHost: tm.publicHost(), language })
      .then((report) => {
        lastHealth = report;
        hub.changed("health");
        return report;
      })
      .finally(() => {
        healthRunning = undefined;
      });
    return healthRunning;
  };
  let lastStatus = tm.state.status;
  hub.on("change", (kind: string) => {
    if (kind !== "tunnel") return;
    if (tm.state.status === "connected" && lastStatus !== "connected") setTimeout(() => void checkHealth(), 3000);
    lastStatus = tm.state.status;
  });
  const cloudflared = { path: tm.binary, version: undefined as string | undefined };
  void cloudflaredVersion(tm.binary).then((v) => {
    cloudflared.version = v;
    hub.changed("tunnel");
  });

  let shutdownHandler: (() => void) | undefined;
  const ui = await startUi({
    host: "127.0.0.1",
    port: config.uiPort,
    key: config.uiKey,
    localKey,
    configPath: config.configPath,
    hub,
    auth,
    tempLinks,
    approvals,
    workspace,
    skills,
    mcpServers,
    onShutdown: () => shutdownHandler?.(),
    language: {
      get: () => language,
      set(next) {
        language = next;
        saveConfigPatch(config.configPath, { language: next });
        hub.changed("status");
      },
    },
    copyPrompt: {
      get: () => copyPromptText,
      set(text) {
        copyPromptText = text;
        saveConfigPatch(config.configPath, { copyPromptText: text });
        hub.changed("status");
      },
    },
    state: () => ({
      publicUrl: publicUrl(),
      tools: toolNames,
      passphrase: config.passphrase,
      tunnel: {
        ...tm.state,
        log: tm.state.log.slice(-25),
        hostname: tunnelSettings.hostname ?? "",
        tokenSet: Boolean(tunnelSettings.token),
        tokenHint: tunnelSettings.token ? `…${tunnelSettings.token.slice(-4)}` : "",
        servicePort: port,
        cloudflared,
      },
      health: lastHealth,
    }),
    tunnelControl: {
      async save(input) {
        const hostname = input.hostname !== undefined ? normalizeHost(input.hostname) : tunnelSettings.hostname;
        if (input.mode === "named" && input.hostname !== undefined && !hostname) throw new Error("公网主机名不能为空，例如 agent.example.com");
        if (input.clearToken) tunnelSettings.token = undefined;
        else if (input.token && input.token.trim()) tunnelSettings.token = input.token.trim();
        tunnelSettings.mode = input.mode;
        tunnelSettings.hostname = hostname;
        saveConfigPatch(config.configPath, { tunnel: tunnelSettings.mode, publicHostname: tunnelSettings.hostname, tunnelToken: tunnelSettings.token });
        tm.apply(tunnelSettings);
      },
      restart: () => tm.restart(),
      stop: () => tm.stop(),
      health: () => checkHealth(),
    },
  });
  const uiAddress = ui.address();
  const uiPort = typeof uiAddress === "object" && uiAddress ? uiAddress.port : config.uiPort;
  uiPortRef = uiPort;

  const app: App & { onShutdown(fn: () => void): void } = {
    server,
    ui,
    port,
    uiPort,
    panelUrl: `http://127.0.0.1:${uiPort}/#k=${config.uiKey}`,
    publicUrl,
    tunnel: tm,
    skills,
    mcpServers,
    toolNames,
    hub,
    auth,
    tempLinks,
    approvals,
    workspace,
    onShutdown(fn) {
      shutdownHandler = fn;
    },
    close: async () => {
      tm.stop();
      mcpServers.stopAll();
      toolSet.shell.killAll();
      await Promise.all([closeServer(server), closeServer(ui)]);
    },
  };
  // 按配置启动隧道（命令行 --tunnel 可在 main.ts 里覆盖）。
  if (tunnelSettings.mode !== "none") tm.apply(tunnelSettings);
  else tm.stop();
  return app;
}

/** 接受 "agent.example.com"、"https://agent.example.com/mcp" 等写法，统一成主机名。 */
function normalizeHost(input: string): string | undefined {
  const s = input.trim();
  if (!s) return undefined;
  try {
    const host = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`).host.toLowerCase();
    if (!/^[a-z0-9.-]+(:\d+)?$/.test(host) || !host.includes(".")) throw new Error("bad host");
    return host;
  } catch {
    throw new Error(`不是有效的主机名：${input}`);
  }
}
