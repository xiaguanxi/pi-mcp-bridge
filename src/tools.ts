import { constants } from "node:fs";
import { access, mkdir, open, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Config } from "./config.ts";
import type { FileShare } from "./files.ts";
import { resizeImage } from "./image.ts";
import type { PathGuard } from "./paths.ts";
import { ShellRunner, type ShellOptions } from "./shell.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateHead } from "./truncate.ts";
import type { BridgeTool, Content, ToolResult } from "./types.ts";

/** 按文件头识别 read 支持的图片格式。 */
async function detectImageMimeType(file: string): Promise<string | null> {
  const handle = await open(file, "r");
  try {
    const buf = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buf, 0, 16, 0);
    const b = buf.subarray(0, bytesRead);
    if (b.length >= 8 && b[0] === 0x89 && b.toString("latin1", 1, 4) === "PNG") return "image/png";
    if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
    if (b.length >= 6 && b.toString("latin1", 0, 3) === "GIF") return "image/gif";
    if (b.length >= 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
    if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return "image/bmp";
    return null;
  } finally {
    await handle.close();
  }
}

/** 只检查必填项和基础类型，挡住模型的明显参数错误。 */
function validateArgs(schema: Record<string, unknown>, args: Record<string, unknown>): string | undefined {
  const required = (schema.required as string[] | undefined) ?? [];
  const props = (schema.properties as Record<string, { type?: string }> | undefined) ?? {};
  for (const key of required) {
    if (args[key] === undefined || args[key] === null) return `Missing required argument "${key}".`;
  }
  for (const [key, value] of Object.entries(args)) {
    const type = props[key]?.type;
    if (!type || value === undefined) continue;
    const actual = Array.isArray(value) ? "array" : typeof value;
    if (type === "number" && actual !== "number") return `Argument "${key}" must be a number.`;
    if (type !== "number" && type !== actual) return `Argument "${key}" must be ${type}.`;
  }
  return undefined;
}

function errorResult(error: unknown): ToolResult {
  return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true };
}

function resolvePath(cwd: string, p: string): string {
  const cleaned = p.startsWith("@") ? p.slice(1) : p;
  return path.resolve(cwd, cleaned);
}

interface EditItem {
  oldText: string;
  newText: string;
}

function normalizeEdits(args: Record<string, unknown>): EditItem[] {
  let raw = args.edits;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      // fall through
    }
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const single = raw as Record<string, unknown>;
    if (typeof single.oldText === "string" && typeof single.newText === "string") raw = [single];
  }
  const edits: EditItem[] = Array.isArray(raw) ? raw.filter((e): e is EditItem => Boolean(e && typeof e === "object" && typeof (e as EditItem).oldText === "string" && typeof (e as EditItem).newText === "string")) : [];
  if (typeof args.oldText === "string" && typeof args.newText === "string") edits.push({ oldText: args.oldText, newText: args.newText });
  if (edits.length === 0) throw new Error("Edit tool input is invalid. edits must contain at least one { oldText, newText } replacement.");
  return edits;
}

function applyEdits(rawText: string, edits: EditItem[], displayPath: string): { result: string; summaryDiff: string } {
  const hasBom = rawText.startsWith("\uFEFF");
  const body = hasBom ? rawText.slice(1) : rawText;
  const usesCrlf = body.includes("\r\n");
  const normalized = body.replace(/\r\n/g, "\n");

  const spans: { start: number; end: number; oldText: string; newText: string }[] = [];
  for (let i = 0; i < edits.length; i++) {
    const oldNorm = edits[i]!.oldText.replace(/\r\n/g, "\n");
    const newNorm = edits[i]!.newText.replace(/\r\n/g, "\n");
    if (!oldNorm) throw new Error(`edits[${i}].oldText must not be empty.`);
    const first = normalized.indexOf(oldNorm);
    if (first < 0) throw new Error(`Could not find edits[${i}].oldText in ${displayPath}. Make sure it matches the file exactly.`);
    if (normalized.indexOf(oldNorm, first + 1) >= 0) throw new Error(`edits[${i}].oldText matched multiple locations in ${displayPath}. Provide more surrounding context so it is unique.`);
    spans.push({ start: first, end: first + oldNorm.length, oldText: oldNorm, newText: newNorm });
  }

  spans.sort((a, b) => a.start - b.start);
  for (let i = 1; i < spans.length; i++) {
    if (spans[i]!.start < spans[i - 1]!.end) throw new Error(`Overlapping edits in ${displayPath}. Merge nearby changes into one edit.`);
  }

  let updated = normalized;
  for (let i = spans.length - 1; i >= 0; i--) {
    const s = spans[i]!;
    updated = updated.slice(0, s.start) + s.newText + updated.slice(s.end);
  }
  const diffLines = spans.map((s) => {
    const lineNo = normalized.slice(0, s.start).split("\n").length;
    const removed = s.oldText.split("\n").map((l) => `-${l}`).join("\n");
    const added = s.newText.split("\n").map((l) => `+${l}`).join("\n");
    return `@@ line ${lineNo} @@\n${removed}\n${added}`;
  });
  const finalBody = usesCrlf ? updated.replace(/\n/g, "\r\n") : updated;
  return { result: (hasBom ? "\uFEFF" : "") + finalBody, summaryDiff: diffLines.join("\n") };
}

