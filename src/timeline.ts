import { appendFileSync, existsSync, readFileSync, truncateSync } from "node:fs";
import { newestLines } from "./jsonl.ts";

export type Conversation = { chat_id: number; message_thread_id?: number };
export type TimelineEvent = { type: string; conversation?: Conversation } & Record<string, any>;
export type TimelineRecord = TimelineEvent & { seq: number; t: string };

export function conversation(chatId: number, threadId?: number): Conversation {
  return threadId ? { chat_id: chatId, message_thread_id: threadId } : { chat_id: chatId };
}

export function conversationKey(c: Conversation): string {
  return `${c.chat_id}:${c.message_thread_id ?? 0}`;
}

export class Timeline {
  seq: number;
  private listeners: Array<(record: TimelineRecord) => void> = [];
  readonly path: string;

  constructor(path: string) {
    this.path = path;
    this.seq = 0;
    if (existsSync(path)) {
      const bytes = readFileSync(path);
      const end = bytes.lastIndexOf(10) + 1;
      if (end < bytes.length) truncateSync(path, end);
      // Still validate every committed row on restart, without retaining a
      // second copy of the file and the entire decoded history.
      for (let start = 0; start < end;) {
        const nl = bytes.indexOf(10, start);
        if (nl > start) this.seq = JSON.parse(bytes.toString("utf8", start, nl))?.seq ?? 0;
        start = nl + 1;
      }
    }
  }

  read(): TimelineRecord[] {
    if (!existsSync(this.path)) return [];
    return readFileSync(this.path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  }

  find(predicate: (record: TimelineRecord) => boolean): TimelineRecord | undefined {
    if (!existsSync(this.path)) return;
    for (const line of newestLines(this.path)) {
      const record = JSON.parse(line);
      if (predicate(record)) return record;
    }
  }

  publish(event: TimelineEvent): TimelineRecord {
    const record = { seq: this.seq + 1, t: new Date().toISOString(), ...event };
    appendFileSync(this.path, `${JSON.stringify(record)}\n`);
    this.seq = record.seq;
    for (const listener of this.listeners) listener(record);
    return record;
  }

  subscribe(listener: (record: TimelineRecord) => void): void {
    this.listeners.push(listener);
  }
}
