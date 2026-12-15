import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";

export interface RequestLog {
  method: string;
  path: string;
  status: number;
  ms: number;
  bytes: number;
  rpc?: string;
  tool?: string;
  summary?: string;
  isError?: boolean;
  clientClosedAfterMs?: number;
  ua?: string;
  ip?: string;
  note?: string;
}

export class Logger {
  private readonly dir: string;
  private ready: Promise<unknown>;

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, "logs");
    this.ready = mkdir(this.dir, { recursive: true });
  }

  request(entry: RequestLog): void {
    const record = { ts: new Date().toISOString(), ...entry };
    const tool = entry.tool ? ` ${entry.tool}${entry.summary ? ` ${entry.summary}` : ""}` : "";
    const closed = entry.clientClosedAfterMs !== undefined ? ` CLIENT-CLOSED@${(entry.clientClosedAfterMs / 1000).toFixed(1)}s` : "";
    const err = entry.isError ? " ERR" : "";
    console.log(`${record.ts.slice(11, 19)} ${entry.method} ${entry.rpc ?? entry.path} -> ${entry.status} ${entry.ms}ms ${formatBytes(entry.bytes)}${tool}${err}${closed}${entry.note ? ` (${entry.note})` : ""}`);
    this.write(record);
  }

  info(message: string): void {
    console.log(message);
    this.write({ ts: new Date().toISOString(), info: message });
  }

  private write(record: object): void {
    const file = path.join(this.dir, `${new Date().toISOString().slice(0, 10)}.jsonl`);
    this.ready = this.ready.then(() => appendFile(file, JSON.stringify(record) + "\n")).catch(() => undefined);
  }
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(2)}MB`;
}
