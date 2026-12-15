import { EventEmitter } from "node:events";

export type ActivityStatus = "running" | "ok" | "error" | "denied";

export interface Activity {
  id: number;
  ts: string;
  client: string;
  tool: string;
  summary: string;
  status: ActivityStatus;
  ms?: number;
  /** 文本结果的开头部分，供面板展开查看。 */
  output?: string;
  image?: boolean;
}

const MAX_ACTIVITIES = 300;
const MAX_OUTPUT_PREVIEW = 4000;

/** 进程内的状态中心：活动记录、暂停开关和变更通知（面板通过 SSE 订阅）。 */
export class Hub extends EventEmitter {
  readonly activities: Activity[] = [];
  readonly startedAt = Date.now();
  paused = false;
  stats = { calls: 0, errors: 0, denied: 0 };
  private nextId = 1;

  changed(kind: string): void {
    this.emit("change", kind);
  }

  start(client: string, tool: string, summary: string): Activity {
    const activity: Activity = { id: this.nextId++, ts: new Date().toISOString(), client, tool, summary, status: "running" };
    this.activities.unshift(activity);
    if (this.activities.length > MAX_ACTIVITIES) this.activities.length = MAX_ACTIVITIES;
    this.stats.calls++;
    this.changed("activity");
    return activity;
  }

  finish(activity: Activity, status: ActivityStatus, output: string | undefined, image: boolean): void {
    activity.status = status;
    activity.ms = Date.now() - Date.parse(activity.ts);
    activity.output = output && output.length > MAX_OUTPUT_PREVIEW ? `${output.slice(0, MAX_OUTPUT_PREVIEW)}\n…` : output;
    activity.image = image || undefined;
    if (status === "error") this.stats.errors++;
    if (status === "denied") this.stats.denied++;
    this.changed("activity");
  }

  setPaused(paused: boolean): void {
    this.paused = paused;
    this.changed("status");
  }
}
