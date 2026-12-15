import type { Content, ToolResult } from "./types.ts";

export type ImageEncoding = "auto" | "image" | "resource";

/**
 * 按客户端调整工具结果的编码。
 *
 * Gemini 网页端（User-Agent 以 "Google" 开头）实测：
 * - 标准 `image` 内容块会被丢掉，模型看不到图；
 * - 嵌入资源 `resource`（blob）会作为图片附件交给模型；
 * - 多个 text 块只保留一个，所以合并成一个。
 * 其他客户端保持 MCP 标准编码。
 */
export function adaptResult(result: ToolResult, userAgent: string, encoding: ImageEncoding): ToolResult {
  const gemini = /^Google/i.test(userAgent);
  const asResource = encoding === "resource" || (encoding === "auto" && gemini);
  if (!asResource && !gemini) return result;

  const texts: string[] = [];
  const others: Content[] = [];
  let n = 0;
  for (const block of result.content) {
    if (block.type === "text") {
      texts.push(block.text);
    } else if (block.type === "image" && asResource) {
      n++;
      const ext = block.mimeType.split("/")[1]?.replace("jpeg", "jpg") ?? "img";
      others.push({ type: "resource", resource: { uri: `pi-mcp-bridge://image/${n}.${ext}`, mimeType: block.mimeType, blob: block.data } });
    } else {
      others.push(block);
    }
  }
  if (!gemini) return { ...result, content: [...texts.map((text): Content => ({ type: "text", text })), ...others] };
  const content: Content[] = [...others];
  if (texts.length) content.push({ type: "text", text: texts.join("\n\n") });
  return { ...result, content };
}
