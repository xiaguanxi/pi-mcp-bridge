export const DEFAULT_MAX_LINES = 2000;
export const DEFAULT_MAX_BYTES = 50 * 1024;

export interface TruncationResult {
  content: string;
  truncated: boolean;
  truncatedBy: "lines" | "bytes" | null;
  totalLines: number;
  totalBytes: number;
  outputLines: number;
  outputBytes: number;
  firstLineExceedsLimit: boolean;
}

function splitLines(content: string): string[] {
  if (content.length === 0) return [];
  const lines = content.split("\n");
  if (content.endsWith("\n")) lines.pop();
  return lines;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

export function truncateHead(content: string, options: { maxLines?: number; maxBytes?: number } = {}): TruncationResult {
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const totalBytes = Buffer.byteLength(content, "utf8");
  const lines = splitLines(content);
  const totalLines = lines.length;
  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return { content, truncated: false, truncatedBy: null, totalLines, totalBytes, outputLines: totalLines, outputBytes: totalBytes, firstLineExceedsLimit: false };
  }
  if (Buffer.byteLength(lines[0] ?? "", "utf8") > maxBytes) {
    return { content: "", truncated: true, truncatedBy: "bytes", totalLines, totalBytes, outputLines: 0, outputBytes: 0, firstLineExceedsLimit: true };
  }
  const out: string[] = [];
  let bytes = 0;
  let truncatedBy: "lines" | "bytes" = "lines";
  for (let i = 0; i < lines.length && i < maxLines; i++) {
    const line = lines[i]!;
    const size = Buffer.byteLength(line, "utf8") + (i > 0 ? 1 : 0);
    if (bytes + size > maxBytes) {
      truncatedBy = "bytes";
      break;
    }
    out.push(line);
    bytes += size;
  }
  const text = out.join("\n");
  return { content: text, truncated: true, truncatedBy, totalLines, totalBytes, outputLines: out.length, outputBytes: Buffer.byteLength(text, "utf8"), firstLineExceedsLimit: false };
}

export function truncateTail(content: string, options: { maxLines?: number; maxBytes?: number } = {}): TruncationResult {
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const totalBytes = Buffer.byteLength(content, "utf8");
  const lines = splitLines(content);
  const totalLines = lines.length;
  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return { content, truncated: false, truncatedBy: null, totalLines, totalBytes, outputLines: totalLines, outputBytes: totalBytes, firstLineExceedsLimit: false };
  }
  const out: string[] = [];
  let bytes = 0;
  let truncatedBy: "lines" | "bytes" = "lines";
  for (let i = lines.length - 1; i >= 0 && out.length < maxLines; i--) {
    const line = lines[i]!;
    const size = Buffer.byteLength(line, "utf8") + (out.length > 0 ? 1 : 0);
    if (bytes + size > maxBytes) {
      truncatedBy = "bytes";
      if (out.length === 0) {
        const buf = Buffer.from(line, "utf8");
        out.push(buf.subarray(Math.max(0, buf.length - maxBytes)).toString("utf8"));
      }
      break;
    }
    out.unshift(line);
    bytes += size;
  }
  const text = out.join("\n");
  return { content: text, truncated: true, truncatedBy, totalLines, totalBytes, outputLines: out.length, outputBytes: Buffer.byteLength(text, "utf8"), firstLineExceedsLimit: false };
}
