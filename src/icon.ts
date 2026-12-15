import { readFileSync } from "node:fs";

export interface McpIcon {
  src: string;
  mimeType: string;
  sizes: string[];
}

export const ICON_PNG = readFileSync(new URL("./assets/icon.png", import.meta.url));
export const ICON_SVG = readFileSync(new URL("./assets/icon.svg", import.meta.url));
export const FAVICON_ICO = readFileSync(new URL("./assets/favicon.ico", import.meta.url));
export const ICON_SVG_DATA_URI = `data:image/svg+xml;base64,${ICON_SVG.toString("base64")}`;

/**
 * MCP 2025-11-25 (SEP-973) serverInfo.icons。
 * 公网 HTTPS 下返回轻量 HTTPS 链接（避免 initialize 载荷膨胀）；本地 HTTP 下返回精简 SVG data URI。
 */
export function serverIcons(publicBase?: string): McpIcon[] {
  if (publicBase && publicBase.startsWith("https://")) {
    const base = publicBase.replace(/\/+$/, "");
    return [
      { src: `${base}/icon.png`, mimeType: "image/png", sizes: ["128x128"] },
      { src: `${base}/icon.svg`, mimeType: "image/svg+xml", sizes: ["any"] },
    ];
  }
  return [{ src: ICON_SVG_DATA_URI, mimeType: "image/svg+xml", sizes: ["any"] }];
}
