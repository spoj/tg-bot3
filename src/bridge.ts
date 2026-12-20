import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Activity, controls, type ActivityOptions } from "./activity.ts";
import { nameFreshCodex, type CodexThreadNamer } from "./codex.ts";
import {
  discoverResumeId, formatLaunchMarker, HarnessRegistry, sanitizeConvFilename, type HarnessConfigMap,
} from "./harnesses.ts";
import { idleAndUnheld, type HcClient, type HcTerminal } from "./hc.ts";
import { reply, type ReplyParams } from "./reply.ts";
import { Sessions, writePrivate, type Pending, type Session, type Topic } from "./state.ts";
import type { ResetResult, Telegram } from "./telegram.ts";
import { conversation, conversationKey, type Conversation, type TimelineRecord } from "./timeline.ts";

export type OwnerConfig = { chat: number; user: number };
export type BridgeConfig = ActivityOptions & {
  owner?: OwnerConfig;
  ownerOnly?: boolean;
  harness?: string;
  harnesses?: HarnessConfigMap;
  agy?: string;
  idleMs?: number;
  unbindIdleMs?: number;
  reapIntervalMs?: number;
  agyBrainDir?: string;
  codexSessionsDir?: string;
  nameCodexThread?: CodexThreadNamer;
};

function normalizeTopicName(raw: unknown): string {
  return typeof raw === "string" ? raw.replace(/[\x00-\x1f\x7f-\x9f\s]+/g, " ").trim().slice(0, 128) : "";
}

export function formatWhereLabel(name: string): string {
  const clipped = normalizeTopicName(name).slice(0, 64).trim();
  return !clipped || /^tg:/i.test(clipped) ? clipped : `tg:${clipped}`;
}

function codexTitle(topic: Topic): string {
  if (topic.name && !/^\/new(?:@\w+)?(?:\s|$)/i.test(topic.name)) return topic.name;
  return `tg ${topic.conv.message_thread_id ?? topic.conv.chat_id}`;
}

function report(error: unknown): void {
  // API errors may carry the bot token in nested objects.
  console.error("tg-bot3:", error instanceof Error ? error.message : String(error));
}

export class Bridge {
  private readonly config: BridgeConfig;
  private readonly dir: string;
  private readonly telegram: Telegram;
  private readonly hc: HcClient;
  private readonly harnesses: HarnessRegistry;
  private readonly defaultHarness: string;
  private readonly state: Sessions;
  private readonly activity: Activity;
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly abort = new AbortController();
  private reapTimer?: NodeJS.Timeout;
  private started = false;

  constructor(config: BridgeConfig, stateDir: string, telegram: Telegram, hc: HcClient) {
    this.config = config;
    this.dir = stateDir;
    this.telegram = telegram;
    this.hc = hc;
    this.harnesses = new HarnessRegistry({ harnesses: config.harnesses, legacyAgy: config.agy });
    const harness = this.harnesses.resolveName(config.harness ?? "agy");
    if (!harness) throw new Error(`Unknown harness "${config.harness}". Available: ${this.harnesses.names().join(", ")}`);
    this.defaultHarness = harness;
    this.state = new Sessions(stateDir, harness);
    this.activity = new Activity(config, this.state, hc, telegram);
  }

  start(): void {
    this.started = true;
    this.activity.start(this.abort.signal, topic => this.syncNames(topic));
    const interval = this.config.reapIntervalMs ?? 5 * 60_000;
    if (interval > 0) {
      this.reapTimer = setInterval(() => void this.reapIdle().catch(report), interval);
      this.reapTimer.unref();
    }
    for (const item of Object.values(this.state.pending)) this.schedule(item);
    if (interval > 0) void this.reapIdle().catch(report);
  }

  async stop(): Promise<void> {
    this.started = false;
    this.abort.abort();
    clearInterval(this.reapTimer);
    await this.activity.stop();
    await Promise.allSettled(this.queues.values());
  }

  private async enqueue<T>(conv: Conversation, fn: () => Promise<T>): Promise<T> {
    const key = conversationKey(conv);
    const next = (this.queues.get(key) ?? Promise.resolve()).then(fn, fn);
    this.queues.set(key, next);
    try {
      return await next;
    } finally {
      if (this.queues.get(key) === next) this.queues.delete(key);
    }
  }

  acceptsSender(conv: Conversation, senderId: number | undefined, allowed: boolean): boolean {
    const owner = this.config.owner;
    return allowed && (conv.chat_id === owner?.chat ? senderId === owner.user : !this.config.ownerOnly);
  }

