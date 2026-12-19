import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Hub } from "./hub.ts";

export const TEMP_LINK_DEFAULT_MINUTES = 24 * 60;
export const TEMP_LINK_MIN_MINUTES = 5;
export const TEMP_LINK_MAX_MINUTES = 30 * 24 * 60;
/** 过期或吊销后在列表里保留多久，方便查看记录；之后自动清理。 */
const KEEP_INACTIVE_MS = 7 * 24 * 3600 * 1000;

export interface TempLink {
  /** 链接里的 UUID，同时也是访问凭证。 */
  id: string;
  label: string;
  created_at: number;
  expires_at: number;
  revoked_at?: number;
  last_used_at?: number;
  uses: number;
}

export type TempLinkCheck = { ok: true; link: TempLink } | { ok: false; reason: "unknown" | "expired" | "revoked" };

/**
 * 临时访问链接：/mcp/t/<uuid>。不走 OAuth，拿到链接的人在有效期内都能调用 MCP（仍受审批策略、暂停开关约束）。
 * 面板需要随时复制链接，所以 UUID 明文保存在数据目录里（和 config.json 里的口令同等对待）。
 */
export class TempLinks {
  private readonly file: string;
  private readonly hub: Hub;
  private links: TempLink[];

  constructor(dataDir: string, hub: Hub) {
    this.file = path.join(dataDir, "temp-links.json");
    this.hub = hub;
    this.links = existsSync(this.file) ? ((JSON.parse(readFileSync(this.file, "utf8")) as { links?: TempLink[] }).links ?? []) : [];
    if (this.prune()) this.save();
  }

  private save(): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ links: this.links }, null, 1), "utf8");
    renameSync(tmp, this.file);
  }

  private prune(): boolean {
    const now = Date.now();
    const before = this.links.length;
    this.links = this.links.filter((l) => Math.max(l.expires_at, l.revoked_at ?? 0) + KEEP_INACTIVE_MS > now);
    return this.links.length !== before;
  }

  private changed(): void {
    this.save();
    this.hub.changed("tempLinks");
  }

  static clampMinutes(minutes: unknown): number {
    const n = typeof minutes === "number" ? minutes : typeof minutes === "string" ? Number(minutes) : NaN;
    if (!Number.isFinite(n)) return TEMP_LINK_DEFAULT_MINUTES;
    return Math.round(Math.min(TEMP_LINK_MAX_MINUTES, Math.max(TEMP_LINK_MIN_MINUTES, n)));
  }

  list(): TempLink[] {
    if (this.prune()) this.save();
    return [...this.links].sort((a, b) => b.created_at - a.created_at);
  }

  get(id: string): TempLink | undefined {
    return this.links.find((l) => l.id === id);
  }

  create(input: { label?: string; minutes?: unknown } = {}): TempLink {
    const now = Date.now();
    const label = typeof input.label === "string" && input.label.trim() ? input.label.trim().slice(0, 60) : "";
    const link: TempLink = { id: randomUUID(), label, created_at: now, expires_at: now + TempLinks.clampMinutes(input.minutes ?? TEMP_LINK_DEFAULT_MINUTES) * 60_000, uses: 0 };
    this.prune();
    this.links.push(link);
    this.changed();
    return link;
  }

  /** 把有效期重新设为从现在起 minutes 分钟（可延长也可缩短）。已吊销的链接不能恢复。 */
  setExpiry(id: string, minutes: unknown): TempLink | undefined {
    const link = this.get(id);
    if (!link || link.revoked_at) return undefined;
    link.expires_at = Date.now() + TempLinks.clampMinutes(minutes) * 60_000;
    this.changed();
    return link;
  }

  revoke(id: string): boolean {
    const link = this.get(id);
    if (!link) return false;
    if (!link.revoked_at) {
      link.revoked_at = Date.now();
      this.changed();
    }
    return true;
  }

  remove(id: string): boolean {
    const before = this.links.length;
    this.links = this.links.filter((l) => l.id !== id);
    if (this.links.length === before) return false;
    this.changed();
    return true;
  }

  /** 校验一次请求用的链接 UUID，并记录使用情况。 */
  check(id: string): TempLinkCheck {
    const link = this.get(id);
    if (!link) return { ok: false, reason: "unknown" };
    if (link.revoked_at) return { ok: false, reason: "revoked" };
    const now = Date.now();
    if (link.expires_at <= now) return { ok: false, reason: "expired" };
    link.uses++;
    // 使用次数只在内存里实时累加，最多每分钟落盘一次。
    if (!link.last_used_at || now - link.last_used_at > 60_000) {
      link.last_used_at = now;
      this.changed();
    } else {
      link.last_used_at = now;
    }
    return { ok: true, link };
  }
}

/** 临时链接在活动记录和审批里显示的客户端身份。 */
export function tempClient(link: TempLink): { clientId: string; clientName: string } {
  return { clientId: `temp:${link.id}`, clientName: link.label ? `临时链接 · ${link.label}` : `临时链接 · ${link.id.slice(0, 8)}` };
}
