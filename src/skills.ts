import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { expandHome, saveConfigPatch, type SkillsConfig, type SourceConfig } from "./config.ts";
import type { Hub } from "./hub.ts";

export interface Skill {
  name: string;
  description: string;
  dir: string;
  file: string;
}

export interface SkillView extends Skill {
  /** 用户开关（disabled 列表）。 */
  enabled: boolean;
  /** 实际对模型可见：来源启用、本身启用、且没有被前面的同名 Skill 覆盖。 */
  active: boolean;
  /** 被哪个来源里的同名 Skill 覆盖。 */
  shadowedBy?: string;
}

export interface SkillSourceView {
  path: string;
  kind: "user" | "workspace";
  enabled: boolean;
  /** 展开 * 后实际存在的目录。 */
  dirs: string[];
  skills: SkillView[];
}

const MAX_SKILL_SECTION = 6 * 1024;
const RESCAN_MS = 5_000;
const caseInsensitive = process.platform === "win32";
const same = (a: string, b: string) => (caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b);

/** 只支持路径中间单个 `*` 段，例如 ~/.gemini/config/plugins/*\/skills。 */
export function expandPattern(pattern: string): string[] {
  const parts = path.normalize(expandHome(pattern)).split(path.sep);
  const star = parts.indexOf("*");
  if (star < 0) return [parts.join(path.sep)];
  const base = parts.slice(0, star).join(path.sep) || path.sep;
  const rest = parts.slice(star + 1);
  let names: string[] = [];
  try {
    names = readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch {
    return [];
  }
  return names.flatMap((name) => expandPattern(path.join(base, name, ...rest)));
}

function frontmatter(raw: string): Record<string, string> {
  const lines = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
  const out: Record<string, string> = {};
  if (lines[0]?.trim() !== "---") return out;
  let foldKey: string | undefined;
  let fold: string[] = [];
  const flush = () => {
    if (foldKey) out[foldKey] = fold.join(" ").trim();
    foldKey = undefined;
    fold = [];
  };
  for (const line of lines.slice(1)) {
    if (line.trim() === "---") break;
    if (foldKey && /^\s+/.test(line)) {
      if (line.trim()) fold.push(line.trim());
      continue;
    }
    flush();
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    const value = m[2]!.trim();
    if (/^[>|][-+]?$/.test(value)) foldKey = m[1];
    else out[m[1]!] = value.replace(/^(["'])(.*)\1$/, "$2");
  }
  flush();
  return out;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** 读取一个 Skill 根目录下的所有 Skill（每个子目录里有 SKILL.md）。 */
function readSkillDir(root: string): Skill[] {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: Skill[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const dir = path.join(root, entry.name);
    const file = path.join(dir, "SKILL.md");
    let raw: string;
    try {
      if (!statSync(file).isFile()) continue;
      raw = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const fm = frontmatter(raw);
    const name = (fm.name || entry.name).trim();
    if (name) out.push({ name, description: (fm.description ?? "").trim(), dir, file });
  }
  return out;
}

/**
 * Skill 来源和开关。来源可以整体开关，单个 Skill 也可以开关；同名 Skill 以排在前面的为准。
 * 可见的 Skill 写进服务器说明，并且只有它们的目录被加入只读白名单。
 */
export class SkillRegistry {
  private config: SkillsConfig;
  private readonly configPath?: string;
  private readonly hub: Hub;
  private readonly workspaceFolders: () => string[];
  private cache?: { at: number; sources: SkillSourceView[] };
  private lastDirsKey = "";
  private readonly listeners: ((dirs: string[]) => void)[] = [];

  constructor(options: { config: SkillsConfig; configPath?: string; hub: Hub; workspaceFolders: () => string[] }) {
    this.config = { ...options.config, sources: [...options.config.sources], disabled: [...options.config.disabled] };
    this.configPath = options.configPath;
    this.hub = options.hub;
    this.workspaceFolders = options.workspaceFolders;
  }

  /** 可见 Skill 的目录集合变化时回调（用于更新只读白名单）。 */
  onDirsChange(fn: (dirs: string[]) => void): void {
    this.listeners.push(fn);
  }

  get workspaceEnabled(): boolean {
    return this.config.workspace;
  }

  sources(force = false): SkillSourceView[] {
    if (!force && this.cache && Date.now() - this.cache.at < RESCAN_MS) return this.cache.sources;
    const disabled = new Set(this.config.disabled.map((n) => n.toLowerCase()));
    const seen = new Map<string, string>();
    const views: SkillSourceView[] = [];
    const add = (src: SourceConfig, kind: "user" | "workspace") => {
      const dirs = expandPattern(src.path).filter(isDir);
      const skills: SkillView[] = dirs.flatMap(readSkillDir).map((s) => {
        const enabled = !disabled.has(s.name.toLowerCase());
        const key = s.name.toLowerCase();
        const owner = seen.get(key);
        const active = src.enabled && enabled && owner === undefined;
        if (active) seen.set(key, src.path);
        return { ...s, enabled, active, shadowedBy: owner !== undefined && src.enabled && enabled ? owner : undefined };
      });
      views.push({ path: src.path, kind, enabled: src.enabled, dirs, skills });
    };
    for (const folder of this.workspaceFolders()) {
      add({ path: path.join(folder, ".agents", "skills"), enabled: this.config.workspace }, "workspace");
    }
    for (const src of this.config.sources) add(src, "user");
    this.cache = { at: Date.now(), sources: views };
    const dirs = this.activeSkills().map((s) => s.dir);
    const key = dirs.join("\n");
    if (key !== this.lastDirsKey) {
      this.lastDirsKey = key;
      for (const fn of this.listeners) fn(dirs);
    }
    return views;
  }

  activeSkills(): Skill[] {
    const sources = this.cache?.sources ?? this.sources();
    return sources.flatMap((s) => s.skills.filter((k) => k.active));
  }

  addSource(dir: string): void {
    const p = path.resolve(expandHome(dir.trim()));
    if (!isDir(p)) throw new Error(`不是一个存在的目录：${dir}`);
    const existing = this.config.sources.find((s) => same(path.resolve(expandHome(s.path)), p));
    if (existing) existing.enabled = true;
    else this.config.sources.push({ path: p, enabled: true });
    this.commit();
  }

  removeSource(src: string): void {
    const before = this.config.sources.length;
    this.config.sources = this.config.sources.filter((s) => s.path !== src);
    if (this.config.sources.length === before) throw new Error(`来源不在列表中：${src}`);
    this.commit();
  }

  setSource(src: string, enabled: boolean): void {
    const source = this.config.sources.find((s) => s.path === src);
    if (source) source.enabled = enabled;
    else if (this.sources().some((s) => s.kind === "workspace" && s.path === src)) this.config.workspace = enabled;
    else throw new Error(`来源不在列表中：${src}`);
    this.commit();
  }

  setWorkspace(enabled: boolean): void {
    this.config.workspace = enabled;
    this.commit();
  }

  setSkill(name: string, enabled: boolean): void {
    const lower = name.toLowerCase();
    this.config.disabled = this.config.disabled.filter((n) => n.toLowerCase() !== lower);
    if (!enabled) this.config.disabled.push(name);
    this.commit();
  }

  /** 文件系统变化后手动刷新。 */
  refresh(): void {
    this.sources(true);
    this.hub.changed("skills");
  }

  private commit(): void {
    if (this.configPath) saveConfigPatch(this.configPath, { skills: this.config });
    this.sources(true);
    this.hub.changed("skills");
  }
}

/** 服务器说明里的 Skill 段落：名称、一句话描述、SKILL.md 路径。超长时只列名称和路径。 */
export function skillsSection(skills: Skill[], shellName: string): string {
  if (skills.length === 0) return "";
  const header = `Local skills: specialized workflows installed on this PC. When a task matches one, read its SKILL.md with read before starting, then follow it (run its scripts with ${shellName}).`;
  const full = skills.map((s) => `- ${s.name}: ${s.description.slice(0, 300) || "(no description)"} (${s.file})`);
  let body = full.join("\n");
  if (body.length > MAX_SKILL_SECTION) body = skills.map((s) => `- ${s.name} (${s.file})`).join("\n");
  return `${header}\n${body}`;
}
