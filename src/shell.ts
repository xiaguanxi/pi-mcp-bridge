import { spawn } from "node:child_process";
import { constants, existsSync, writeFileSync } from "node:fs";
import { access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PathGuard } from "./paths.ts";
import { formatSize, truncateTail } from "./truncate.ts";
import type { ToolResult } from "./types.ts";

export interface ShellInput {
  command?: string;
  cwd?: string;
  timeout?: number;
  wait?: number;
  task_id?: string;
  kill?: boolean;
}

interface Task {
  id: string;
  command: string;
  cwd: string;
  startedAt: number;
  endedAt?: number;
  output: string;
  /** 已经交给模型的输出长度。 */
  cursor: number;
  /** 内存里因超限丢弃的前缀长度。 */
  dropped: number;
  exitCode?: number | null;
  done: boolean;
  /** 曾以“仍在运行”返回过，模型已经拿到 task_id。 */
  backgrounded: boolean;
  killed: boolean;
  timedOut: boolean;
  error?: string;
  controller: AbortController;
  finished: Promise<void>;
  timer?: NodeJS.Timeout;
}

const MAX_TASK_MEMORY = 32 * 1024 * 1024;
const KEEP_FINISHED_MS = 30 * 60 * 1000;
const MAX_RUNNING_TASKS = 8;

const POWERSHELL_ARGS = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"];

function findOnPath(exe: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, exe);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function resolvePowerShell(configured?: string): { shell: string; args: string[]; isPwsh7: boolean } {
  if (configured) return { shell: configured, args: POWERSHELL_ARGS, isPwsh7: /pwsh(\.exe)?$/i.test(configured) };
  let shell = findOnPath("pwsh.exe");
  if (!shell && process.env.ProgramFiles) {
    const pwsh7 = path.win32.join(process.env.ProgramFiles, "PowerShell", "7", "pwsh.exe");
    if (existsSync(pwsh7)) shell = pwsh7;
  }
  if (shell) return { shell, args: POWERSHELL_ARGS, isPwsh7: true };
  shell = findOnPath("powershell.exe");
  if (!shell && process.env.SystemRoot) {
    const winPs = path.win32.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    if (existsSync(winPs)) shell = winPs;
  }
  return { shell: shell ?? "powershell.exe", args: POWERSHELL_ARGS, isPwsh7: false };
}

function resolveBash(configured?: string): { shell: string; args: string[] } {
  if (configured) return { shell: configured, args: ["-c"] };
  for (const candidate of ["/bin/bash", "/usr/bin/bash"]) if (existsSync(candidate)) return { shell: candidate, args: ["-c"] };
  return { shell: findOnPath("bash") ?? "/bin/sh", args: ["-c"] };
}

function killTree(pid: number): void {
  try {
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    else process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 进程已退出
    }
  }
}