  handleRecord(record: TimelineRecord): void {
    const conv = record.conversation;
    if (!conv) return;
    if (record.type === "wake") {
      if (this.config.ownerOnly && conv.chat_id !== this.config.owner?.chat) throw new Error("Owner-only bot");
      this.queueInput({ seq: record.seq, conv, payload: JSON.stringify(record) });
      return;
    }
    if (record.type === "telegram.sent") {
      const { method, name } = record.request;
      if (method === "editForumTopic") this.noteName(conv, name);
      if (method === "createForumTopic") this.noteName(conversation(conv.chat_id, record.response?.message_thread_id), name);
      if (/^(send(?!ChatAction)|copyMessage|forwardMessage)/.test(method)) {
        const hc = this.state.topics[conversationKey(conv)]?.session?.hc;
        if (hc) this.activity.refresh(hc, true);
      }
      return;
    }
    const body = record.payload;
    if (!record.type.startsWith("telegram.") || !body) return;
    const kind = record.type.slice("telegram.".length);
    const sender = kind === "poll_answer" ? body.user : body.from;
    if (!this.acceptsSender(conv, sender?.id, !!record.meta?.allowed_sender)) return;

    const written = kind === "message" || kind === "edited_message";
    if (written) {
      const topic = this.state.topics[conversationKey(conv)];
      this.noteName(conv, body.forum_topic_edited?.name ?? body.forum_topic_created?.name
        ?? (!topic?.name ? body.reply_to_message?.forum_topic_created?.name : undefined));
      // Service updates and reactions belong in the timeline, not in the TUI.
      if (!record.meta.user_content) return;
      if (!topic?.session && (kind !== "message" || !(record.meta.private || record.meta.directed))) return;
    } else if (kind !== "callback_query" && kind !== "poll_answer" && !(kind === "my_chat_member" && record.meta.group_add)) {
      return;
    }

    const messageId = written ? body.message_id : undefined;
    if (record.attachments?.some((a: { failure?: string }) => a.failure)) {
      void this.notify(conv, messageId, "Could not download the Telegram attachment.").catch(report);
      return;
    }
    const payload = JSON.stringify({
      update_id: record.update_id, [kind]: body,
      ...(record.attachments?.length ? { attachments: record.attachments } : {}),
    });
    this.queueInput({ seq: record.seq, conv, payload, messageId });
  }

  private queueInput(item: Pending): void {
    this.state.pending[item.seq] = item;
    this.state.save();
    if (this.started) this.schedule(item);
  }

  private schedule(item: Pending): void {
    void this.enqueue(item.conv, () => this.deliver(item)).catch(report);
  }

  private async deliver(item: Pending): Promise<void> {
    if (!this.started || !this.state.pending[item.seq]) return;
    const topic = this.state.topic(item.conv);
    try {
      const addr = await this.ensureTerminal(topic);
      if (!this.started) return;
      // Keep even slash commands and embedded control characters inside JSON.
      const input = Buffer.byteLength(item.payload) <= 64 * 1024
        ? item.payload : `Read the full update at seq ${item.seq} in ${path.join(this.dir, "timeline.jsonl")}.`;
      await this.hc.send(addr, `[Telegram] ${input}`, this.abort.signal, term => {
        if (!controls(this.config.botLabel, topic, term)) throw new Error("Terminal ownership changed before delivery.");
        // After dispatch a crash leaves delivery ambiguous. Consume immediately
        // before the send, not during the (potentially long) readiness wait.
        delete this.state.pending[item.seq];
        this.state.save();
      });
      topic.session!.lastActiveMs = Date.now();
    } catch (error) {
      if (!this.started && this.state.pending[item.seq]) return;
      report(error);
      // A failed send may already have reached the TUI. Never retry it blindly.
      const reason = error instanceof Error ? error.message : "Unknown error";
      void this.notify(item.conv, item.messageId, `Telegram delivery failed: ${reason.slice(0, 500)}`).catch(report);
    } finally {
      if (this.started || !this.state.pending[item.seq]) {
        delete this.state.pending[item.seq];
        this.state.save();
      }
    }
  }

  private notify(conv: Conversation, messageId: number | undefined, text: string): Promise<unknown> {
    return this.telegram.send(conv, {
      method: "sendMessage", text,
      ...(messageId ? { reply_parameters: { message_id: messageId, allow_sending_without_reply: true } } : {}),
    });
  }

