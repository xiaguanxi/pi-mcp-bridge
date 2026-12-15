import { constants } from "node:fs";
import { access, mkdir, open, readFile, writeFile } from "node:fs/promises";
import {
  createEditTool,
  createReadTool,
  createWriteTool,
  type EditOperations,
  type ReadOperations,
  type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import type { Config } from "./config.ts";
import type { FileShare } from "./files.ts";
import type { PathGuard } from "./paths.ts";
import { ShellRunner, type ShellOptions } from "./shell.ts";
import type { BridgeTool, Content, ToolResult } from "./types.ts";

interface PiTool {
  name: string;
  description: string;
  parameters: unknown;
  execute(toolCallId: string, params: any, signal?: AbortSignal): Promise<{ content: unknown[] }>;
}

/** 按文件头识别 pi read 支持的图片格式。 */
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

function guardedReadOps(guard: PathGuard): ReadOperations {
  return {
    access: async (p) => {
      await guard.check(p, "read");
      await access(p, constants.R_OK);
    },
    readFile: async (p) => {
      await guard.check(p, "read");
      return readFile(p);
    },
    createReadStream: async function* (p) {
      await guard.check(p, "read");
      const handle = await open(p, "r");
      try {
        const stats = await handle.stat();
        const end = stats.isFile() && stats.size > 0 ? stats.size - 1 : undefined;
        yield* handle.createReadStream({ end, autoClose: false });
      } finally {
        await handle.close();
      }
    },
    detectImageMimeType,
  };
}

function guardedWriteOps(guard: PathGuard): WriteOperations {
  return {
    writeFile: async (p, content) => {
      await guard.check(p, "write");
      await writeFile(p, content, "utf8");
    },
    mkdir: async (dir) => {
      await guard.check(dir, "write");
      await mkdir(dir, { recursive: true });
    },
  };
}

function guardedEditOps(guard: PathGuard): EditOperations {
  return {
    access: async (p) => {
      await guard.check(p, "write");
      await access(p, constants.R_OK | constants.W_OK);
    },
    readFile: async (p) => {
      await guard.check(p, "write");
      return readFile(p);
    },
    writeFile: async (p, content) => {
      await guard.check(p, "write");
      await writeFile(p, content, "utf8");
    },
  };
}

/** TypeBox schema 带 Symbol 键，序列化一次得到纯 JSON Schema。 */
function plainSchema(schema: unknown): Record<string, unknown> {
  return JSON.parse(JSON.stringify(schema)) as Record<string, unknown>;
}

/** 只检查必填项和基础类型，足够把模型的明显错误挡在 pi 工具之外。 */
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

function toContent(blocks: unknown[]): Content[] {
  const out: Content[] = [];
  for (const block of blocks) {
    const b = block as { type?: string; text?: string; data?: string; mimeType?: string };
    if (b.type === "text" && typeof b.text === "string") out.push({ type: "text", text: b.text });
    else if (b.type === "image" && typeof b.data === "string" && typeof b.mimeType === "string") out.push({ type: "image", data: b.data, mimeType: b.mimeType });
  }
  return out;
}

function errorResult(error: unknown): ToolResult {
  return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true };
}

function fromPi(tool: PiTool, opts: { title: string; category: BridgeTool["category"]; extra?: string; annotations: BridgeTool["annotations"]; summarize: BridgeTool["summarize"] }): BridgeTool {
  const inputSchema = plainSchema(tool.parameters);
  return {
    name: tool.name,
    title: opts.title,
    category: opts.category,
    description: opts.extra ? `${tool.description} ${opts.extra}` : tool.description,
    inputSchema,
    annotations: { title: opts.title, ...opts.annotations },
    summarize: opts.summarize,
    async call(args, signal) {
      const invalid = validateArgs(inputSchema, args);
      if (invalid) return errorResult(invalid);
      try {
        const result = await tool.execute(`call-${Date.now()}`, args, signal);
        return { content: toContent(result.content) };
      } catch (error) {
        return errorResult(error);
      }
    },
  };
}

export interface ToolSet {
  /** 当前工具列表。默认目录变化后 pi 的文件工具会按新 cwd 重建。 */
  tools(): BridgeTool[];
  shell: ShellRunner;
}

function buildFileTools(cwd: string, config: Config, guard: PathGuard, files: FileShare): BridgeTool[] {
  const pathNote = `Relative paths resolve against ${cwd}.`;
  const read = fromPi(createReadTool(cwd, { operations: guardedReadOps(guard), autoResizeImages: true, resizeOptions: config.image }) as PiTool, {
    title: "Read file",
    category: "read",
    extra: `${pathNote} Large images are downscaled to at most ${config.image.maxWidth}x${config.image.maxHeight} before sending.`,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    summarize: (a) => `${a.path ?? ""}${a.offset ? ` @${a.offset}` : ""}${a.limit ? ` +${a.limit}` : ""}`,
  });
  const write = fromPi(createWriteTool(cwd, { operations: guardedWriteOps(guard) }) as PiTool, {
    title: "Write file",
    category: "write",
    extra: pathNote,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    summarize: (a) => `${a.path ?? ""} (${typeof a.content === "string" ? a.content.length : 0} chars)`,
  });
  const edit = fromPi(createEditTool(cwd, { operations: guardedEditOps(guard) }) as PiTool, {
    title: "Edit file",
    category: "write",
    extra: pathNote,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    summarize: (a) => `${a.path ?? ""} (${Array.isArray(a.edits) ? a.edits.length : 0} edits)`,
  });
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
