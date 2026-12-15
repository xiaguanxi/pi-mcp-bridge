import { readFileSync } from "node:fs";

export interface McpIcon {
  src: string;
  mimeType: string;
  sizes: string[];
}

export const ICON_PNG = readFileSync(new URL("./assets/icon.png", import.meta.url));
export const ICON_SVG = readFileSync(new URL("./assets/icon.svg", import.meta.url));
export const FAVICON_ICO = readFileSync(new URL("./assets/favicon.ico", import.meta.url));
export const ICON_PNG_DATA_URI = `data:image/png;base64,${ICON_PNG.toString("base64")}`;

/**
 * MCP 2025-11-25 (SEP-973) serverInfo.icons。
 * 公网 HTTPS 下同时提供 HTTPS URL（供前端直接加载/缓存）与 data URI 兜底；本地 HTTP 下提供 data URI。
 */
export function serverIcons(publicBase?: string): McpIcon[] {
  const icons: McpIcon[] = [];
  if (publicBase && publicBase.startsWith("https://")) {
    const base = publicBase.replace(/\/+$/, "");
    icons.push(
      { src: `${base}/icon.png`, mimeType: "image/png", sizes: ["128x128"] },
      { src: `${base}/icon.svg`, mimeType: "image/svg+xml", sizes: ["any"] },
    );
  }
  icons.push({ src: ICON_PNG_DATA_URI, mimeType: "image/png", sizes: ["128x128"] });
  return icons;
}