  async reply(caller: { hc: string; run: string }, params: ReplyParams): Promise<unknown> {
    const topic = Object.values(this.state.topics).find(({ session }) =>
      session && !session.legacy && session.hc && session.hc === caller?.hc && session.run === caller.run);
    if (!topic) throw new Error("Unknown or retired Telegram session");
    const session = topic.session!;
    return this.enqueue(topic.conv, async () => {
      if (topic.session !== session || !await this.live(topic)) throw new Error("Telegram session is no longer live");
      const result = await reply(this.telegram, topic.conv, params, path.join(this.dir, "attachments"));
      session.lastActiveMs = Date.now();
      if (this.discover(session)) this.syncNames(topic);
      this.state.save();
      return result;
    });
  }

  async resetConversation(conv: Conversation, requested?: string): Promise<ResetResult> {
    const harness = requested ? this.harnesses.resolveName(requested) : undefined;
    if (requested && !harness) {
      return { ok: false, error: `Unknown harness "${requested}". Available: ${this.harnesses.names().join(", ")}.` };
    }
    await this.enqueue(conv, async () => {
      const topic = this.state.topic(conv);
      const live = await this.live(topic);
      if (live) await this.hc.killAndRemove(live.address);
      this.clearSession(topic);
      topic.nextHarness = harness;
      this.state.save();
    });
    return { ok: true, harness: harness ?? this.defaultHarness };
  }

  private async live(topic: Topic): Promise<HcTerminal | undefined> {
    const addr = topic.session?.hc;
    if (!addr) return;
    const term = await this.hc.get(addr);
    if (controls(this.config.botLabel, topic, term)) return term;
  }

  private clearSession(topic: Topic): void {
    if (topic.session?.hc) this.activity.forget(topic.session.hc);
    delete topic.session;
  }

  private expired(session: Session, now: number): boolean {
    const ttl = this.config.unbindIdleMs;
    return !!ttl && now - session.lastActiveMs >= ttl;
  }

  // Reap, expire and replace pre-upgrade terminals by the same rules. Explicit
  // /new above is the only path that can kill a working agent.
  private async retire(topic: Topic, term: HcTerminal | undefined, forget: boolean): Promise<boolean> {
    const session = topic.session!;
    if (term && !await this.hc.isReapable(term.address)) return false;
    if (!topic.name && topic.conv.message_thread_id && term?.labels?.where) {
      topic.name = normalizeTopicName(term.labels.where.replace(/^tg:\s*/i, ""));
    }
    if (!forget) this.discover(session);
    if (term) {
      // Checking for children and discovering a transcript both take time.
      if (!idleAndUnheld(await this.live(topic))) return false;
      await this.hc.killAndRemove(term.address);
    }
    this.clearSession(topic);
    if (!forget) topic.session = { ...session, hc: undefined };
    this.state.save();
    return true;
  }

  async reapIdle(now = Date.now()): Promise<void> {
    const due = (s: Session) => this.expired(s, now)
      || (s.hc && (s.legacy || now - s.lastActiveMs >= (this.config.idleMs ?? 3_600_000)));
    for (const topic of Object.values(this.state.topics)) {
      if (!this.started) break;
      if (!topic.session || !due(topic.session)) continue;
      await this.enqueue(topic.conv, async () => {
        if (!this.started || !topic.session || !due(topic.session)) return;
        await this.retire(topic, await this.live(topic), this.expired(topic.session, now));
      }).catch(report);
    }
  }

  private async ensureTerminal(topic: Topic): Promise<string> {
    const session = topic.session;
    if (session) {
      const term = await this.live(topic);
      const expired = this.expired(session, Date.now());
      if (term && !expired && !session.legacy) return term.address;
      if (!await this.retire(topic, term, expired)) {
        if (session.legacy) throw new Error("The previous agent is still busy. Wait for it to finish or use /new.");
        return term!.address;
      }
    }
    return this.launch(topic);
  }

  private discover(session: Session): boolean {
    if (session.resumeId || !session.run) return false;
    const preset = this.harnesses.basePreset(session.harness);
    if (preset !== "agy" && preset !== "codex") return false;
    session.resumeId = discoverResumeId({
      preset, launchId: session.run, launchedAtMs: session.launchedAtMs,
      agyBrainDir: this.config.agyBrainDir, codexSessionsDir: this.config.codexSessionsDir,
    });
    return !!session.resumeId;
  }

  private noteName(conv: Conversation, raw: unknown): void {
    if (!conv.message_thread_id) return;
    const name = normalizeTopicName(raw);
    if (!name) return;
    const topic = this.state.topic(conv);
    if (topic.name === name) return;
    topic.name = name;
    this.state.save();
    this.syncNames(topic);
  }

