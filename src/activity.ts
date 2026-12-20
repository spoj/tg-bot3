import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { HcClient, HcEventSubscription, HcTerminal, HcWatchEvent } from "./hc.ts";
import type { Sessions, Topic } from "./state.ts";
import type { Telegram } from "./telegram.ts";
import { conversationKey } from "./timeline.ts";

const exec = promisify(execFile);

// Terminal addresses alone can go stale, including across hc server changes.
export function controls(bot: string, topic: Topic, term?: HcTerminal | null): term is HcTerminal {
  const session = topic.session;
  const labels = term?.labels;
  return !!session && term?.state === "live" && !term.parent && session.hc === term.address
    && labels?.owner === "tg-bot3" && labels.bot === bot && labels.conv === conversationKey(topic.conv)
    && (session.legacy ? !labels.run : !!session.run && labels.run === session.run);
}

export type ActivityOptions = {
  botLabel: string;
  cwd: string;
  idleCommand?: string[];
  idleCommandDelayMs?: number;
  typingIntervalMs?: number;
  typingPostSendDelayMs?: number;
};

type Tracked = { term: HcTerminal; next: number; timer?: NodeJS.Timeout; sending?: boolean };

// hc events carry a full snapshot on each connection. Only transitions (not
// snapshots or journal replay) can trigger the optional completion command.
export class Activity {
  private readonly config: ActivityOptions;
  private readonly sessions: Sessions;
  private readonly hc: HcClient;
  private readonly telegram: Telegram;
  private readonly live = new Map<string, Tracked>();
  private readonly completed = new Set<string>();
  private idleTimer?: NodeJS.Timeout;
  private sub?: HcEventSubscription;
  private epoch = 0;

  constructor(config: ActivityOptions, sessions: Sessions, hc: HcClient, telegram: Telegram) {
    this.config = config;
    this.sessions = sessions;
    this.hc = hc;
    this.telegram = telegram;
  }

  start(signal: AbortSignal, onLive: (topic: Topic) => void): void {
    const update = (event: HcWatchEvent) => {
      if (signal.aborted) return;
      const epoch = ++this.epoch;
      if (event.type === "disconnected" || event.type === "snapshot") {
        this.clear();
        if (event.type === "snapshot") {
          for (const term of event.terminals) {
            const topic = this.track(term);
            if (topic) onLive(topic);
          }
        }
      } else if (event.type === "missed") {
        const pending = Array.from(this.live.keys(), addr => this.hc.get(addr));
        void Promise.all(pending).then(terms => {
          if (epoch !== this.epoch) return;
          update({ type: "snapshot", terminals: terms.filter(t => t !== null) });
        }).catch(console.error);
      } else if (event.type === "created") {
        this.track(event.terminal);
      } else if (event.type === "ended") {
        this.forget(event.address);
      } else {
        const entry = this.live.get(event.address);
        if (!entry) return;
        const wasWorking = entry.term.status?.state === "working";
        if (event.type === "status") entry.term.status = event.status;
        else entry.term.labels = event.labels;
        const topic = this.refresh(event.address);
        const state = entry.term.status?.state;
        if (!topic || (state !== "idle" && state !== "done")) this.completed.delete(event.address);
        else if (wasWorking && this.config.idleCommand) {
          this.completed.add(event.address);
          clearTimeout(this.idleTimer);
          this.idleTimer = setTimeout(() => void this.onIdle().catch(console.error), this.config.idleCommandDelayMs ?? 2_000);
          this.idleTimer.unref();
        }
      }
    };
    this.sub = this.hc.watchEvents?.({ owner: "tg-bot3", bot: this.config.botLabel }, update, { signal, onError: console.error });
  }

  async stop(): Promise<void> {
    this.clear();
    await this.sub?.close();
  }

  private clear(): void {
    clearTimeout(this.idleTimer);
    for (const addr of this.live.keys()) this.forget(addr);
  }

  forget(addr: string): void {
    clearTimeout(this.live.get(addr)?.timer);
    this.live.delete(addr);
    this.completed.delete(addr);
  }

  private track(term: HcTerminal): Topic | undefined {
    this.forget(term.address);
    if (term.state !== "live") return;
    this.live.set(term.address, { term: { ...term }, next: 0 });
    return this.refresh(term.address);
  }

  private topic(term: HcTerminal): Topic | undefined {
    const topic = this.sessions.topics[term.labels?.conv ?? ""];
    if (topic && !topic.session?.legacy && controls(this.config.botLabel, topic, term)) return topic;
  }

  // A created/working event can arrive before hc run returns its address.
  refresh(addr: string, sent = false): Topic | undefined {
    const entry = this.live.get(addr);
    if (!entry) return;
    clearTimeout(entry.timer);
    const topic = this.topic(entry.term);
    const interval = this.config.typingIntervalMs ?? 4_500;
    if (!topic || interval <= 0) return topic;
    if (sent) entry.next = Date.now() + (this.config.typingPostSendDelayMs ?? Math.min(interval, 2_000));
    if (entry.term.status?.state !== "working" || entry.sending) return topic;
    const delay = entry.next - Date.now();
    if (delay > 0) {
      entry.timer = setTimeout(() => this.refresh(addr), delay);
      entry.timer.unref();
    } else {
      entry.sending = true;
      entry.next = Date.now() + interval;
      void this.telegram.sendTyping(topic.conv).finally(() => {
        entry.sending = false;
        if (this.live.get(addr) === entry) this.refresh(addr);
      });
    }
    return topic;
  }

  private async onIdle(): Promise<void> {
    const candidates = [...this.completed];
    this.completed.clear();
    const cmd = this.config.idleCommand;
    if (!cmd) return;
    for (const address of candidates) {
      const entry = this.live.get(address);
      if (!entry || !await this.hc.isReapable(address)) continue;
      if (this.live.get(address) !== entry || !this.topic(entry.term) || this.completed.has(address)) continue;
      if (!["idle", "done"].includes(entry.term.status?.state ?? "")) continue;
      await exec(cmd[0], cmd.slice(1), { cwd: this.config.cwd, timeout: 600_000 });
      return;
    }
  }
}
