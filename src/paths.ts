import { realpathSync } from "node:fs";
import { realpath } from "node:fs/promises";
import path from "node:path";

const caseInsensitive = process.platform === "win32";

function norm(p: string): string {
  const resolved = path.resolve(p);
  return caseInsensitive ? resolved.toLowerCase() : resolved;
}

function isInside(child: string, root: string): boolean {
  const rel = path.relative(norm(root), norm(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function realpathOrSelf(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/** 解析真实路径：文件不存在时，解析最近的已存在祖先目录，再拼回剩余部分。 */
async function resolveReal(p: string): Promise<string> {
  const abs = path.resolve(p);
  const tail: string[] = [];
  let current = abs;
  for (;;) {
    try {
      const real = await realpath(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      const parent = path.dirname(current);
      if (parent === current) return abs;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

export class PathError extends Error {}

/** 目录白名单。解析符号链接后再判断，链接指向白名单外会被拒绝。目录集合可在运行中更新。 */
export class PathGuard {
  writeRoots: string[] = [];
  readRoots: string[] = [];

  constructor(writeRoots: string[], readOnlyRoots: string[]) {
    this.update(writeRoots, readOnlyRoots);
  }

  update(writeRoots: string[], readOnlyRoots: string[]): void {
    this.writeRoots = writeRoots.map(realpathOrSelf);
    this.readRoots = [...this.writeRoots, ...readOnlyRoots.map(realpathOrSelf)];
  }

  async check(p: string, mode: "read" | "write"): Promise<string> {
    const real = await resolveReal(p);
    const roots = mode === "write" ? this.writeRoots : this.readRoots;
    if (roots.some((root) => isInside(real, root))) return real;
    if (roots.length === 0) throw new PathError(`Not allowed to ${mode === "write" ? "write to" : "read"} ${p}: the user has not enabled any ${mode === "write" ? "writable " : ""}folder in pi-mcp-bridge.`);
    const verb = mode === "write" ? "write to" : "read";
    throw new PathError(`Not allowed to ${verb} ${p}: outside the allowed ${mode === "write" ? "writable " : ""}roots (${roots.join("; ")}).`);
  }

  isWritable(p: string): boolean {
    return this.writeRoots.some((root) => isInside(realpathOrSelf(p), root));
  }
}