  private syncNames(topic: Topic, currentCodexName?: string): void {
    const session = topic.session;
    if (!session?.hc || session.legacy || !topic.name) return;
    void this.enqueue(topic.conv, async () => {
      if (this.abort.signal.aborted || topic.session !== session) return;
      const term = await this.live(topic);
      if (!term) return;
      const where = formatWhereLabel(topic.name!);
      if (where !== (term.labels?.where ?? term.where)) await this.hc.label?.(term.address, { where });
      const bin = this.harnesses.localCodexBin(session.harness);
      const name = codexTitle(topic);
      if (bin && session.resumeId && currentCodexName !== name) {
        await this.config.nameCodexThread?.({
          bin, cwd: this.config.cwd, threadId: session.resumeId, name, signal: this.abort.signal,
        });
      }
    }).catch(report);
  }

  private async launch(topic: Topic): Promise<string> {
    this.abort.signal.throwIfAborted();
    const { conv } = topic;
    const key = conversationKey(conv);
    const harness = topic.session?.harness ?? topic.nextHarness ?? this.defaultHarness;
    const run = randomUUID();
    const launchedAtMs = Date.now();
    const agentsMd = path.join(this.dir, "AGENTS.md");
    const instructions = existsSync(agentsMd) ? readFileSync(agentsMd, "utf8") : "";
    const promptText = `${instructions}\n## Telegram conversation (${key})
<!-- ${formatLaunchMarker(run)} -->
You are the agent for Telegram chat_id ${conv.chat_id}${conv.message_thread_id ? `, message_thread_id ${conv.message_thread_id}` : ""}.
[Telegram] inputs are JSON updates (attachments[].path is a downloaded local file) or scheduled wakes.
Your plain assistant text is not visible in Telegram. Use the local shell command "$TG" for every Telegram reply, including in resumed sessions. It already targets this conversation. This supersedes older delivery instructions.
- Text: \`"$TG" 'Hello <b>there</b>'\` (Telegram HTML); use \`"$TG" -\` for stdin. Optional --reply-to takes a Telegram message_id.
- Media: \`"$TG" --attach /path/to/file 'caption'\`. Photos, voice, audio and video are detected automatically.
- Bot API: \`"$TG" 'tg: {"method":"editForumTopic","name":"Topic Name"}'\` returns the result. With --attach use "attach://file" in the media field.
Bot state: ${this.dir} (timeline.jsonl, attachments/, allowed.json, AGENTS.md).
`;
    const prompts = path.join(this.dir, "prompts");
    mkdirSync(prompts, { recursive: true, mode: 0o700 });
    const promptFile = path.join(prompts, `${sanitizeConvFilename(key)}.md`);
    writePrivate(promptFile, promptText);
    const plan = this.harnesses.buildLaunch(harness, {
      convKey: key, promptText, promptFile, agentsMdPath: instructions ? agentsMd : undefined,
      launchId: run, resumeId: topic.session?.resumeId,
    });
    const addr = await this.hc.spawn({
      name: `tg-${sanitizeConvFilename(key).replace("_", "-")}`,
      cwd: this.config.cwd,
      labels: {
        owner: "tg-bot3", bot: this.config.botLabel, conv: key, run, harness,
        ...(this.harnesses.basePreset(harness) === "custom" ? {} : { "status-reporting": "1" }),
        ...(topic.name ? { where: formatWhereLabel(topic.name) } : {}),
      },
      env: {
        ...plan.env,
        TG: path.join(import.meta.dirname, "tg.ts"),
        TG_BOT3_SOCKET: path.join(this.dir, "host.sock"), TG_BOT3_RUN: run,
        ...(this.config.idleCommand ? { TG_BOT3_IDLE_COMMAND: "1" } : {}),
      },
      argv: plan.argv,
    });
    const session: Session = { harness, hc: addr, run, launchedAtMs, lastActiveMs: Date.now(), resumeId: plan.resumeId };
    topic.session = session;
    delete topic.nextHarness;
    this.state.save();
    if (!await this.live(topic)) throw new Error("The new hc terminal exited or its ownership labels changed.");
    this.activity.refresh(addr);
    let codexName: string | undefined;
    if (!session.resumeId && this.config.nameCodexThread && this.harnesses.localCodexBin(harness)) {
      try {
        const fresh = await nameFreshCodex(this.hc, addr, conv.message_thread_id ?? conv.chat_id,
          this.abort.signal, term => controls(this.config.botLabel, topic, term));
        session.resumeId = fresh.threadId;
        codexName = fresh.name;
      } catch (error) {
        report(error); // Naming failures must not start another agent.
      }
    }
    if (plan.discoverResumeId) {
      this.discover(session);
      this.state.save();
    }
    this.syncNames(topic, codexName);
    return addr;
  }
}
