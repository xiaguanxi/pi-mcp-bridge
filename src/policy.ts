import { randomBytes } from "node:crypto";
import type { PolicyMode } from "./config.ts";
import type { Hub } from "./hub.ts";
import type { ToolCategory } from "./types.ts";

const BUILTIN_DANGER: [RegExp, string][] = [
  [/\brm\s+(-[a-z]*[rf][a-z]*\s+)+/i, "递归或强制删除（rm -r/-f）"],
  [/\b(Remove-Item|ri|rm|del|erase|rd|rmdir)\b[^|;\n]*\s-(r|recurse|force)\b/i, "递归或强制删除（Remove-Item -Recurse/-Force）"],
  [/\b(rd|rmdir)\s+\/s\b/i, "递归删除目录（rd /s）"],
  [/\bdel\s+[^|;\n]*\/[sq]\b/i, "批量删除（del /s）"],
  [/\bgit\s+reset\s+--hard\b/i, "丢弃本地修改（git reset --hard）"],
  [/\bgit\s+clean\s+-[a-z]*f/i, "删除未跟踪文件（git clean -f）"],
  [/\bgit\s+push\b[^|;\n]*(--force\b|-f\b|--force-with-lease\b)/i, "强制推送（git push --force）"],
  [/\bgit\s+(checkout|restore)\s+(--\s+)?\.(\s|$)/i, "丢弃工作区修改（git checkout/restore .）"],
  [/\bgit\s+branch\s+-D\b/, "强制删除分支（git branch -D）"],
  [/\bformat(\.com)?\s+[a-z]:/i, "格式化磁盘"],
  [/\b(diskpart|mkfs(\.\w+)?|fdisk|bcdedit|vssadmin)\b/i, "磁盘或系统引导操作"],
  [/\bcipher\s+\/w\b/i, "擦除磁盘空闲空间"],
  [/\bdd\s+if=/i, "原始磁盘写入（dd）"],
  [/\b(shutdown|Stop-Computer|Restart-Computer)\b/i, "关机或重启"],
  [/\breg(\.exe)?\s+(delete|add|import)\b/i, "修改注册表（reg）"],
  [/\b(Set|New|Remove|Rename)-Item(Property)?\b[^|;\n]*\bHK(LM|CU|CR|U|CC):/i, "修改注册表（PowerShell）"],
  [/\bSet-ExecutionPolicy\b/i, "修改 PowerShell 执行策略"],
  [/\b(takeown|icacls|cacls)\b/i, "修改文件权限"],
  [/\b(iwr|irm|Invoke-WebRequest|Invoke-RestMethod|curl|wget)\b[^\n]*\|\s*(iex|Invoke-Expression|sh|bash|python|pwsh|powershell)\b/i, "下载并直接执行脚本"],
  [/\b(iex|Invoke-Expression)\b\s*[(]?\s*[(]?\s*(New-Object\s+Net\.WebClient|iwr|irm|Invoke-WebRequest|Invoke-RestMethod)/i, "下载并直接执行脚本"],
  [/\b(Disable|Stop|Set)-(MpPreference|Service)\b[^|;\n]*(Defender|WinDefend|-Disable)/i, "关闭安全防护"],
  [/\b(schtasks\s+\/create|Register-ScheduledTask|New-Service|sc(\.exe)?\s+create)\b/i, "创建计划任务或服务"],
];

/** shell 命令是否命中危险规则，返回原因说明。 */
export function dangerReason(command: string, extra: string[] = []): string | undefined {
  for (const [re, reason] of BUILTIN_DANGER) if (re.test(command)) return reason;
  for (const pattern of extra) {
    try {
      if (new RegExp(pattern, "i").test(command)) return `命中自定义规则 /${pattern}/`;
    } catch {
      // 无效正则直接忽略
    }
  }
  return undefined;
}

export type Decision = "once" | "grant" | "deny";

export interface ApprovalRequest {
  id: string;
  ts: string;
  expiresAt: string;
  clientId: string;
  client: string;
  tool: string;
  category: ToolCategory;
  summary: string;
  command?: string;
  cwd?: string;
  path?: string;
  danger?: string;
}

export interface CallContext {
  clientId: string;
  client: string;
  tool: string;
  category: ToolCategory;
  summary: string;
  args: Record<string, unknown>;
  signal: AbortSignal;
}

export type CheckResult = { ok: true } | { ok: false; reason: string };

const GRANT_MS = 30 * 60 * 1000;

/** 工具审批：按策略决定是否需要本机确认；需要时挂起调用，等面板里的决定或超时。 */
export class Approvals {
  mode: PolicyMode;
  private readonly timeoutMs: number;
  private readonly extraPatterns: string[];
  private readonly hub: Hub;
  private readonly pending = new Map<string, { request: ApprovalRequest; resolve: (d: Decision | "timeout" | "aborted") => void }>();
  /** clientId + 类别 → 到期时间 */
  private readonly grants = new Map<string, number>();

  constructor(options: { mode: PolicyMode; timeoutSeconds: number; extraPatterns: string[]; hub: Hub }) {
    this.mode = options.mode;
    this.timeoutMs = options.timeoutSeconds * 1000;
    this.extraPatterns = options.extraPatterns;
    this.hub = options.hub;
  }

  list(): ApprovalRequest[] {
    return [...this.pending.values()].map((p) => p.request);
  }

  grantsFor(clientId: string): { category: string; expiresAt: string }[] {
    const now = Date.now();
    const out: { category: string; expiresAt: string }[] = [];
    for (const [key, until] of this.grants) {
      const [id, category] = key.split("\u0000");
      if (id === clientId && until > now) out.push({ category: category!, expiresAt: new Date(until).toISOString() });
    }
    return out;
  }

  clearGrants(clientId?: string): void {
    for (const key of [...this.grants.keys()]) if (!clientId || key.startsWith(`${clientId}\u0000`)) this.grants.delete(key);
    this.hub.changed("approvals");
  }

  async check(ctx: CallContext): Promise<CheckResult> {
    // 完全访问：不做任何审批，危险命令也直接放行。
    if (this.mode === "full") return { ok: true };
    const command = ctx.category === "shell" && typeof ctx.args.command === "string" ? ctx.args.command : undefined;
    const danger = command ? dangerReason(command, this.extraPatterns) : undefined;
    const needs = danger !== undefined || this.mode === "ask-all" || (this.mode === "ask-writes" && ctx.category !== "read");
    if (!needs) return { ok: true };
    const grantKey = `${ctx.clientId}\u0000${ctx.category}`;
    if (!danger && this.mode !== "ask-all" && (this.grants.get(grantKey) ?? 0) > Date.now()) return { ok: true };
    if (ctx.signal.aborted) return { ok: false, reason: "The request was cancelled by the client." };

    const now = Date.now();
    const request: ApprovalRequest = {
      id: randomBytes(8).toString("hex"),
      ts: new Date(now).toISOString(),
      expiresAt: new Date(now + this.timeoutMs).toISOString(),
      clientId: ctx.clientId,
      client: ctx.client,
      tool: ctx.tool,
      category: ctx.category,
      summary: ctx.summary,
      command,
      cwd: typeof ctx.args.cwd === "string" ? ctx.args.cwd : undefined,
      path: typeof ctx.args.path === "string" ? ctx.args.path : undefined,
      danger,
    };
    const decision = await new Promise<Decision | "timeout" | "aborted">((resolve) => {
      const timer = setTimeout(() => resolve("timeout"), this.timeoutMs);
      const onAbort = () => resolve("aborted");
      ctx.signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(request.id, {
        request,
        resolve: (d) => {
          clearTimeout(timer);
          ctx.signal.removeEventListener("abort", onAbort);
          resolve(d);
        },
      });
      this.hub.changed("approvals");
    }).finally(() => {
      this.pending.delete(request.id);
      this.hub.changed("approvals");
    });

    if (decision === "once") return { ok: true };
    if (decision === "grant") {
      if (!danger) this.grants.set(grantKey, Date.now() + GRANT_MS);
      return { ok: true };
    }
    if (decision === "timeout") {
      return { ok: false, reason: `The user did not approve this ${ctx.tool} call within ${Math.round(this.timeoutMs / 1000)}s on their PC. Ask them to open the pi-mcp-bridge panel and approve it, or change the approval policy, then retry.` };
    }
    if (decision === "aborted") return { ok: false, reason: "The request was cancelled by the client." };
    return { ok: false, reason: `The user denied this ${ctx.tool} call on their PC${danger ? ` (flagged: ${danger})` : ""}. Do not retry the same action; ask the user how to proceed.` };
  }

  /** 切换策略。切到完全访问时，正在等待的审批一并放行。 */
  setMode(mode: PolicyMode): void {
    this.mode = mode;
    if (mode === "full") for (const entry of [...this.pending.values()]) entry.resolve("once");
    this.hub.changed("approvals");
  }

  decide(id: string, decision: Decision): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    entry.resolve(decision);
    return true;
  }
}
