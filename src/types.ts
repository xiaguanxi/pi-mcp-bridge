export type Content =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; mimeType: string; blob: string } }
  | { type: "resource_link"; uri: string; name: string; mimeType: string; description?: string };

export interface ToolResult {
  content: Content[];
  isError?: boolean;
}

export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** 审批策略按类别判断：read 只读，write 改文件，shell 执行命令。 */
export type ToolCategory = "read" | "write" | "shell";

export interface BridgeTool {
  name: string;
  title: string;
  category: ToolCategory;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: ToolAnnotations;
  call(args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult>;
  /** 写进日志的一行参数摘要。 */
  summarize(args: Record<string, unknown>): string;
}
