import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { conversationKey, type Conversation } from "./timeline.ts";

export type Session = {
  harness: string;
  resumeId?: string;
  hc?: string;
  run: string;
  launchedAtMs: number;
  lastActiveMs: number;
  legacy?: boolean;
};

export type Topic = {
  conv: Conversation;
  name?: string;
  nextHarness?: string;
  session?: Session;
};

export type Pending = { seq: number; conv: Conversation; payload: string; messageId?: number };

export function writePrivate(file: string, content: string): void {
  const temp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(temp, content, { mode: 0o600, flag: "wx" });
  renameSync(temp, file);
}

// Keep only current sessions, topic names and outstanding inputs here. Telegram
// history already lives in timeline.jsonl; it needn't be replayed to route replies.
export class Sessions {
  private readonly file: string;
  readonly topics: Record<string, Topic> = {};
  readonly pending: Record<number, Pending> = {};

  constructor(dir: string, defaultHarness: string) {
    this.file = path.join(dir, "sessions.json");
    if (existsSync(this.file)) {
      const state = JSON.parse(readFileSync(this.file, "utf8"));
      this.topics = state.topics;
      this.pending = state.pending;
    } else {
      const old = path.join(dir, "lmk-state.jsonl");
      if (existsSync(old)) {
        this.importJournal(old, defaultHarness);
        this.save();
      }
    }
  }

  topic(conv: Conversation): Topic {
    return this.topics[conversationKey(conv)] ??= { conv };
  }

  save(): void {
    writePrivate(this.file, JSON.stringify({ topics: this.topics, pending: this.pending }) + "\n");
  }

  // One-time, read-only upgrade. Never import independent terminals or their
  // reply routes. Old bot terminals lack the local reply command; drain them
  // on demand rather than resuming the same agent twice.
  private importJournal(file: string, defaultHarness: string): void {
    const bytes = readFileSync(file);
    const lines = bytes.toString("utf8", 0, bytes.lastIndexOf(10) + 1).split("\n");
    const bySender = new Map<string, Session>();
    for (const line of lines) {
      if (!line) continue;
      const e = JSON.parse(line);
      if (e.bind) {
        const topic = this.topic(e.bind);
        if (!e.owned) {
          delete topic.session;
          continue;
        }
        const time = e.lastActiveMs ?? e.launchedAtMs ?? Date.now();
        topic.session = {
          harness: e.harness ?? (e.sessionId ? "pi" : e.conversationId ? "agy" : defaultHarness),
          resumeId: e.resumeId ?? e.sessionId ?? e.conversationId,
          hc: e.hc, run: e.launchId ?? "", legacy: true,
          launchedAtMs: e.launchedAtMs ?? time, lastActiveMs: time,
        };
        bySender.set(e.fp, topic.session);
        delete topic.nextHarness;
      } else if (e.unbind) {
        delete this.topic(e.unbind).session;
      } else if (e.nextHarness) {
        this.topic(e.nextHarness).nextHarness = e.harness ?? undefined;
      } else if (e.topicName) {
        this.topic(e.topicName).name = e.name;
      } else if (e.reaped) {
        const session = this.topic(e.reaped).session;
        if (session && (!e.hc || session.hc === e.hc)) {
          delete session.hc;
          session.lastActiveMs = e.lastActiveMs ?? session.lastActiveMs;
        }
      } else if (e.resume) {
        const session = this.topic(e.resume).session;
        if (session) session.resumeId = e.resumeId;
      } else if (e.pending?.said) {
        const { seq, conv, payload, file, tgMessageId } = e.pending;
        const update = JSON.parse(payload);
        if (file) update.attachments = [{ path: file }];
        this.pending[seq] = { seq, conv, payload: JSON.stringify(update), messageId: tgMessageId };
      } else if (e.delivered !== undefined) {
        const item = this.pending[e.delivered];
        const session = item && this.topic(item.conv).session;
        if (session && e.atMs) session.lastActiveMs = Math.max(session.lastActiveMs, e.atMs);
        delete this.pending[e.delivered];
      } else if (e.tg && e.fp && e.atMs) {
        const session = bySender.get(e.fp);
        if (session) session.lastActiveMs = Math.max(session.lastActiveMs, e.atMs);
      }
    }
  }
}
