import { randomBytes } from "node:crypto";

interface Entry {
  data: Buffer;
  mimeType: string;
  expires: number;
}

const TTL_MS = 15 * 60 * 1000;
const MAX_ENTRIES = 64;

/** 短时有效的文件下载链接（/f/<随机 id>）。id 有 128 位随机性，链接本身就是凭据。 */
export class FileShare {
  private readonly entries = new Map<string, Entry>();

  put(data: Buffer, mimeType: string): string {
    this.gc();
    const ext = mimeType.split("/")[1]?.replace("jpeg", "jpg") ?? "bin";
    const id = `${randomBytes(16).toString("base64url")}.${ext}`;
    this.entries.set(id, { data, mimeType, expires: Date.now() + TTL_MS });
    while (this.entries.size > MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value!);
    return id;
  }

  get(id: string): Entry | undefined {
    const entry = this.entries.get(id);
    if (!entry || entry.expires < Date.now()) return undefined;
    return entry;
  }

  private gc(): void {
    const now = Date.now();
    for (const [id, entry] of this.entries) if (entry.expires < now) this.entries.delete(id);
  }
}
