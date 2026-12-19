import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ImageOptions {
  maxWidth: number;
  maxHeight: number;
  maxBytes: number;
  jpegQuality: number;
}

/** full：完全访问，任何调用（包括危险命令）都不需要审批。 */
export type PolicyMode = "full" | "auto" | "ask-writes" | "ask-all";
export type Language = "en" | "zh";

export interface FolderConfig {
  path: string;
  /** 关闭后模型看不到也访问不了这个目录。 */
  enabled: boolean;
  /** rw：可读写、可作为命令工作目录；ro：只读。 */
  access: "rw" | "ro";
}

/** Skill 来源目录或 MCP 配置文件。path 可以含 ~ 和中间一段 *（例如 ~/.gemini/config/plugins/*\/skills）。 */
export interface SourceConfig {
  path: string;
  enabled: boolean;
}

export interface SkillsConfig {
  sources: SourceConfig[];
  /** 单独关闭的 Skill 名称。 */
  disabled: string[];
  /** 是否加载启用目录里的 .agents/skills。 */
  workspace: boolean;
}

export interface McpConfig {
  /** MCP 配置文件（mcpServers 格式，如 Antigravity、Cursor、Claude Desktop 的配置）。 */
  sources: SourceConfig[];
  /** 单独关闭的服务器名称。 */
  disabled: string[];
  /** 空闲多少分钟后停止服务器进程，下次调用时再启动。 */
  idleMinutes: number;
  /** 单次工具调用的超时秒数。 */
  callTimeoutSeconds: number;
}

export interface Config {
  /** 本机监听地址，只应是回环地址。 */
  host: string;
  /** MCP 和 OAuth 端口（隧道指向这里）。 */
  port: number;
  /** 本机面板端口。只监听回环地址，不要让隧道指向它。 */
  uiPort: number;
  /** 本机面板的访问密钥（放在 URL 的 # 后面，不会发给服务器日志）。 */
  uiKey: string;
  /** 本机静态 Bearer token，只接受 Authorization 头。用于命令行和测试；远程客户端用 OAuth。 */
  token: string;
  /** 兼容 M0：允许 /mcp/<token> 形式的地址。默认关闭，因为密钥会出现在 URL 里。 */
  allowPathToken: boolean;
  /** OAuth 授权页上的备用口令（不在电脑前时用）。只在本机面板里显示。 */
  passphrase: string;
  /** 工具审批策略。 */
  policy: PolicyMode;
  /** 审批等待秒数，超时按拒绝处理。必须小于远程客户端的单次调用超时（Gemini 约 125 秒）。 */
  approvalTimeoutSeconds: number;
  /** 追加的危险命令正则（不区分大小写）。 */
  dangerousPatterns: string[];
  /** 面板与桌面外壳语言：en（默认）或 zh。 */
  language: Language;
  /** 启动时自动打开本机面板。 */
  openPanel: boolean;
  /** 模型可见的目录。第一个启用的读写目录是默认工作目录。旧配置里的 roots / readOnlyRoots 会自动迁移到这里。 */
  folders: FolderConfig[];
  /** --root 命令行参数临时指定的目录（不写回配置文件）。 */
  foldersFromCli: boolean;
  /** 启动时运行的隧道：named（需要 tunnelToken）、quick 或 none。命令行 --tunnel 优先。 */
  tunnel: "named" | "quick" | "none";
  shell: "powershell" | "bash";
  shellPath?: string;
  /** shell 命令超过这个秒数仍未结束就转入后台，返回 task_id。 */
  shellWaitSeconds: number;
  /** wait 参数上限。Gemini 单次调用约 125 秒超时，Cloudflare 免费版对无响应请求约 100 秒超时，所以默认 90。 */
  shellMaxWaitSeconds: number;
  maxConcurrentCalls: number;
  image: ImageOptions;
  skills: SkillsConfig;
  mcp: McpConfig;
  /** 追加到服务器说明末尾的自定义文字。 */
  instructionsExtra: string;
  /** 面板“复制提示词”按钮放在链接后面的文字。留空时用面板内置的默认文字（随界面语言）。 */
  copyPromptText: string;
  cloudflaredPath?: string;
  /** Named Tunnel 的连接器 token（Cloudflare 后台 → Tunnels → 安装连接器里的那串）。也可用环境变量 PI_MCP_BRIDGE_TUNNEL_TOKEN。 */
  tunnelToken?: string;
  /** 公网主机名，例如 agent.example.com。用于 OAuth 元数据和打印地址；不填时按请求的 Host 推断。 */
  publicHostname?: string;
  /** 测试用：read 读图片时同时返回多种编码，确认客户端能收到哪种。 */
  imageProbe: boolean;
  /** 图片编码：auto（Gemini 用嵌入资源，其他用标准 image 块）、image、resource。 */
  imageEncoding: "auto" | "image" | "resource";
  dataDir: string;
  configPath: string;
}

