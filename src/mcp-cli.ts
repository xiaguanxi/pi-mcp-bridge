#!/usr/bin/env node
// pi-mcp-bridge 的 mcp 命令：远程模型在 shell 里用它调用本机 MCP 服务器。
// 通过本机面板端口的 /local/mcp/* 接口与后台通信，凭据来自环境变量（由 pi-mcp-bridge 启动的 shell 注入）。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const base = process.env.PI_MCP_BRIDGE_LOCAL_URL;
const key = process.env.PI_MCP_BRIDGE_LOCAL_KEY;

function argv(): string[] {
  // PowerShell 里的 mcp 函数把参数以 JSON 数组放进环境变量，避免原生命令行引号转义问题。
  const raw = process.env.PI_MCP_BRIDGE_ARGV;
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) return parsed.map((a) => (typeof a === "string" ? a : JSON.stringify(a)));
      if (typeof parsed === "string") return [parsed];
    } catch {
      // 退回到普通参数
    }
  }
  return process.argv.slice(2);
}

const USAGE = `用法：
  mcp list                                   列出可用的 MCP 服务器
  mcp tools <server>                         列出工具（名称和一行说明）
  mcp schema <server> <tool>                 查看工具的完整参数
  mcp call <server> <tool> [key=value ...]   调用工具；值能解析成 JSON 时按 JSON（数字、true、对象）处理
  mcp call <server> <tool> --args args.json  参数从 JSON 文件读取（复杂参数推荐）
  mcp call <server> <tool> '{"k":"v"}'       参数直接写 JSON
  mcp read <server> <uri>                    读取资源`;

async function api(route: string, body?: unknown): Promise<any> {
  if (!base || !key) throw new Error("mcp 命令只能在 pi-mcp-bridge 启动的 shell 里使用（缺少 PI_MCP_BRIDGE_LOCAL_URL）。");
  const res = await fetch(`${base}${route}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "x-pb-local": key, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`pi-mcp-bridge 返回了无效响应（HTTP ${res.status}）：${text.slice(0, 200)}`);
  }
  if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
  return json;
}

function parseValue(v: string): unknown {
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

function parseArgs(rest: string[]): Record<string, unknown> {
  if (rest.length === 0) return {};
  // --args file.json / -f file.json（PowerShell 里 @ 开头是展开运算符，所以另外提供这种写法）
  if (rest.length === 2 && (rest[0] === "--args" || rest[0] === "-f" || rest[0] === "--file")) {
    return JSON.parse(readFileSync(rest[1]!, "utf8").replace(/^\uFEFF/, ""));
  }
  if (rest.length === 1) {
    const a = rest[0]!.trim();
    if (a === "-") return JSON.parse(readFileSync(0, "utf8"));
    if (a.startsWith("@")) return JSON.parse(readFileSync(a.slice(1), "utf8").replace(/^\uFEFF/, ""));
    if (a.startsWith("{")) return JSON.parse(a);
  }
  const out: Record<string, unknown> = {};
  for (const pair of rest) {
    const i = pair.indexOf("=");
    if (i <= 0) throw new Error(`参数应为 key=value、@file.json 或 JSON 对象，收到：${pair}`);
    out[pair.slice(0, i)] = parseValue(pair.slice(i + 1));
  }
  return out;
}

/** 把工具结果整理成 JSON：文本直接给出，图片和二进制资源写入临时文件并给出路径。 */
function render(result: any): { output: unknown; isError: boolean } {
  const dir = path.join(os.tmpdir(), "pi-mcp-bridge-mcp");
  const content: unknown[] = [];
  let n = 0;
  for (const block of result?.content ?? []) {
    if (block.type === "text") content.push(block.text);
    else if ((block.type === "image" || block.type === "audio") && typeof block.data === "string") {
      mkdirSync(dir, { recursive: true });
      const ext = String(block.mimeType ?? "").split("/")[1]?.replace("jpeg", "jpg").replace(/[^a-z0-9]/gi, "") || "bin";
      const file = path.join(dir, `${Date.now()}-${++n}.${ext}`);
      writeFileSync(file, Buffer.from(block.data, "base64"));
      content.push({ [block.type]: file, mimeType: block.mimeType });
    } else if (block.type === "resource" && block.resource) {
      if (typeof block.resource.text === "string") content.push({ resource: block.resource.uri, text: block.resource.text });
      else if (typeof block.resource.blob === "string") {
        mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `${Date.now()}-${++n}.bin`);
        writeFileSync(file, Buffer.from(block.resource.blob, "base64"));
        content.push({ resource: block.resource.uri, file, mimeType: block.resource.mimeType });
      }
    } else content.push(block);
  }
  // 单段文本且本身是 JSON 时直接展开，便于脚本处理。
  let output: unknown = content.length === 1 ? content[0] : content;
  if (typeof output === "string") {
    try {
      output = JSON.parse(output);
    } catch {
      // 保持文本
    }
  }
  if (result?.structuredContent && (content.length === 0 || typeof output === "string")) output = { content: output, structured: result.structuredContent };
  return { output, isError: result?.isError === true };
}

function print(value: unknown): void {
  process.stdout.write(typeof value === "string" ? `${value}\n` : `${JSON.stringify(value, null, 2)}\n`);
}

async function main(): Promise<number> {
  const [cmd, ...rest] = argv();
  if (!cmd || cmd === "help" || cmd === "-h" || cmd === "--help") {
    print(USAGE);
    return cmd ? 0 : 1;
  }
  if (cmd === "list") {
    const { servers } = await api("/local/mcp/servers");
    print(servers);
    return 0;
  }
  const server = rest[0];
  if (!server) throw new Error(`缺少服务器名称。\n${USAGE}`);
  if (cmd === "tools") {
    const { tools } = await api("/local/mcp/tools", { server });
    print(tools.map((t: any) => ({ name: t.name, description: String(t.description ?? "").split("\n")[0] })));
    return 0;
  }
  if (cmd === "schema") {
    const tool = rest[1];
    if (!tool) throw new Error("缺少工具名称：mcp schema <server> <tool>");
    const { tools } = await api("/local/mcp/tools", { server });
    const found = tools.find((t: any) => t.name === tool);
    if (!found) throw new Error(`${server} 没有工具 ${tool}。可用：${tools.map((t: any) => t.name).join(", ")}`);
    print(found);
    return 0;
  }
  if (cmd === "call") {
    const tool = rest[1];
    if (!tool) throw new Error("缺少工具名称：mcp call <server> <tool> ...");
    const { result } = await api("/local/mcp/call", { server, tool, arguments: parseArgs(rest.slice(2)) });
    const { output, isError } = render(result);
    print(output);
    return isError ? 1 : 0;
  }
  if (cmd === "read") {
    const uri = rest[1];
    if (!uri) throw new Error("缺少资源 URI：mcp read <server> <uri>");
    const { result } = await api("/local/mcp/read", { server, uri });
    const parts = (result?.contents ?? []).map((c: any) => (typeof c.text === "string" ? c.text : { uri: c.uri, mimeType: c.mimeType, note: "binary content omitted" }));
    print(parts.length === 1 ? parts[0] : parts);
    return 0;
  }
  throw new Error(`未知命令：${cmd}\n${USAGE}`);
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`mcp: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  },
);