export interface ToolSet {
  /** 当前工具列表。默认目录变化后文件工具会按新 cwd 重建。 */
  tools(): BridgeTool[];
  shell: ShellRunner;
}

function buildFileTools(cwd: string, config: Config, guard: PathGuard, files: FileShare): BridgeTool[] {
  const pathNote = `Relative paths resolve against ${cwd}.`;

  const readSchema: Record<string, unknown> = {
    type: "object",
    properties: {
      path: { type: "string", description: "Path to the file to read (relative or absolute)" },
      offset: { type: "number", description: "Line number to start reading from (1-indexed)" },
      limit: { type: "number", description: "Maximum number of lines to read" },
    },
    required: ["path"],
  };
  const read: BridgeTool = {
    name: "read",
    title: "Read file",
    category: "read",
    description: `Read the contents of a file. Supports text files and images (jpg, png, gif, webp, bmp). For text files, output is truncated to ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first). Use offset/limit for large files. ${pathNote} Large images are downscaled to at most ${config.image.maxWidth}x${config.image.maxHeight} before sending.`,
    inputSchema: readSchema,
    annotations: { title: "Read file", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    summarize: (a) => `${a.path ?? ""}${a.offset ? ` @${a.offset}` : ""}${a.limit ? ` +${a.limit}` : ""}`,
    async call(args) {
      const invalid = validateArgs(readSchema, args);
      if (invalid) return errorResult(invalid);
      try {
        const target = resolvePath(cwd, String(args.path));
        const real = await guard.check(target, "read");
        await access(real, constants.R_OK);
        const mimeType = await detectImageMimeType(real);
        const buf = await readFile(real);
        if (mimeType) {
          const resized = resizeImage(buf, mimeType, config.image);
          if (resized) {
            const note = resized.wasResized
              ? `Read image file [${resized.mimeType}] (${resized.originalWidth}x${resized.originalHeight} -> ${resized.width}x${resized.height})`
              : `Read image file [${resized.mimeType}] (${resized.width}x${resized.height})`;
            return { content: [{ type: "text", text: note }, { type: "image", data: resized.data, mimeType: resized.mimeType }] };
          }
          return { content: [{ type: "text", text: `Read image file [${mimeType}]` }, { type: "image", data: buf.toString("base64"), mimeType }] };
        }

        const allLines = buf.toString("utf8").split("\n");
        const startLine = typeof args.offset === "number" && Number.isFinite(args.offset) ? Math.max(0, Math.floor(args.offset) - 1) : 0;
        if (startLine >= allLines.length && allLines.length > 0) {
          return errorResult(`Offset ${startLine + 1} is beyond end of file (${allLines.length} lines total).`);
        }
        const limit = typeof args.limit === "number" && Number.isFinite(args.limit) && args.limit >= 0 ? Math.floor(args.limit) : undefined;
        const endLine = limit === undefined ? allLines.length : Math.min(startLine + limit, allLines.length);
        const selected = allLines.slice(startLine, endLine).join("\n");
        const trunc = truncateHead(selected);
        let text = trunc.content;
        if (trunc.firstLineExceedsLimit) {
          text = `[Line ${startLine + 1} is ${formatSize(Buffer.byteLength(allLines[startLine] ?? "", "utf8"))}, exceeding the ${formatSize(DEFAULT_MAX_BYTES)} limit.]`;
        } else if (trunc.truncated) {
          const next = startLine + trunc.outputLines + 1;
          text += `\n\n[Showing lines ${startLine + 1}-${next - 1} of ${allLines.length} (${formatSize(trunc.outputBytes)}). Use offset=${next} to continue.]`;
        } else if (endLine < allLines.length) {
          text += `\n\n[${allLines.length - endLine} more lines in file. Use offset=${endLine + 1} to continue.]`;
        }
        return { content: [{ type: "text", text }] };
      } catch (error) {
        return errorResult(error);
      }
    },
  };

  const writeSchema: Record<string, unknown> = {
    type: "object",
    properties: {
      path: { type: "string", description: "Path to the file to write (relative or absolute)" },
      content: { type: "string", description: "Content to write to the file" },
    },
    required: ["path", "content"],
  };
  const write: BridgeTool = {
    name: "write",
    title: "Write file",
    category: "write",
    description: `Write content to a file. Creates the file if it doesn't exist, overwrites if it does. Automatically creates parent directories. ${pathNote}`,
    inputSchema: writeSchema,
    annotations: { title: "Write file", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    summarize: (a) => `${a.path ?? ""} (${typeof a.content === "string" ? a.content.length : 0} chars)`,
    async call(args) {
      const invalid = validateArgs(writeSchema, args);
      if (invalid) return errorResult(invalid);
      try {
        const target = resolvePath(cwd, String(args.path));
        const real = await guard.check(target, "write");
        await mkdir(path.dirname(real), { recursive: true });
        const content = String(args.content);
        await writeFile(real, content, "utf8");
        return { content: [{ type: "text", text: `Successfully wrote ${Buffer.byteLength(content, "utf8")} bytes to ${args.path}.` }] };
      } catch (error) {
        return errorResult(error);
      }
    },
  };

  const editSchema: Record<string, unknown> = {
    type: "object",
    properties: {
      path: { type: "string", description: "Path to the file to edit (relative or absolute)" },
      edits: {
        type: "array",
        description: "One or more targeted replacements matched against the original file. Must be unique and non-overlapping.",
        items: {
          type: "object",
          properties: {
            oldText: { type: "string", description: "Exact text to replace (must be unique in the file)." },
            newText: { type: "string", description: "Replacement text." },
          },
          required: ["oldText", "newText"],
        },
      },
    },
    required: ["path", "edits"],
  };
  const edit: BridgeTool = {
    name: "edit",
    title: "Edit file",
    category: "write",
    description: `Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. ${pathNote}`,
    inputSchema: editSchema,
    annotations: { title: "Edit file", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    summarize: (a) => `${a.path ?? ""} (${Array.isArray(a.edits) ? a.edits.length : 0} edits)`,
    async call(args) {
      try {
        if (typeof args.path !== "string" || !args.path) return errorResult('Missing required argument "path".');
        const edits = normalizeEdits(args);
        const target = resolvePath(cwd, args.path);
        const real = await guard.check(target, "write");
        await access(real, constants.R_OK | constants.W_OK);
        const raw = (await readFile(real)).toString("utf8");
        const { result, summaryDiff } = applyEdits(raw, edits, args.path);
        await writeFile(real, result, "utf8");
        return { content: [{ type: "text", text: `Successfully replaced ${edits.length} block(s) in ${args.path}.\n${summaryDiff}` }] };
      } catch (error) {
        return errorResult(error);
      }
    },
  };

  return [config.imageProbe ? withImageProbe(read, files, config.publicHostname ? `https://${config.publicHostname}` : undefined) : read, write, edit];
}

export function createTools(config: Config, guard: PathGuard, files: FileShare, cwd: () => string, setup?: ShellOptions["setup"]): ToolSet {
  const shell = new ShellRunner({ kind: config.shell, shellPath: config.shellPath, defaultCwd: cwd, waitSeconds: config.shellWaitSeconds, maxWaitSeconds: config.shellMaxWaitSeconds, guard, setup });
  const shellTool: BridgeTool = {
    name: shell.name,
    title: shell.name === "powershell" ? "Run PowerShell" : "Run bash",
    category: "shell",
    description: shell.description,
    inputSchema: shell.inputSchema,
    annotations: { title: shell.name, readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    summarize: (a) => (a.task_id ? `task ${a.task_id}${a.kill ? " kill" : ""}` : String(a.command ?? "").slice(0, 200)),
    async call(args, signal) {
      try {
        return await shell.run(args, signal);
      } catch (error) {
        return errorResult(error);
      }
    },
  };
  let builtFor = "";
  let fileTools: BridgeTool[] = [];
  return {
    shell,
    tools() {
      const current = cwd();
      if (current !== builtFor) {
        fileTools = buildFileTools(current, config, guard, files);
        builtFor = current;
      }
      return [...fileTools, shellTool];
    },
  };
}

/**
 * 图片探针：同一张图用几种 MCP 编码一起返回，并编号，让远程模型报告它实际看到了哪几种。
 * 用来确定某个客户端（例如 Gemini 网页端）能接收哪种图片格式。仅测试用。
 */
function withImageProbe(tool: BridgeTool, files: FileShare, publicBase: string | undefined): BridgeTool {
  return {
    ...tool,
    async call(args, signal) {
      const result = await tool.call(args, signal);
      const image = result.content.find((c) => c.type === "image");
      if (!image || image.type !== "image") return result;
      const id = files.put(Buffer.from(image.data, "base64"), image.mimeType);
      const url = publicBase ? `${publicBase}/f/${id}` : undefined;
      const content: Content[] = [
        { type: "text", text: "IMAGE PROBE: the same picture follows in several encodings, labelled [A]..[D]. Report which labels you could actually see as an image, then describe the picture." },
        { type: "text", text: "[A] MCP image content block:" },
        image,
        { type: "text", text: "[B] MCP embedded resource (blob):" },
        { type: "resource", resource: { uri: `file:///probe/${id}`, mimeType: image.mimeType, blob: image.data } },
      ];
      if (url) {
        content.push(
          { type: "text", text: "[C] MCP resource_link:" },
          { type: "resource_link", uri: url, name: id, mimeType: image.mimeType, description: "Same picture, downloadable for 15 minutes" },
          { type: "text", text: `[D] Plain HTTPS URL (valid 15 minutes): ${url}\n![probe](${url})` },
        );
      }
      content.push(...result.content.filter((c) => c.type === "text"));
      return { ...result, content };
    },
  };
}