async function execCommand(
  shell: string,
  args: string[],
  command: string,
  cwd: string,
  opts: { onData: (data: Buffer) => void; signal: AbortSignal; env: Record<string, string | undefined> },
): Promise<{ exitCode: number | null }> {
  if (opts.signal.aborted) throw new Error("aborted");
  await access(cwd, constants.F_OK).catch(() => {
    throw new Error(`Working directory does not exist: ${cwd}`);
  });
  return new Promise((resolve, reject) => {
    const child = spawn(shell, [...args, command], {
      cwd,
      env: opts.env,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const onAbort = () => {
      if (child.pid) killTree(child.pid);
    };
    opts.signal.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", opts.onData);
    child.stderr?.on("data", opts.onData);
    child.once("error", (err) => {
      opts.signal.removeEventListener("abort", onAbort);
      reject(err);
    });
    child.once("close", (code) => {
      opts.signal.removeEventListener("abort", onAbort);
      resolve({ exitCode: code });
    });
  });
}

export interface ShellOptions {
  kind: "powershell" | "bash";
  shellPath?: string;
  /** 默认工作目录；函数形式以便面板里切换目录后立即生效。 */
  defaultCwd: () => string;
  waitSeconds: number;
  /** wait 参数的上限。必须小于远程客户端的单次调用超时（Gemini 实测约 125 秒）。 */
  maxWaitSeconds: number;
  /** 每条命令前后注入的环境变量和脚本（定义 mcp 命令、传递其退出码）。 */
  setup?: () => { env: Record<string, string>; prelude: string; suffix?: string };
  guard: PathGuard;
}

/**
 * 带“自动转后台”的 shell。命令在 wait 秒内结束就直接返回；否则返回 task_id，
 * 命令继续运行，模型之后用同一个工具传 task_id 取增量输出或结束任务。
 */
export class ShellRunner {
  readonly name: "powershell" | "bash";
  private readonly tasks = new Map<string, Task>();
  private nextId = 1;
  private readonly options: ShellOptions;
  private readonly resolved: { shell: string; args: string[]; isPwsh7: boolean };

  constructor(options: ShellOptions) {
    this.options = options;
    this.name = options.kind;
    this.resolved = options.kind === "powershell"
      ? resolvePowerShell(options.shellPath)
      : { ...resolveBash(options.shellPath), isPwsh7: false };
  }

  get description(): string {
    const shellLabel = this.name === "powershell"
      ? (this.resolved.isPwsh7
        ? "PowerShell 7 (pwsh) on Windows"
        : "Windows PowerShell 5.1 (powershell.exe) on Windows (do not use && or || chaining; use ; and check $LASTEXITCODE)")
      : "bash";
    return [
      `Execute a ${shellLabel} command. Returns stdout and stderr. Output is truncated to the last 2000 lines or 50KB; when truncated, the full output is saved to a file you can read.`,
      `Commands that finish within \`wait\` seconds (default ${this.options.waitSeconds}, max ${this.options.maxWaitSeconds}) return directly with their exit code. Longer commands keep running in the background and return a task_id: call this tool again with {"task_id": "..."} to wait for more output, or {"task_id": "...", "kill": true} to stop it.`,
      "Prefer one script over many small calls: write the script with `write`, then run it once.",
    ].join(" ");
  }

  get inputSchema(): Record<string, unknown> {
    return {
      type: "object",
      properties: {
        command: { type: "string", description: "Command to execute. Omit when polling an existing task_id." },
        cwd: { type: "string", description: "Working directory (default: the default root). Must be inside an allowed root." },
        timeout: { type: "number", description: "Hard limit in seconds; the command is killed when reached. Default: none." },
        wait: { type: "number", description: `Seconds to wait before returning (default ${this.options.waitSeconds}, max ${this.options.maxWaitSeconds}; larger values are capped). The command keeps running in the background afterwards.` },
        task_id: { type: "string", description: "Existing background task to wait on or kill." },
        kill: { type: "boolean", description: "With task_id: stop the task and its child processes." },
      },
    };
  }

  async run(input: ShellInput, signal?: AbortSignal): Promise<ToolResult> {
    this.gc();
    const waitSeconds = clampWait(input.wait, this.options.waitSeconds, this.options.maxWaitSeconds);
    if (input.task_id) {
      const task = this.tasks.get(input.task_id);
      if (!task) return errorResult(`Unknown task_id ${input.task_id}. Tasks are kept for 30 minutes after they finish.`);
      if (input.kill && !task.done) {
        task.killed = true;
        task.controller.abort();
        await withTimeout(task.finished, 10_000);
      } else {
        await this.waitFor(task, waitSeconds, signal);
      }
      return this.render(task);
    }

    const command = input.command?.trim();
    if (!command) return errorResult("Provide `command`, or `task_id` to poll an existing task.");
    const running = [...this.tasks.values()].filter((t) => !t.done).length;
    if (running >= MAX_RUNNING_TASKS) {
      return errorResult(`Too many background tasks are running (${running}). Wait for one to finish or kill one with {"task_id", "kill": true}.`);
    }
    const defaultCwd = this.options.defaultCwd();
    const cwd = await this.options.guard.check(input.cwd ? path.resolve(defaultCwd, input.cwd) : defaultCwd, "write");
    const task = this.start(command, cwd, input.timeout);
    await this.waitFor(task, waitSeconds, signal);
    return this.render(task);
  }

  /** 进程退出时结束所有任务。 */
  killAll(): void {
    for (const task of this.tasks.values()) if (!task.done) task.controller.abort();
  }

  private start(command: string, cwd: string, timeoutSeconds?: number): Task {
    const controller = new AbortController();
    const decoder = new TextDecoder("utf-8");
    const task: Task = {
      id: `t${this.nextId++}`,
      command,
      cwd,
      startedAt: Date.now(),
      output: "",
      cursor: 0,
      dropped: 0,
      done: false,
      backgrounded: false,
      killed: false,
      timedOut: false,
      controller,
      finished: Promise.resolve(),
    };
    if (timeoutSeconds && timeoutSeconds > 0) {
      task.timer = setTimeout(() => {
        task.timedOut = true;
        controller.abort();
      }, timeoutSeconds * 1000);
    }
    const extra = this.options.setup?.() ?? { env: {}, prelude: "" };
    const env = { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1", PI_MCP_BRIDGE: "1", ...extra.env };
    const onData = (data: Buffer) => this.append(task, decoder.decode(data, { stream: true }));
    const fullCommand = this.prefix() + extra.prelude + command + (extra.suffix ?? "");
    task.finished = execCommand(this.resolved.shell, this.resolved.args, fullCommand, cwd, { onData, signal: controller.signal, env })
      .then(
        ({ exitCode }) => {
          task.exitCode = exitCode;
        },
        (error: unknown) => {
          task.exitCode = null;
          if (!controller.signal.aborted) task.error = error instanceof Error ? error.message : String(error);
        },
      )
      .finally(() => {
        this.append(task, decoder.decode());
        if (task.timer) clearTimeout(task.timer);
        task.done = true;
        task.endedAt = Date.now();
      });
    this.tasks.set(task.id, task);
    return task;
  }

  /** PowerShell 默认按系统代码页输出，中文 Windows 下会乱码；统一改为 UTF-8。 */
  private prefix(): string {
    if (this.name !== "powershell") return "";
    return "try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}; ";
  }

  private append(task: Task, text: string): void {
    if (!text) return;
    task.output += text;
    if (task.output.length > MAX_TASK_MEMORY) {
      const drop = task.output.length - MAX_TASK_MEMORY / 2;
      task.output = task.output.slice(drop);
      task.dropped += drop;
      task.cursor = Math.max(0, task.cursor - drop);
    }
  }

  private async waitFor(task: Task, seconds: number, signal?: AbortSignal): Promise<void> {
    if (task.done) return;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    await Promise.race([
      task.finished,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, seconds * 1000);
      }),
      new Promise<void>((resolve) => {
        if (!signal) return;
        onAbort = resolve;
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }

  private render(task: Task): ToolResult {
    const fresh = task.output.slice(task.cursor);
    task.cursor = task.output.length;
    const truncation = truncateTail(fresh);
    const parts: string[] = [];
    if (task.dropped > 0 || truncation.truncated) {
      const file = path.join(os.tmpdir(), `pi-mcp-bridge-${process.pid}-${task.id}.log`);
      writeFileSync(file, task.output, "utf8");
      const note = truncation.truncated
        ? `[Output truncated: showing the last ${truncation.outputLines} of ${truncation.totalLines} lines (${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}).`
        : "[Earlier output was dropped from memory.";
      parts.push(`${note} Output so far is saved to ${file}]`);
    }
    if (truncation.content) parts.push(truncation.content.replace(/\s+$/, ""));
    const elapsed = (((task.endedAt ?? Date.now()) - task.startedAt) / 1000).toFixed(1);
    let isError = false;
    if (!task.done) {
      task.backgrounded = true;
      parts.push(`[Still running after ${elapsed}s · task_id=${task.id}. Call again with {"task_id":"${task.id}"} to wait for more output, or add "kill": true to stop it.]`);
    } else if (task.error) {
      isError = true;
      parts.push(`[Failed to run: ${task.error}]`);
    } else if (task.killed || task.timedOut) {
      isError = true;
      parts.push(`[${task.timedOut ? "Timed out and killed" : "Killed"} after ${elapsed}s · task_id=${task.id}]`);
    } else {
      isError = task.exitCode !== 0;
      parts.push(`[Exit code ${task.exitCode ?? "unknown"} · ${elapsed}s${task.backgrounded ? ` · task_id=${task.id}` : ""}]`);
    }
    return { content: [{ type: "text", text: parts.join("\n\n") }], isError: isError || undefined };
  }

  private gc(): void {
    const now = Date.now();
    for (const [id, task] of this.tasks) {
      if (task.done && task.endedAt && now - task.endedAt > KEEP_FINISHED_MS) this.tasks.delete(id);
    }
  }
}

function clampWait(value: number | undefined, fallback: number, max: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.min(Math.max(n, 0), max);
}

function errorResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

async function withTimeout(promise: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([promise, new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]);
  if (timer) clearTimeout(timer);
}