type FileConfig = Partial<Omit<Config, "dataDir" | "configPath" | "foldersFromCli" | "skills" | "mcp">> & {
  skills?: Partial<SkillsConfig>;
  mcp?: Partial<McpConfig>;
  /** 旧版字段，读取时迁移。 */
  roots?: string[];
  readOnlyRoots?: string[];
  skillRoots?: string[];
  excludeSkills?: string[];
};

export function defaultDataDir(): string {
  if (process.platform === "win32") return path.join(process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming"), "pi-mcp-bridge");
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"), "pi-mcp-bridge");
}

export function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

const DEFAULT_SKILL_ROOTS = [
  "~/.agents/skills",
  "~/.claude/skills",
  "~/.codex/skills",
  "~/.cursor/skills",
  "~/.gemini/antigravity/skills",
  "~/.gemini/config/plugins/*/skills",
  "~/.gemini/antigravity/builtin/contrib/skills",
];

function patternExists(pattern: string): boolean {
  const expanded = expandHome(pattern);
  const parts = path.normalize(expanded).split(path.sep);
  const star = parts.indexOf("*");
  if (star < 0) return existsSync(expanded);
  const base = parts.slice(0, star).join(path.sep) || path.sep;
  if (!existsSync(base)) return false;
  const rest = parts.slice(star + 1);
  try {
    return readdirSync(base, { withFileTypes: true }).some((e) => e.isDirectory() && patternExists(path.join(base, e.name, ...rest)));
  } catch {
    return false;
  }
}

function defaultSkillSources(): SourceConfig[] {
  return DEFAULT_SKILL_ROOTS.filter(patternExists).map((p) => ({ path: p, enabled: true }));
}

/** 常见 Agent 的 MCP 配置文件：本机存在时自动加入。 */
function defaultMcpSources(): SourceConfig[] {
  const home = os.homedir();
  const appData = process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
  const claudeDesktop = process.platform === "win32"
    ? path.join(appData, "Claude", "claude_desktop_config.json")
    : process.platform === "darwin"
      ? "~/Library/Application Support/Claude/claude_desktop_config.json"
      : "~/.config/Claude/claude_desktop_config.json";
  const candidates = [
    "~/.gemini/config/mcp_config.json",
    "~/.gemini/settings.json",
    "~/.cursor/mcp.json",
    "~/.codeium/windsurf/mcp_config.json",
    "~/.claude.json",
    claudeDesktop,
  ];
  return candidates.filter((p) => existsSync(expandHome(p))).map((p) => ({ path: p, enabled: true }));
}

export interface ConfigOverrides {
  configPath?: string;
  port?: number;
  roots?: string[];
  imageProbe?: boolean;
  tunnel?: "named" | "quick" | "none";
  /** 桌面程序首次启动时默认不把软件所在目录开放给远程 Agent，等待用户在面板里添加。 */
  defaultEmptyFolders?: boolean;
}

function readFileConfig(configPath: string): FileConfig {
  if (!existsSync(configPath)) return {};
  return JSON.parse(readFileSync(configPath, "utf8").replace(/^\uFEFF/, "")) as FileConfig;
}

function writeFileConfig(configPath: string, file: FileConfig): void {
  mkdirSync(path.dirname(configPath), { recursive: true });
  const tmp = `${configPath}.tmp`;
  writeFileSync(tmp, JSON.stringify(file, null, 2) + "\n", "utf8");
  renameSync(tmp, configPath);
}

/** 把面板里改动的设置写回配置文件，保留其他字段。 */
export function saveConfigPatch(configPath: string, patch: Partial<FileConfig>): void {
  writeFileConfig(configPath, { ...readFileConfig(configPath), ...patch });
}

/** 读取配置文件并补全默认值。首次运行时生成各类密钥并写回文件。 */
export function loadConfig(overrides: ConfigOverrides = {}): Config {
  const dataDir = overrides.configPath ? path.dirname(path.resolve(overrides.configPath)) : defaultDataDir();
  const configPath = overrides.configPath ? path.resolve(overrides.configPath) : path.join(dataDir, "config.json");
  const file = readFileConfig(configPath);
  let dirty = !existsSync(configPath);
  if (!file.token || file.token.length < 32) {
    file.token = randomBytes(24).toString("base64url");
    dirty = true;
  }
  if (!file.uiKey || file.uiKey.length < 24) {
    file.uiKey = randomBytes(18).toString("base64url");
    dirty = true;
  }
  if (!file.passphrase || file.passphrase.length < 12) {
    file.passphrase = randomBytes(9).toString("base64url");
    dirty = true;
  }
  if (!file.folders) {
    // 迁移旧版 roots / readOnlyRoots；都没有时桌面模式默认为空，命令行模式用当前目录。
    const hasLegacy = Boolean((file.roots && file.roots.length) || (file.readOnlyRoots && file.readOnlyRoots.length));
    const legacy = hasLegacy ? (file.roots ?? []) : overrides.defaultEmptyFolders ? [] : [process.cwd()];
    file.folders = [
      ...legacy.map((p): FolderConfig => ({ path: path.resolve(expandHome(p)), enabled: true, access: "rw" })),
      ...(file.readOnlyRoots ?? []).map((p): FolderConfig => ({ path: path.resolve(expandHome(p)), enabled: true, access: "ro" })),
    ];
    delete file.roots;
    delete file.readOnlyRoots;
    dirty = true;
  }
  if (!file.skills) {
    // 迁移旧版 skillRoots / excludeSkills。
    file.skills = {
      sources: file.skillRoots ? file.skillRoots.map((p) => ({ path: p, enabled: true })) : defaultSkillSources(),
      disabled: file.excludeSkills ?? [],
      workspace: true,
    };
    delete file.skillRoots;
    delete file.excludeSkills;
    dirty = true;
  }
  if (!file.mcp) {
    file.mcp = { sources: defaultMcpSources(), disabled: [] };
    dirty = true;
  }
  if (dirty) writeFileConfig(configPath, file);

  const folders = overrides.roots
    ? overrides.roots.map((r): FolderConfig => ({ path: path.resolve(expandHome(r)), enabled: true, access: "rw" }))
    : file.folders.map((f) => ({ path: path.resolve(expandHome(f.path)), enabled: f.enabled !== false, access: f.access === "ro" ? "ro" as const : "rw" as const }));
  const port = overrides.port ?? file.port ?? 8787;
  return {
    host: file.host ?? "127.0.0.1",
    port,
    uiPort: file.uiPort ?? (port === 0 ? 0 : port + 1),
    uiKey: file.uiKey,
    token: file.token,
    allowPathToken: file.allowPathToken ?? false,
    passphrase: file.passphrase,
    policy: (["full", "auto", "ask-writes", "ask-all"] as const).find((p) => p === file.policy) ?? "ask-writes",
    approvalTimeoutSeconds: file.approvalTimeoutSeconds ?? 80,
    dangerousPatterns: file.dangerousPatterns ?? [],
    language: file.language === "zh" ? "zh" : "en",
    openPanel: file.openPanel ?? true,
    folders,
    foldersFromCli: overrides.roots !== undefined,
    tunnel: overrides.tunnel ?? file.tunnel ?? (process.env.PI_MCP_BRIDGE_TUNNEL_TOKEN || file.tunnelToken ? "named" : "none"),
    shell: file.shell ?? (process.platform === "win32" ? "powershell" : "bash"),
    shellPath: file.shellPath,
    shellWaitSeconds: file.shellWaitSeconds ?? 60,
    shellMaxWaitSeconds: file.shellMaxWaitSeconds ?? 90,
    maxConcurrentCalls: file.maxConcurrentCalls ?? 8,
    image: { maxWidth: 1568, maxHeight: 1568, maxBytes: 1_500_000, jpegQuality: 85, ...file.image },
    skills: {
      sources: (file.skills.sources ?? []).map((s) => ({ path: String(s.path), enabled: s.enabled !== false })),
      disabled: file.skills.disabled ?? [],
      workspace: file.skills.workspace !== false,
    },
    mcp: {
      sources: (file.mcp.sources ?? []).map((s) => ({ path: String(s.path), enabled: s.enabled !== false })),
      disabled: file.mcp.disabled ?? [],
      idleMinutes: file.mcp.idleMinutes ?? 15,
      callTimeoutSeconds: file.mcp.callTimeoutSeconds ?? 600,
    },
    instructionsExtra: file.instructionsExtra ?? "",
    copyPromptText: typeof file.copyPromptText === "string" ? file.copyPromptText : "",
    cloudflaredPath: file.cloudflaredPath,
    tunnelToken: process.env.PI_MCP_BRIDGE_TUNNEL_TOKEN || file.tunnelToken,
    publicHostname: file.publicHostname,
    imageProbe: overrides.imageProbe ?? file.imageProbe ?? false,
    imageEncoding: file.imageEncoding ?? "auto",
    dataDir,
    configPath,
  };
}
