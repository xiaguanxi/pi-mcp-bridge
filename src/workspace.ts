import { statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { type FolderConfig, saveConfigPatch } from "./config.ts";
import type { Hub } from "./hub.ts";
import { PathGuard } from "./paths.ts";

export interface Folder extends FolderConfig {
  /** 当前默认工作目录（第一个启用的读写目录）。 */
  isDefault: boolean;
  exists: boolean;
}

const caseInsensitive = process.platform === "win32";
const same = (a: string, b: string) => (caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b);

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 模型可见的目录集合。面板里增删、开关、调整顺序后立即生效并写回配置：
 * - 关闭的目录不出现在服务器说明里，读写和命令工作目录都会被拒绝；
 * - access=ro 的目录只能读；
 * - 第一个启用的读写目录是默认工作目录（相对路径和命令的默认 cwd）。
 */
export class Workspace {
  private folders: FolderConfig[];
  readonly guard: PathGuard;
  private extraReadOnly: string[];
  private readonly configPath: string | undefined;
  private readonly hub: Hub;
  private readonly listeners: (() => void)[] = [];

  constructor(options: { folders: FolderConfig[]; extraReadOnly: string[]; configPath?: string; hub: Hub }) {
    this.folders = options.folders.map((f) => ({ ...f, path: path.resolve(f.path) }));
    this.extraReadOnly = options.extraReadOnly;
    this.configPath = options.configPath;
    this.hub = options.hub;
    this.guard = new PathGuard([], []);
    this.apply();
  }

  onChange(fn: () => void): void {
    this.listeners.push(fn);
  }

  /** 额外的只读目录（启用的 Skill 目录），变化时更新白名单。 */
  setExtraReadOnly(dirs: string[]): void {
    this.extraReadOnly = [...dirs];
    this.apply();
  }

  list(): Folder[] {
    const def = this.defaultDir();
    return this.folders.map((f) => ({ ...f, isDefault: def !== undefined && same(f.path, def), exists: isDir(f.path) }));
  }

  enabled(): FolderConfig[] {
    return this.folders.filter((f) => f.enabled);
  }

  writable(): string[] {
    return this.enabled().filter((f) => f.access === "rw").map((f) => f.path);
  }

  readOnly(): string[] {
    return this.enabled().filter((f) => f.access === "ro").map((f) => f.path);
  }

  /** 默认工作目录：第一个启用的读写目录；没有时为 undefined。 */
  defaultDir(): string | undefined {
    return this.writable()[0];
  }

  /** 给 pi 工具用的 cwd：没有可写目录时退回到用户目录（守卫仍会拒绝越界访问）。 */
  cwd(): string {
    return this.defaultDir() ?? this.readOnly()[0] ?? os.homedir();
  }

  add(dir: string, access: "rw" | "ro" = "rw"): void {
    const p = path.resolve(dir);
    if (!isDir(p)) throw new Error(`不是一个存在的目录：${dir}`);
    if (path.parse(p).root === p) throw new Error("不能直接添加整个磁盘根目录，请选择具体的文件夹。");
    const existing = this.folders.find((f) => same(f.path, p));
    if (existing) {
      existing.enabled = true;
      existing.access = access;
    } else {
      this.folders.push({ path: p, enabled: true, access });
    }
    this.commit();
  }

  update(dir: string, patch: { enabled?: boolean; access?: "rw" | "ro" }): void {
    const folder = this.find(dir);
    if (patch.enabled !== undefined) folder.enabled = patch.enabled;
    if (patch.access !== undefined) folder.access = patch.access;
    this.commit();
  }

  remove(dir: string): void {
    const folder = this.find(dir);
    this.folders = this.folders.filter((f) => f !== folder);
    this.commit();
  }

  /** 设为默认：移到列表最前，并确保启用且可写。 */
  makeDefault(dir: string): void {
    const folder = this.find(dir);
    folder.enabled = true;
    folder.access = "rw";
    this.folders = [folder, ...this.folders.filter((f) => f !== folder)];
    this.commit();
  }

  private find(dir: string): FolderConfig {
    const p = path.resolve(dir);
    const folder = this.folders.find((f) => same(f.path, p));
    if (!folder) throw new Error(`目录不在列表中：${dir}`);
    return folder;
  }

  private apply(): void {
    this.guard.update(this.writable(), [...this.readOnly(), ...this.extraReadOnly]);
  }

  private commit(): void {
    this.apply();
    if (this.configPath) saveConfigPatch(this.configPath, { folders: this.folders.map(({ path: p, enabled, access }) => ({ path: p, enabled, access })) });
    for (const fn of this.listeners) fn();
    this.hub.changed("folders");
  }
}
