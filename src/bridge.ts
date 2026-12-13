import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, truncateSync, watch, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { GrammyError, InputFile } from "grammy";
import type { CodexThreadNamer } from "./codex.ts";
import {
  discoverResumeId,
  formatLaunchMarker,
  HarnessRegistry,
  sanitizeConvFilename,
  type HarnessConfigMap,
} from "./harnesses.ts";
import {
  extractStatusState,
  type DeliverMode,
  type HcClient,
  type HcEventSubscription,
  type HcTerminal,
  type HcWatchEvent,
} from "./hc.ts";
import { newestLines } from "./jsonl.ts";
import { lmkErrorCode } from "./lmk-error.ts";
import { MEDIA_FIELDS, type ResetResult, type Telegram } from "./telegram.ts";
import { conversation, conversationKey, type Conversation, type TimelineRecord } from "./timeline.ts";

type Json = Record<string, any>;
export type Scope = "owner" | "local";
export type EndpointConfig = { session: string; group: string; letmeknow?: string };
export type OwnerConfig = EndpointConfig & { chat: number; user: number };
export type BridgeConfig = {
  letmeknow: string;
  owner: OwnerConfig;
  local?: EndpointConfig;
  cwd: string;
  harness?: string;
  harnesses?: HarnessConfigMap;
  agy?: string;
  deliver?: DeliverMode;
  botLabel: string;
  idleMs?: number;
  idleCommand?: string[];
  idleCommandDelayMs?: number;
  reapIntervalMs?: number;
  readyTimeoutMs?: number;
  sendRetryMs?: number;
  typingDelayMs?: number;
  typingIntervalMs?: number;
  typingPostSendDelayMs?: number;
  agyBrainDir?: string;
  codexSessionsDir?: string;
  nameCodexThread?: CodexThreadNamer;
};

type Binding = {
  conv: Conversation;
  fp: string;
  scope: Scope;
  group?: string;
  owned: boolean;
  harness?: string;
  resumeId?: string;
  codexName?: string;
  launchId?: string;
  launchedAtMs?: number;
  hc?: string;
  lastActiveMs: number;
};
type MsgEntry = { chat: number; tg: number; lmk: string; scope: Scope; fp?: string };
type PollEntry = { chat: number; poll: string; lmk: string; scope: Scope; fp: string };
type PendingItem = {
  seq: number;
  conv: Conversation;
  scope: Scope;
  said: boolean;
  written: boolean;
  tgMessageId?: number;
  originLmk?: string;
  originFp?: string;
  file?: string;
  payload: string;
};

type Delivery = { to?: string; replyTo?: string; file?: string; payload: string };

function deliveryFor(item: PendingItem, targetAddress: string): Delivery {
  // LMK also wakes the parent author. A redirected Telegram reply keeps its
  // original context in the payload, but must not wake the retired address.
  const redirected = item.originFp && item.originFp !== targetAddress;
  return {
    to: item.said ? targetAddress : undefined,
    replyTo: item.said && !redirected ? item.originLmk : undefined,
    file: item.file,
    payload: item.payload,
  };
}

const run = promisify(execFile);
const POLLING_METHODS = new Set(["getUpdates", "setWebhook", "deleteWebhook", "logOut", "close"]);
const DEFAULT_IDLE_MS = 60 * 60_000;
const DEFAULT_REAP_INTERVAL_MS = 5 * 60_000;
const DEFAULT_READY_TIMEOUT_MS = 90_000;
const DEFAULT_TYPING_INTERVAL_MS = 4_500;
const DEFAULT_TYPING_POST_SEND_MS = 2_000;
const DEFAULT_TYPING_FALLBACK_POLL_MS = 1_000;
const HC_LOOKUP_BATCH = 8;
const HTML_TAG_RE = /<\/?([a-zA-Z][a-zA-Z0-9-]*)(?:\s[^<>]*)?\/?>/g;

function joinedGroupsFromHcArgv(argv?: string[]): string[] | undefined {
  if (!argv || argv.length < 2) return undefined;
  const encoded = argv[1];
  if (typeof encoded !== "string" || !encoded.startsWith("v1:")) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(encoded.slice(3), "base64url").toString("utf8")) as { join?: unknown };
    if (!Array.isArray(parsed?.join)) return undefined;
    const groups = parsed.join.filter((g): g is string => typeof g === "string" && g.length > 0);
    return groups.length ? groups : undefined;
  } catch {
    return undefined;
  }
}

type TypingEntry = {
  conv: Conversation;
  hc: string;
  timer?: NodeJS.Timeout;
  inFlight: boolean;
  stopped: boolean;
};

function normalizeTopicName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, 128) : undefined;
}

export function formatWhereLabel(topicName: string): string {
  const cleaned = normalizeTopicName(topicName);
  if (!cleaned) return "";
  const clipped = cleaned.slice(0, 64).trim();
  return /^tg:/i.test(clipped) ? clipped : `tg:${clipped}`;
}

function topicNameFromHint(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const firstLine = raw.split(/\r?\n/, 1)[0] ?? "";
  const stripped = firstLine.replace(/^tg:\s*/i, "").replace(/\s+/g, " ").trim();
  if (!stripped) return undefined;
  return stripped.length > 64 ? `${stripped.slice(0, 63).trimEnd()}…` : stripped;
}

function clearsTelegramTyping(method: string): boolean {
  return (method.startsWith("send") && method !== "sendChatAction")
    || method === "copyMessage"
    || method === "copyMessages"
    || method === "forwardMessage"
    || method === "forwardMessages";
}

export function splitHtml(html: string, maxLen = 4096): string[] {
  if (html.length <= maxLen) return [html];
  const stack: Array<{ open: string; close: string; name: string }> = [];
  const out: string[] = [];
  let buf = "";
  let hasContent = false;

  const closingLen = () => stack.reduce((sum, tag) => sum + tag.close.length, 0);
  const openTags = () => stack.map((tag) => tag.open).join("");
  const closeTags = () => stack.slice().reverse().map((tag) => tag.close).join("");
  const flush = () => {
    if (hasContent) out.push(buf + closeTags());
    buf = openTags();
    hasContent = false;
  };

  const appendText = (raw: string) => {
    let text = raw;
    while (text.length > 0) {
      let avail = maxLen - buf.length - closingLen();
      if (avail <= 0) {
        if (hasContent) flush();
        avail = maxLen - buf.length - closingLen();
        if (avail <= 0) {
          stack.length = 0;
          buf = "";
          avail = maxLen;
        }
      }
      if (text.length <= avail) {
        buf += text;
        if (/\S/.test(text)) hasContent = true;
        return;
      }
      const slice = text.slice(0, avail);
      let cut = -1;
      const para = slice.lastIndexOf("\n\n");
      if (para > 0 && /\S/.test(slice.slice(0, para))) cut = para + 2 <= avail ? para + 2 : para + 1;
      else {
        const nl = slice.lastIndexOf("\n");
        if (nl > 0 && /\S/.test(slice.slice(0, nl))) cut = nl + 1;
        else {
          const sp = slice.lastIndexOf(" ");
          if (sp > 0 && /\S/.test(slice.slice(0, sp))) cut = sp + 1;
        }
      }
      if (cut <= 0) {
        const fullAvail = maxLen - openTags().length - closingLen();
        if (hasContent && text.length <= fullAvail) {
          flush();
          continue;
        }
        cut = avail;
        const entity = text.slice(0, cut).match(/&[a-zA-Z0-9#]*$/);
        if (entity && /^[a-zA-Z0-9#]*;/.test(text.slice(cut)) && cut - entity[0].length > 0) {
          cut -= entity[0].length;
        }
        const code = text.charCodeAt(cut - 1);
        if (code >= 0xD800 && code <= 0xDBFF && cut > 1) cut--;
      }
      const part = text.slice(0, cut);
      buf += part;
      if (/\S/.test(part)) hasContent = true;
      text = text.slice(cut);
      flush();
    }
  };

  let last = 0;
  for (const match of html.matchAll(HTML_TAG_RE)) {
    const idx = match.index!;
    if (idx > last) appendText(html.slice(last, idx));
    const token = match[0];
    const name = match[1]!.toLowerCase();
    last = idx + token.length;

    if (token.startsWith("</")) {
      const pos = stack.findLastIndex((tag) => tag.name === name);
      if (pos >= 0) stack.splice(pos, 1);
      else if (hasContent && buf.length + token.length + closingLen() > maxLen) flush();
      buf += token;
    } else if (token.endsWith("/>")) {
      if (hasContent && buf.length + token.length + closingLen() > maxLen) flush();
      buf += token;
    } else {
      const close = `</${name}>`;
      if (hasContent && buf.length + token.length + close.length + closingLen() >= maxLen) flush();
      if (buf.length + token.length + close.length + closingLen() < maxLen) {
        stack.push({ open: token, close, name });
      }
      buf += token;
    }
  }
  if (last < html.length) appendText(html.slice(last));
  if (hasContent) out.push(buf + closeTags());
  return out.length ? out : [html];
}

function parseCommand(spec: string): { command: string; prefix: string[]; shared: string[]; membership: string[] } {
  const [command, ...args] = (spec.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [])
    .map((arg) => arg.replace(/"([^"]*)"|'([^']*)'/g, "$1$2"));
  if (!command) throw new Error("letmeknow must name a command");
  const prefix: string[] = [];
  const shared: string[] = [];
  const membership: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--membership") membership.push(arg, args[++i]!);
    else if (arg.startsWith("--membership=")) membership.push(arg);
    else if (arg === "--home") {
      const home = args[++i]!;
      shared.push(arg, home);
      prefix.push(arg, home);
    } else {
      if (arg.startsWith("--home=")) shared.push(arg);
      prefix.push(arg);
    }
  }
  return { command, prefix, shared, membership };
}

export function wakes(record: TimelineRecord): boolean {
  const meta = record.meta ?? {};
  if (!meta.allowed_sender) return false;
  switch (record.type) {
    case "telegram.message": return Boolean(meta.user_content && (meta.private || meta.directed));
    case "telegram.callback_query": return true;
    case "telegram.my_chat_member": return Boolean(meta.group_add);
    default: return false;
  }
}

function isEntityParseError(error: unknown): boolean {
  const msg = error instanceof GrammyError ? error.description : error instanceof Error ? error.message : String(error);
  return /can't parse entities/i.test(msg);
}

function mediaSpecFor(filename: string): { method: string; field: string; fallbackDoc: boolean } {
  const ext = path.extname(filename).toLowerCase();
  if ([".jpg", ".jpeg", ".png", ".webp"].includes(ext)) return { method: "sendPhoto", field: "photo", fallbackDoc: true };
  if ([".ogg", ".oga", ".opus"].includes(ext)) return { method: "sendVoice", field: "voice", fallbackDoc: true };
  if ([".mp3", ".m4a", ".flac", ".wav"].includes(ext)) return { method: "sendAudio", field: "audio", fallbackDoc: true };
  if ([".mp4", ".mov"].includes(ext)) return { method: "sendVideo", field: "video", fallbackDoc: true };
  return { method: "sendDocument", field: "document", fallbackDoc: false };
}

function applyAttachRefs(request: Json, attachment?: { name: string; path: string }): Json {
  const replace = (value: unknown): unknown => {
    if (typeof value === "string" && value.startsWith("attach://")) {
      if (!attachment) throw new Error("attach:// reference used without an attachment");
      return new InputFile(attachment.path, attachment.name);
    }
    return value;
  };
  const copy: Json = { ...request };
  for (const field of MEDIA_FIELDS) {
    if (field in copy) copy[field] = replace(copy[field]);
  }
  if (copy.media && typeof copy.media === "object") {
    const mapItem = (item: Json) => {
      const next: Json = { ...item, media: replace(item.media) };
      for (const field of ["thumbnail", "cover"]) if (field in next) next[field] = replace(next[field]);
      return next;
    };
    copy.media = Array.isArray(copy.media) ? copy.media.map(mapItem) : mapItem(copy.media);
  }
  return copy;
}

// hc-lmk atomically renames its receipt. Keep the polling interval as a
// fallback on filesystems that drop notifications or cannot be watched.
function waitForReceiptTick(file: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    let watcher: ReturnType<typeof watch> | undefined;
    const timer = setTimeout(finish, 100);
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      watcher?.close();
      if (signal.aborted) reject(signal.reason);
      else resolve();
    }
    signal.addEventListener("abort", finish, { once: true });
    try {
      watcher = watch(path.dirname(file), (_, name) => {
        if ((!name || name === path.basename(file)) && existsSync(file)) finish();
      });
      watcher.on("error", () => watcher?.close());
    } catch {
      // The timer remains active.
    }
    if (existsSync(file)) finish(); // It may have arrived before watch() returned.
  });
}

class LmkEndpoint {
  readonly scope: Scope;
  readonly session: string;
  readonly group: string;
  readonly home?: string;
  private readonly spec: string;
  private readonly env = { ...process.env, LETMEKNOW_SESSION: undefined };
  private readonly abort: AbortController;
  private readonly onEvent: (scope: Scope, event: Json, log?: string) => Promise<void>;
  private readonly onError: (error: unknown) => void;
  private shared: string[] = [];
  private listener?: ReturnType<typeof spawn>;
  private closed?: Promise<void>;
  private ready?: Promise<{ bin: string; log?: string }>;

  constructor(
    scope: Scope,
    config: EndpointConfig,
    defaultCmd: string,
    abort: AbortController,
    onEvent: (scope: Scope, event: Json, log?: string) => Promise<void>,
    onError: (error: unknown) => void,
  ) {
    this.scope = scope;
    this.session = config.session;
    this.group = config.group;
    this.spec = config.letmeknow ?? defaultCmd;
    const { shared } = parseCommand(this.spec);
    this.home = shared[0] === "--home" ? shared[1] : shared[0]?.slice("--home=".length);
    this.abort = abort;
    this.onEvent = onEvent;
    this.onError = onError;
  }

  start(): void {
    const { command, prefix, shared, membership } = parseCommand(this.spec);
    this.shared = shared;
    const spawnListener = () => {
      if (this.abort.signal.aborted) return;
      const listener = spawn(command, [...prefix, "--session", this.session, "listen", ...membership], {
        env: this.env, detached: true, stdio: ["ignore", "pipe", "inherit"],
      });
      this.listener = listener;
      listener.on("error", (error) => this.onError(error));
      this.closed = new Promise((resolve) => listener.once("close", (code, signal) => {
        if (this.listener === listener) this.listener = undefined;
        resolve();
        if (!this.abort.signal.aborted) {
          this.onError(new Error(`listen (${this.scope}) exited (${code ?? signal}); restarting in 5s`));
          void sleep(5_000, undefined, { signal: this.abort.signal }).then(() => spawnListener()).catch(() => {});
        }
      }));
      const lines = createInterface({ input: listener.stdout })[Symbol.asyncIterator]();
      this.ready = lines.next().then(({ value, done }) => {
        if (done) throw new Error(`listen (${this.scope}) ended before ready`);
        const { bin, log } = JSON.parse(value);
        if (typeof bin !== "string" || !bin) throw new Error(`listen (${this.scope}) did not report its binary`);
        return { bin, log };
      });
      void this.ready.then(async ({ log }) => {
        for await (const line of lines) {
          if (this.abort.signal.aborted) break;
          try {
            const event = JSON.parse(line);
            if (event.group && event.group !== this.group) continue;
            await this.onEvent(this.scope, event, log);
          } catch (error) {
            this.onError(error);
          }
        }
      }).catch((error) => this.onError(error));
    };
    spawnListener();
  }

  async stop(): Promise<void> {
    const pid = this.listener?.pid;
    if (!pid) return this.closed;
    const kill = (signal: NodeJS.Signals) => {
      try {
        process.kill(-pid, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    };
    kill("SIGTERM");
    const timer = setTimeout(() => kill("SIGKILL"), 2_000);
    await this.closed;
    clearTimeout(timer);
  }

  async deliver({ to, replyTo, file, payload }: Delivery, retryMs = 15_000): Promise<Json> {
    const deadline = Date.now() + retryMs;
    let delayMs = Math.min(200, Math.max(10, retryMs));
    for (;;) {
      const args = ["send"];
      if (replyTo) args.push("--reply-to", replyTo);
      if (to) args.push("--to", to);
      if (file) args.push("--attach", file);
      try {
        return await this.call(args, payload);
      } catch (error) {
        const code = lmkErrorCode(error);
        if (code === "invalid_reply_reference" && replyTo && to) {
          replyTo = undefined;
          continue;
        }
        if (code !== "unknown_member" || !to || Date.now() >= deadline) throw error;
        await sleep(delayMs, undefined, { signal: this.abort.signal });
        delayMs = Math.min(delayMs * 2, 1_500);
      }
    }
  }

  async call(args: string[], text?: string): Promise<Json> {
    const ready = await this.ready;
    if (!ready) throw new Error(`letmeknow listener (${this.scope}) has not started`);
    this.abort.signal.throwIfAborted();
    const call = run(ready.bin, [...this.shared, "--session", this.session, ...args, "--group", this.group, ...(text === undefined ? [] : ["-"])], {
      env: this.env, signal: this.abort.signal,
    });
    call.child.stdin!.on("error", () => {});
    call.child.stdin!.end(text);
    return JSON.parse((await call).stdout);
  }
}

export class Bridge {
  private readonly config: BridgeConfig;
  private readonly stateDir: string;
  private readonly statePath: string;
  private readonly readyDir: string;
  private readonly promptsDir: string;
  private readonly harnesses: HarnessRegistry;
  private readonly defaultHarness: string;
  private readonly telegram: Telegram;
  private readonly hc: HcClient;
  private readonly abort = new AbortController();
  private readonly endpoints: Record<Scope, LmkEndpoint | undefined>;
  private readonly bindingOfConv = new Map<string, Binding>();
  private readonly bindingOfFp = new Map<string, Binding>();
  private readonly ownedConvByFp = new Map<string, Conversation>();
  private readonly topicNameOfConv = new Map<string, string>();
  private readonly pendingHarness = new Map<string, string>();
  private readonly msgByTg = new Map<string, MsgEntry>();
  private readonly tgByLmk = new Map<string, { chat: number; tg: number }>();
  private readonly pollOf = new Map<string, PollEntry>();
  private readonly pending = new Map<number, PendingItem>();
  private readonly queues = new Map<string, Promise<void>>();
  private started = false;
  private readonly liveTerminals = new Map<string, HcTerminal>();
  private readonly typingActive = new Map<string, TypingEntry>();
  private readonly typingNextAt = new Map<string, number>();
  private hcEventsSub?: HcEventSubscription;
  private typingPollTimer?: NodeJS.Timeout;
  private hcEventEpoch = 0;
  private resyncInFlight = false;
  private resyncQueued = false;
  private reapTimer?: NodeJS.Timeout;
  private idleCommandTimer?: NodeJS.Timeout;
  private readonly idleCandidates = new Set<string>();

  constructor(config: BridgeConfig, stateDir: string, telegram: Telegram, hc: HcClient) {
    this.config = config;
    this.stateDir = stateDir;
    this.statePath = path.join(stateDir, "lmk-state.jsonl");
    this.readyDir = path.join(stateDir, "ready");
    this.promptsDir = path.join(stateDir, "prompts");
    this.harnesses = new HarnessRegistry({ harnesses: config.harnesses, legacyAgy: config.agy });
    const defaultHarness = this.harnesses.resolveName(config.harness ?? "agy");
    if (!defaultHarness) {
      throw new Error(`Unknown default harness "${config.harness}". Available: ${this.harnesses.names().join(", ")}`);
    }
    this.defaultHarness = defaultHarness;
    this.telegram = telegram;
    this.hc = hc;
    const onEvent = (scope: Scope, event: Json, log?: string) => this.fromLmk(scope, event, log);
    const onError = (error: unknown) => this.report(error);
    this.endpoints = {
      owner: new LmkEndpoint("owner", config.owner, config.letmeknow, this.abort, onEvent, onError),
      local: config.local ? new LmkEndpoint("local", config.local, config.letmeknow, this.abort, onEvent, onError) : undefined,
    };
    this.seedTopicNamesFromTimeline();
    if (existsSync(this.statePath)) {
      chmodSync(this.statePath, 0o600);
      const bytes = readFileSync(this.statePath);
      const end = bytes.lastIndexOf(10) + 1;
      if (end < bytes.length) truncateSync(this.statePath, end);
      for (const line of bytes.subarray(0, end).toString("utf8").split("\n")) if (line) this.apply(JSON.parse(line));
    }
  }

  private seedTopicNamesFromTimeline(): void {
    const timelinePath = path.join(this.stateDir, "timeline.jsonl");
    if (!existsSync(timelinePath)) return;
    const text = readFileSync(timelinePath, "utf8");
    let start = 0;
    while (start < text.length) {
      const nl = text.indexOf("\n", start);
      const end = nl === -1 ? text.length : nl;
      const line = text.slice(start, end);
      start = end + 1;
      if (!line || (!line.includes("forum_topic") && !line.includes("ForumTopic"))) continue;
      let rec: Json;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      const type = typeof rec?.type === "string" ? rec.type : "";
      const conv = rec?.conversation;
      const chatId = typeof conv?.chat_id === "number" ? conv.chat_id : undefined;
      const threadId = typeof conv?.message_thread_id === "number" ? conv.message_thread_id : undefined;
      if (chatId === undefined) continue;
      if (type === "telegram.sent") {
        const req = rec?.request;
        const method = typeof req?.method === "string" ? req.method : "";
        const name = typeof req?.name === "string" ? normalizeTopicName(req.name) : undefined;
        if (!name) continue;
        if (method === "editForumTopic") {
          const targetThread = typeof req?.message_thread_id === "number" ? req.message_thread_id : threadId;
          if (targetThread !== undefined) {
            this.topicNameOfConv.set(conversationKey(conversation(chatId, targetThread)), name);
          }
        } else if (method === "createForumTopic") {
          const createdThread = typeof rec?.response?.message_thread_id === "number" ? rec.response.message_thread_id : threadId;
          if (createdThread !== undefined) {
            this.topicNameOfConv.set(conversationKey(conversation(chatId, createdThread)), name);
          }
        }
      } else if (type.startsWith("telegram.") && threadId !== undefined) {
        const p = rec?.payload;
        if (!p || typeof p !== "object") continue;
        const key = conversationKey(conversation(chatId, threadId));
        if (typeof p.forum_topic_edited?.name === "string") {
          const name = normalizeTopicName(p.forum_topic_edited.name);
          if (name) this.topicNameOfConv.set(key, name);
        } else if (typeof p.forum_topic_created?.name === "string") {
          const name = normalizeTopicName(p.forum_topic_created.name);
          if (name) this.topicNameOfConv.set(key, name);
        } else if (!this.topicNameOfConv.has(key) && typeof p.reply_to_message?.forum_topic_created?.name === "string") {
          const name = normalizeTopicName(p.reply_to_message.forum_topic_created.name);
          if (name) this.topicNameOfConv.set(key, name);
        }
      }
    }
  }

  start(): void {
    this.started = true;
    this.endpoints.owner!.start();
    this.endpoints.local?.start();
    this.startTypingTracker();
    const interval = this.config.reapIntervalMs ?? DEFAULT_REAP_INTERVAL_MS;
    if (interval > 0) {
      this.reapTimer = setInterval(() => void this.reapIdle().catch((err) => this.report(err)), interval);
      this.reapTimer.unref();
    }
    for (const item of [...this.pending.values()].sort((a, b) => a.seq - b.seq)) {
      this.enqueue(item.conv, () => this.deliverPending(item));
    }
  }

  async stop(): Promise<void> {
    this.started = false;
    this.abort.abort();
    if (this.reapTimer) clearInterval(this.reapTimer);
    if (this.idleCommandTimer) clearTimeout(this.idleCommandTimer);
    this.idleCandidates.clear();
    this.stopFallbackTypingPoll();
    for (const key of [...this.typingActive.keys()]) this.stopTyping(key);
    this.liveTerminals.clear();
    this.typingNextAt.clear();
    const eventsSub = this.hcEventsSub;
    this.hcEventsSub = undefined;
    await Promise.all([
      eventsSub?.close(),
      this.endpoints.owner?.stop(),
      this.endpoints.local?.stop(),
    ]);
  }

  pollConversation(id: string): Conversation | undefined {
    const entry = this.pollOf.get(id);
    if (!entry) return undefined;
    const fpKey = `${entry.scope}:${entry.fp}`;
    const binding = this.bindingOfFp.get(fpKey);
    return binding?.conv ?? this.ownedConvByFp.get(fpKey) ?? conversation(entry.chat);
  }

  availableHarnesses(): string[] {
    return this.harnesses.names();
  }

  handleRecord(record: TimelineRecord): void {
    if (!record.type.startsWith("telegram.") || record.type === "telegram.sent" || record.type === "telegram.access_request") return;
    if (!record.conversation || !record.payload) return;
    const conv = record.conversation;
    const scope: Scope = conv.chat_id === this.config.owner.chat ? "owner" : "local";
    if (!this.endpoints[scope]) return;

    const kind = record.type.slice("telegram.".length);
    const body = record.payload;
    const message = kind === "callback_query" ? body.message : body;
    const written = kind === "message" || kind === "edited_message";

    let origin: MsgEntry | PollEntry | undefined;
    if (written) {
      origin = (body.external_reply?.chat?.id === conv.chat_id ? this.msgByTg.get(`${conv.chat_id}:${body.external_reply.message_id}`) : undefined)
        ?? (body.reply_to_message ? this.msgByTg.get(`${conv.chat_id}:${body.reply_to_message.message_id}`) : undefined);
    } else if (kind === "message_reaction" || kind === "callback_query") {
      origin = message ? this.msgByTg.get(`${conv.chat_id}:${message.message_id}`) : undefined;
    } else if (kind === "poll_answer") {
      origin = this.pollOf.get(body.poll_id);
      if (!origin) return;
    } else if (kind !== "my_chat_member") {
      return;
    }

    const senderId = (kind === "poll_answer" || kind === "message_reaction" ? body.user : body.from)?.id;
    if (scope === "owner" && senderId !== this.config.owner.user) return;
    if (scope === "local" && !record.meta?.allowed_sender) return;

    const key = conversationKey(conv);
    const existing = this.bindingOfConv.get(key);
    if (written && conv.message_thread_id !== undefined) {
      const editedTopic = typeof body.forum_topic_edited?.name === "string" ? body.forum_topic_edited.name : undefined;
      const createdTopic = typeof body.forum_topic_created?.name === "string" ? body.forum_topic_created.name : undefined;
      const existingLive = existing?.hc ? this.liveTerminals.get(existing.hc) : undefined;
      const preserveLegacyWhere = Boolean(
        existing?.hc && (existingLive ? Boolean(existingLive.labels?.where ?? existingLive.where) : this.hcEventEpoch === 0),
      );
      const replyCreatedTopic = !this.topicNameOfConv.has(key) && !preserveLegacyWhere
        && typeof body.reply_to_message?.forum_topic_created?.name === "string"
        ? body.reply_to_message.forum_topic_created.name
        : undefined;
      const topicTitle = editedTopic ?? createdTopic ?? replyCreatedTopic;
      if (topicTitle) this.noteTopicName(conv, topicTitle);
    }
    if (!existing && !origin?.fp && !wakes(record)) return;

    const attachFailure = record.attachments?.find((item: { failure?: string }) => item.failure)?.failure;
    if (attachFailure) {
      this.enqueue(conv, async () => {
        await this.telegram.send(conv, {
          method: "sendMessage",
          text: `letmeknow bridge: failed to download attachment (${attachFailure})`,
          ...(written && message?.message_id ? { reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } } : {}),
        }).catch((err) => this.report(err));
      });
      return;
    }

    const media = written && Boolean(body.document ?? body.photo?.at(-1) ?? body.video ?? body.audio ?? body.voice
      ?? body.animation ?? body.video_note ?? body.sticker);
    const said = Boolean(
      kind === "poll_answer" || kind === "callback_query" || kind === "my_chat_member"
      || media || (body.text ?? body.caption) !== undefined,
    );
    const file = record.attachments?.find((item: { path?: string }) => item.path)?.path;
    const update = { update_id: record.update_id, [kind]: body };

    const item: PendingItem = {
      seq: record.seq,
      conv,
      scope,
      said,
      written,
      tgMessageId: written ? message?.message_id : undefined,
      originLmk: origin?.lmk,
      originFp: origin?.fp,
      file,
      payload: JSON.stringify(update),
    };
    this.record({ pending: item });
    this.enqueue(conv, () => this.deliverPending(item));
  }

  wake(record: TimelineRecord): void {
    const conv = record.conversation;
    if (!conv) return;
    const scope: Scope = conv.chat_id === this.config.owner.chat ? "owner" : "local";
    if (!this.endpoints[scope]) throw new Error(`No letmeknow endpoint configured for scope ${scope}`);
    const item: PendingItem = {
      seq: record.seq,
      conv,
      scope,
      said: true,
      written: false,
      payload: JSON.stringify(record),
    };
    this.record({ pending: item });
    this.enqueue(conv, () => this.deliverPending(item));
  }

  async resetConversation(conv: Conversation, requestedHarness?: string): Promise<ResetResult> {
    const raw = requestedHarness?.trim();
    let resolved: string | undefined;
    if (raw) {
      resolved = this.harnesses.resolveName(raw);
      if (!resolved) {
        return { ok: false, error: `Unknown harness "${raw}". Available: ${this.harnesses.names().join(", ")}.` };
      }
    }
    const key = conversationKey(conv);
    await this.enqueue(conv, async () => {
      const binding = this.bindingOfConv.get(key);
      if (binding?.owned && binding.hc) {
        await this.hc.killAndRemove(binding.hc).catch((err) => this.report(err));
      }
      if (binding) this.record({ unbind: conv });
      if (resolved) this.record({ nextHarness: conv, harness: resolved });
      else if (this.pendingHarness.has(key)) this.record({ nextHarness: conv, harness: null });
    });
    return { ok: true, harness: resolved ?? this.defaultHarness };
  }

  async reapIdle(now = Date.now()): Promise<void> {
    const idleMs = this.config.idleMs ?? DEFAULT_IDLE_MS;
    for (const binding of [...this.bindingOfConv.values()]) {
      if (this.abort.signal.aborted) return;
      if (!binding.owned || !binding.hc) continue;
      if (now - binding.lastActiveMs < idleMs) continue;
      const addr = binding.hc;
      await this.enqueue(binding.conv, async () => {
        if (this.abort.signal.aborted) return;
        const current = this.bindingOfConv.get(conversationKey(binding.conv));
        if (!current || !current.owned || current.hc !== addr) return;
        if (now - current.lastActiveMs < idleMs) return;
        if (!(await this.hc.isReapable(addr))) return;
        this.maybeDiscoverResumeId(current);
        await this.preserveWhereBeforeReap(current, addr);
        await this.hc.killAndRemove(addr);
        this.record({ reaped: current.conv, hc: addr });
      });
    }
  }

  private enqueue(conv: Conversation, fn: () => Promise<void>): Promise<void> {
    const key = conversationKey(conv);
    const next = (this.queues.get(key) ?? Promise.resolve()).then(fn, fn);
    const tracked = next.finally(() => {
      if (this.queues.get(key) === tracked) this.queues.delete(key);
    });
    this.queues.set(key, tracked);
    return tracked;
  }

  private async deliverPending(item: PendingItem): Promise<void> {
    if (!this.pending.has(item.seq)) return;
    const endpoint = this.endpoints[item.scope];
    if (!endpoint) return;
    try {
      let fp = await this.resolveRecipient(item.conv, item.scope, item.originFp);
      let result: Json;
      try {
        result = await endpoint.deliver(deliveryFor(item, fp), this.config.sendRetryMs);
      } catch (error) {
        const current = this.bindingOfConv.get(conversationKey(item.conv));
        if (!item.said || lmkErrorCode(error) !== "unknown_member" || !current?.owned || current.fp !== fp || !current.hc) {
          throw error;
        }
        const alive = await this.hc.get(current.hc);
        if (alive?.state === "live") {
          if (!(await this.hc.isReapable(current.hc))) {
            throw new Error(
              `Session ${current.hc} (${fp}) is still active outside letmeknow group ${endpoint.group}; wait for it to finish or run /new to restart it.`,
            );
          }
          this.maybeDiscoverResumeId(current);
          const addr = current.hc;
          await this.preserveWhereBeforeReap(current, addr);
          await this.hc.killAndRemove(addr);
          this.record({ reaped: current.conv, hc: addr });
        } else {
          this.maybeDiscoverResumeId(current);
        }
        fp = await this.launchOrResume(current.conv, current.scope, {
          harness: current.harness,
          resumeId: current.resumeId,
        });
        result = await endpoint.deliver(deliveryFor(item, fp), this.config.sendRetryMs);
      }
      const binding = this.bindingOfConv.get(conversationKey(item.conv)) ?? this.bindingOfFp.get(`${item.scope}:${fp}`);
      if (binding) binding.lastActiveMs = Date.now();
      if (item.written && item.tgMessageId && result.id) {
        this.record({ chat: item.conv.chat_id, tg: item.tgMessageId, lmk: result.id, scope: item.scope });
      }
      this.record({ delivered: item.seq });
      if (item.said && binding) {
        const key = conversationKey(binding.conv);
        if (!this.typingActive.has(key)) this.typingNextAt.delete(key);
        if (!this.hcEventsSub && this.typingIntervalMs() > 0 && (binding.hc || !binding.owned)) {
          void this.resyncWorkingTerminals();
        }
      }
    } catch (error) {
      this.report(error);
      this.record({ delivered: item.seq, error: (error as Error).message });
      if (!item.said) return;
      await this.telegram.send(item.conv, {
        method: "sendMessage",
        text: `letmeknow bridge failed: ${(error as Error).message.slice(0, 1_000)}`,
        ...(item.written && item.tgMessageId ? { reply_parameters: { message_id: item.tgMessageId, allow_sending_without_reply: true } } : {}),
      }).catch((err) => this.report(err));
    }
  }

  private typingIntervalMs(): number {
    return this.config.typingIntervalMs ?? DEFAULT_TYPING_INTERVAL_MS;
  }

  private startTypingTracker(): void {
    if ((!this.config.idleCommand && this.typingIntervalMs() <= 0) || this.abort.signal.aborted) return;
    if (this.hc.watchEvents) {
      try {
        this.hcEventsSub = this.hc.watchEvents(
          {},
          (event) => this.handleHcEvent(event),
          { signal: this.abort.signal, onError: (err) => this.report(err) },
        );
        return;
      } catch (error) {
        this.report(error);
      }
    }
    void this.resyncWorkingTerminals();
    this.startFallbackTypingPoll();
  }

  private startFallbackTypingPoll(): void {
    const intervalMs = this.typingIntervalMs();
    if (intervalMs <= 0 || this.typingPollTimer || this.abort.signal.aborted) return;
    const pollMs = Math.max(10, Math.min(intervalMs, DEFAULT_TYPING_FALLBACK_POLL_MS));
    this.typingPollTimer = setInterval(() => {
      void this.resyncWorkingTerminals();
    }, pollMs);
    this.typingPollTimer.unref();
  }

  private stopFallbackTypingPoll(): void {
    if (this.typingPollTimer) {
      clearInterval(this.typingPollTimer);
      this.typingPollTimer = undefined;
    }
  }

  private handleHcEvent(event: HcWatchEvent): void {
    if (!this.started || this.abort.signal.aborted) return;
    switch (event.type) {
      case "snapshot":
        this.hcEventEpoch += 1;
        this.stopFallbackTypingPoll();
        this.liveTerminals.clear();
        for (const term of event.terminals) {
          if (term.state === "live") {
            this.liveTerminals.set(term.address, {
              ...term,
              labels: term.labels ? { ...term.labels } : undefined,
            });
          }
        }
        this.syncAllTyping();
        this.syncLiveTopicNames();
        return;
      case "created":
        this.hcEventEpoch += 1;
        if (event.terminal.state === "live") {
          this.liveTerminals.set(event.terminal.address, {
            ...event.terminal,
            labels: event.terminal.labels ? { ...event.terminal.labels } : undefined,
          });
          this.syncTypingForTerminal(event.terminal.address, event.terminal.labels?.lmk);
        } else {
          const prev = this.liveTerminals.get(event.terminal.address);
          this.liveTerminals.delete(event.terminal.address);
          this.syncTypingForTerminal(event.terminal.address, prev?.labels?.lmk);
        }
        return;
      case "status": {
        this.hcEventEpoch += 1;
        const existing = this.liveTerminals.get(event.address);
        if (existing) {
          const wasWorking = extractStatusState(existing.status) === "working";
          existing.status = event.status;
          if (!this.idleCandidate(existing)) this.idleCandidates.delete(event.address);
          else if (wasWorking && this.config.idleCommand?.length) {
            this.idleCandidates.add(event.address);
            clearTimeout(this.idleCommandTimer);
            this.idleCommandTimer = setTimeout(() => {
              void this.runIdleCommand().catch(error => this.report(error));
            }, this.config.idleCommandDelayMs ?? 2_000);
            this.idleCommandTimer.unref();
          }
          this.syncTypingForTerminal(event.address, existing.labels?.lmk);
        } else {
          this.liveTerminals.set(event.address, {
            address: event.address,
            state: "live",
            status: event.status,
          });
          this.syncTypingForTerminal(event.address);
        }
        return;
      }
      case "labels": {
        this.hcEventEpoch += 1;
        const existing = this.liveTerminals.get(event.address);
        const prevLmk = existing?.labels?.lmk;
        const nextLabels = { ...event.labels };
        if (existing) {
          existing.labels = nextLabels;
          existing.where = nextLabels.where;
        } else {
          this.liveTerminals.set(event.address, {
            address: event.address,
            state: "live",
            status: null,
            labels: nextLabels,
            where: nextLabels.where,
          });
        }
        this.syncTypingForTerminal(event.address, prevLmk, nextLabels.lmk);
        return;
      }
      case "ended": {
        this.hcEventEpoch += 1;
        const prev = this.liveTerminals.get(event.address);
        this.liveTerminals.delete(event.address);
        this.syncTypingForTerminal(event.address, prev?.labels?.lmk);
        return;
      }
      case "missed":
        void this.resyncWorkingTerminals();
        return;
      case "disconnected":
        void this.resyncWorkingTerminals();
        this.startFallbackTypingPoll();
        return;
    }
  }

  private idleCandidate(term?: HcTerminal): boolean {
    const status = extractStatusState(term?.status);
    return term?.state === "live" && !term.parent && term.labels?.owner === "tg-bot3"
      && term.labels.bot === this.config.botLabel && (status === "idle" || status === "done");
  }

  private async runIdleCommand(): Promise<void> {
    const candidates = [...this.idleCandidates];
    this.idleCandidates.clear();
    const command = this.config.idleCommand;
    if (!command?.length) return;
    for (const address of candidates) {
      const term = this.liveTerminals.get(address);
      if (!this.idleCandidate(term) || !await this.hc.isReapable(address)) continue;
      if (!this.started || this.liveTerminals.get(address) !== term || !this.idleCandidate(term)
        || this.idleCandidates.has(address)) continue;
      await run(command[0], command.slice(1), { cwd: this.config.cwd, timeout: 600_000, windowsHide: true });
      return;
    }
  }

  private async resyncWorkingTerminals(): Promise<void> {
    if (!this.started || this.abort.signal.aborted || this.typingIntervalMs() <= 0) return;
    if (this.resyncInFlight) {
      this.resyncQueued = true;
      return;
    }
    this.resyncInFlight = true;
    try {
      do {
        this.resyncQueued = false;
        const epoch = this.hcEventEpoch;
        try {
          const nextTerminals = new Map<string, HcTerminal>();
          if (this.hc.listLive) {
            const live = await this.hc.listLive(undefined, this.abort.signal);
            for (const term of live) {
              if (term.state !== "live") continue;
              const prev = this.liveTerminals.get(term.address);
              let labels = term.labels ? { ...term.labels } : undefined;
              if (!labels && prev?.labels) {
                const { lmk: _dropStaleLmk, ...rest } = prev.labels;
                if (Object.keys(rest).length) labels = rest;
              }
              nextTerminals.set(term.address, {
                ...term,
                labels,
              });
            }
            // Only compact hc listings need a filtered lookup to recover labels.
            // Bound child processes and stop if the event stream has caught up.
            const unownedFps = new Set<string>();
            if (live.some((term) => term.state === "live" && !term.labels)) {
              for (const binding of this.bindingOfConv.values()) {
                if (!binding.owned) unownedFps.add(binding.fp);
              }
            }
            const pending = [...unownedFps];
            for (let i = 0; i < pending.length; i += HC_LOOKUP_BATCH) {
              if (this.abort.signal.aborted || this.hcEventEpoch !== epoch) break;
              await Promise.all(pending.slice(i, i + HC_LOOKUP_BATCH).map(async (fp) => {
                const matches = await this.hc.listLive!({ lmk: fp }, this.abort.signal);
                for (const match of matches) {
                  if (match.state !== "live") continue;
                  const entry = nextTerminals.get(match.address);
                  if (entry) {
                    entry.labels = { ...(entry.labels ?? {}), ...(match.labels ?? {}), lmk: fp };
                  } else {
                    nextTerminals.set(match.address, {
                      ...match,
                      labels: { ...(match.labels ?? {}), lmk: fp },
                    });
                  }
                }
              }));
            }
          } else {
            const addrs = new Set<string>();
            for (const binding of this.bindingOfConv.values()) {
              if (binding.owned && binding.hc) addrs.add(binding.hc);
            }
            await Promise.all([...addrs].map(async (addr) => {
              const term = await this.hc.get(addr);
              if (term?.state === "live") {
                nextTerminals.set(addr, term);
              }
            }));
          }
          if (this.abort.signal.aborted || this.hcEventEpoch !== epoch) continue;
          this.liveTerminals.clear();
          for (const [addr, term] of nextTerminals) this.liveTerminals.set(addr, term);
          this.syncAllTyping();
          this.syncLiveTopicNames();
        } catch (error) {
          if (this.abort.signal.aborted || this.hcEventEpoch !== epoch) continue;
          this.liveTerminals.clear();
          this.syncAllTyping();
          this.report(error);
        }
      } while (this.resyncQueued && !this.abort.signal.aborted);
    } finally {
      this.resyncInFlight = false;
    }
  }

  private typingTargetHc(binding: Binding): string | undefined {
    if (binding.owned) {
      if (!binding.hc) return undefined;
      const term = this.liveTerminals.get(binding.hc);
      return term?.state === "live" && extractStatusState(term.status) === "working" ? binding.hc : undefined;
    }
    for (const term of this.liveTerminals.values()) {
      if (term.state === "live" && term.labels?.lmk === binding.fp && extractStatusState(term.status) === "working") {
        return term.address;
      }
    }
    return undefined;
  }

  private syncAllTyping(): void {
    if (!this.started || this.typingIntervalMs() <= 0) return;
    for (const key of this.bindingOfConv.keys()) this.syncTypingForConv(key);
    for (const key of [...this.typingActive.keys()]) {
      if (!this.bindingOfConv.has(key)) this.stopTyping(key);
    }
  }

  private syncTypingForTerminal(addr: string, ...lmkFps: Array<string | undefined>): void {
    if (!this.started || this.typingIntervalMs() <= 0) return;
    const matched = new Set<string>();
    const fps = new Set(lmkFps.filter((fp): fp is string => Boolean(fp)));
    for (const [key, binding] of this.bindingOfConv) {
      if ((binding.owned && binding.hc === addr) || (!binding.owned && fps.has(binding.fp))) {
        matched.add(key);
      }
    }
    for (const [key, entry] of this.typingActive) {
      if (entry.hc === addr) matched.add(key);
    }
    for (const key of matched) this.syncTypingForConv(key);
  }

  private syncTypingForConv(key: string): void {
    if (!this.started || this.typingIntervalMs() <= 0 || this.abort.signal.aborted) return;
    const binding = this.bindingOfConv.get(key);
    const hcAddr = binding ? this.typingTargetHc(binding) : undefined;
    const existing = this.typingActive.get(key);
    if (!hcAddr) {
      if (existing) this.stopTyping(key);
      return;
    }
    if (existing) {
      if (existing.hc === hcAddr) return;
      this.stopTyping(key);
    }
    const entry: TypingEntry = {
      conv: binding!.conv,
      hc: hcAddr,
      inFlight: false,
      stopped: false,
    };
    this.typingActive.set(key, entry);
    this.scheduleTyping(key, entry);
  }

  private stopTyping(key: string): void {
    const prev = this.typingActive.get(key);
    if (!prev) return;
    prev.stopped = true;
    if (prev.timer) {
      clearTimeout(prev.timer);
      prev.timer = undefined;
    }
    this.typingActive.delete(key);
  }

  private scheduleTyping(key: string, entry: TypingEntry): void {
    if (entry.stopped || entry.inFlight || this.abort.signal.aborted) return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    const nextAt = this.typingNextAt.get(key) ?? 0;
    const delay = nextAt - Date.now();
    if (delay <= 0) {
      void this.tickTyping(key, entry);
      return;
    }
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      void this.tickTyping(key, entry);
    }, delay);
    entry.timer.unref();
  }

  private async tickTyping(key: string, entry: TypingEntry): Promise<void> {
    const intervalMs = this.typingIntervalMs();
    if (intervalMs <= 0 || entry.stopped || entry.inFlight || this.abort.signal.aborted) return;
    if (this.typingActive.get(key) !== entry) return;
    const binding = this.bindingOfConv.get(key);
    if (!binding || this.typingTargetHc(binding) !== entry.hc) {
      this.stopTyping(key);
      return;
    }
    const now = Date.now();
    const nextAt = this.typingNextAt.get(key) ?? 0;
    if (now < nextAt) {
      this.scheduleTyping(key, entry);
      return;
    }
    entry.inFlight = true;
    this.typingNextAt.set(key, now + intervalMs);
    try {
      await this.telegram.sendTyping(entry.conv);
    } finally {
      entry.inFlight = false;
    }
    if (entry.stopped || this.abort.signal.aborted || this.typingActive.get(key) !== entry) return;
    const latest = this.bindingOfConv.get(key);
    if (!latest || this.typingTargetHc(latest) !== entry.hc) {
      this.stopTyping(key);
      return;
    }
    const after = Date.now();
    const target = this.typingNextAt.get(key) ?? (after + intervalMs);
    if (target <= after) {
      this.typingNextAt.set(key, after + Math.min(intervalMs, 50));
    }
    this.scheduleTyping(key, entry);
  }

  private noteOutboundTypingClear(conv: Conversation): void {
    const intervalMs = this.typingIntervalMs();
    if (!this.started || intervalMs <= 0 || this.abort.signal.aborted) return;
    const key = conversationKey(conv);
    const binding = this.bindingOfConv.get(key);
    if (!binding) return;
    const postSendDelayMs = Math.max(0, this.config.typingPostSendDelayMs ?? Math.min(intervalMs, DEFAULT_TYPING_POST_SEND_MS));
    this.typingNextAt.set(key, Date.now() + postSendDelayMs);
    const active = this.typingActive.get(key);
    if (active) this.scheduleTyping(key, active);
  }

  private syncWhereLabel(binding: Binding): void {
    if (!binding.owned || !binding.hc || !this.hc.label) return;
    const topicName = this.topicNameOfConv.get(conversationKey(binding.conv));
    if (!topicName) return;
    const where = formatWhereLabel(topicName);
    if (!where) return;
    const live = this.liveTerminals.get(binding.hc);
    if (live && (live.labels?.where ?? live.where) === where) return;
    void this.hc.label(binding.hc, { where }).catch((err) => this.report(err));
  }

  private codexTitle(conv: Conversation): string {
    const topic = this.topicNameOfConv.get(conversationKey(conv))?.replace(/[\x00-\x1f\x7f-\x9f]/g, "").trim();
    if (topic && !/^\/new(?:@\w+)?(?:\s|$)/i.test(topic)) return topic;
    return `tg ${conv.message_thread_id ?? conv.chat_id}`;
  }

  private syncCodexName(binding: Binding): void {
    const nameThread = this.config.nameCodexThread;
    if (!nameThread || !binding.owned || !binding.resumeId || !binding.harness) return;
    const bin = this.harnesses.localCodexBin(binding.harness);
    if (!bin) return;
    const key = conversationKey(binding.conv);
    const threadId = binding.resumeId;
    // Coalesce edits and serialize them with /new, launch, and reap.
    void this.enqueue(binding.conv, async () => {
      if (this.bindingOfConv.get(key) !== binding || this.abort.signal.aborted) return;
      const name = this.codexTitle(binding.conv);
      if (binding.codexName === name) return;
      await nameThread({ bin, cwd: this.config.cwd, threadId, name, signal: this.abort.signal });
      binding.codexName = name;
    }).catch((err) => this.report(err));
  }

  private syncLiveTopicNames(): void {
    for (const binding of this.bindingOfConv.values()) {
      if (binding.owned && binding.hc && this.liveTerminals.has(binding.hc)) {
        this.syncWhereLabel(binding);
        if (!binding.codexName && this.topicNameOfConv.has(conversationKey(binding.conv))) this.syncCodexName(binding);
      }
    }
  }

  private noteTopicName(conv: Conversation, rawName: string): void {
    if (conv.message_thread_id === undefined) return;
    const name = normalizeTopicName(rawName);
    if (!name) return;
    const key = conversationKey(conv);
    if (this.topicNameOfConv.get(key) !== name) {
      this.record({ topicName: conv, name });
    }
    const binding = this.bindingOfConv.get(key);
    if (binding) {
      this.syncWhereLabel(binding);
      this.syncCodexName(binding);
    }
  }

  private async preserveWhereBeforeReap(binding: Binding, addr: string): Promise<void> {
    if (binding.conv.message_thread_id === undefined) return;
    const key = conversationKey(binding.conv);
    if (this.topicNameOfConv.has(key)) return;
    const term = this.liveTerminals.get(addr) ?? await this.hc.get(addr);
    const hinted = topicNameFromHint(term?.labels?.where ?? term?.where);
    if (hinted) {
      this.record({ topicName: binding.conv, name: hinted });
    }
  }

  private maybeDiscoverResumeId(binding: Binding): void {
    if (!binding.owned || binding.resumeId || !binding.launchId || !binding.harness) return;
    const basePreset = this.harnesses.basePreset(binding.harness);
    if (!basePreset) return;
    const discovered = discoverResumeId({
      preset: basePreset,
      launchId: binding.launchId,
      launchedAtMs: binding.launchedAtMs ?? binding.lastActiveMs,
      agyBrainDir: this.config.agyBrainDir,
      codexSessionsDir: this.config.codexSessionsDir,
    });
    if (discovered) {
      this.record({ resume: binding.conv, fp: binding.fp, resumeId: discovered });
      this.syncCodexName(binding);
    }
  }

  private isGroupMismatch(binding: Binding, expectedGroup: string, alive?: HcTerminal | null): boolean {
    if (binding.group && binding.group !== expectedGroup) return true;
    if (alive?.labels?.group && alive.labels.group !== expectedGroup) return true;
    const joined = joinedGroupsFromHcArgv(alive?.argv);
    if (joined && !joined.includes(expectedGroup)) return true;
    return false;
  }

  private async ensureOwnedAlive(binding: Binding): Promise<string> {
    const endpoint = this.endpoints[binding.scope]!;
    const alive = binding.hc ? await this.hc.get(binding.hc) : null;
    const mismatch = this.isGroupMismatch(binding, endpoint.group, alive);
    if (alive?.state === "live") {
      if (!mismatch) return binding.fp;
      const addr = binding.hc!;
      if (!(await this.hc.isReapable(addr))) {
        const prevGroup = binding.group ?? alive.labels?.group ?? joinedGroupsFromHcArgv(alive.argv)?.[0];
        throw new Error(
          `Session ${addr} is still active on previous letmeknow group${prevGroup ? ` (${prevGroup})` : ""}; wait for it to finish or run /new to restart on ${endpoint.group}.`,
        );
      }
      this.maybeDiscoverResumeId(binding);
      await this.preserveWhereBeforeReap(binding, addr);
      await this.hc.killAndRemove(addr);
      this.record({ reaped: binding.conv, hc: addr });
      return this.launchOrResume(binding.conv, binding.scope, {
        harness: binding.harness,
        resumeId: binding.resumeId,
      });
    }
    this.maybeDiscoverResumeId(binding);
    return this.launchOrResume(binding.conv, binding.scope, {
      harness: binding.harness,
      resumeId: binding.resumeId,
      savedFp: mismatch ? undefined : binding.fp,
    });
  }

  private async resolveConversationRecipient(conv: Conversation, scope: Scope): Promise<string> {
    const key = conversationKey(conv);
    const existing = this.bindingOfConv.get(key);
    if (existing) {
      if (!existing.owned) return existing.fp;
      return this.ensureOwnedAlive(existing);
    }
    return this.launchOrResume(conv, scope);
  }

  private async resolveRecipient(conv: Conversation, scope: Scope, originFp?: string): Promise<string> {
    const endpoint = this.endpoints[scope]!;
    if (originFp) {
      const fpKey = `${scope}:${originFp}`;
      const byFp = this.bindingOfFp.get(fpKey);
      if (byFp) {
        if (!byFp.owned) return byFp.fp;
        if (conversationKey(byFp.conv) === conversationKey(conv)) {
          return this.ensureOwnedAlive(byFp);
        }
        const alive = byFp.hc ? await this.hc.get(byFp.hc) : null;
        if (alive?.state === "live" && !this.isGroupMismatch(byFp, endpoint.group, alive)) return byFp.fp;
        return this.resolveConversationRecipient(conv, scope);
      }
      const historicalOwnedConv = this.ownedConvByFp.get(fpKey);
      if (historicalOwnedConv) {
        if (conversationKey(historicalOwnedConv) === conversationKey(conv)) {
          return this.resolveConversationRecipient(conv, scope);
        }
        const current = this.bindingOfConv.get(conversationKey(historicalOwnedConv));
        if (current) {
          if (!current.owned) return current.fp;
          const alive = current.hc ? await this.hc.get(current.hc) : null;
          if (alive?.state === "live" && !this.isGroupMismatch(current, endpoint.group, alive)) return current.fp;
        }
        return this.resolveConversationRecipient(conv, scope);
      }
      return originFp;
    }
    return this.resolveConversationRecipient(conv, scope);
  }

  private runtimePrompt(conv: Conversation, scope: Scope, launchId?: string): string {
    const endpoint = this.endpoints[scope]!;
    const key = conversationKey(conv);
    const threadNote = conv.message_thread_id ? `, message_thread_id ${conv.message_thread_id}` : "";
    const runTag = launchId ? `\n<!-- ${formatLaunchMarker(launchId)} -->` : "";
    return `## Telegram conversation (${key})${runTag}

You are the agent for Telegram chat_id ${conv.chat_id}${threadNote}.
Your plain assistant text is not shown in Telegram. You are already connected to Telegram via \`lmk\`. Talk to Telegram by running shell commands addressed to bridge session ${endpoint.session}:
- Text (HTML by default, plain-text fallback on parse error): lmk send --to ${endpoint.session} -
- File/media (photo/voice/audio/video/document auto-selected; text <=1024 chars becomes caption): lmk send --to ${endpoint.session} --attach /abs/path -
- Explicit Telegram Bot API call (e.g. editForumTopic, sendPoll, inline keyboards, disable_notification): prefix stdin with "tg: " + JSON, e.g. tg: {"method":"editForumTopic","name":"Topic Name"}. Combine with --attach /abs/path using "attach://file" in the media field.

Bot state lives in ${this.stateDir} (timeline.jsonl, attachments/, allowed.json, AGENTS.md).
Incoming Telegram updates arrive as letmeknow messages from ${endpoint.session}; attachments are already downloaded and attached.
`;
  }

  private writePromptFile(conv: Conversation, content: string): string {
    mkdirSync(this.promptsDir, { recursive: true, mode: 0o700 });
    const promptFile = path.join(this.promptsDir, `${sanitizeConvFilename(conversationKey(conv))}.md`);
    const tmpFile = `${promptFile}.${randomUUID()}.tmp`;
    writeFileSync(tmpFile, content, { mode: 0o600 });
    chmodSync(tmpFile, 0o600);
    renameSync(tmpFile, promptFile);
    return promptFile;
  }

  private async launchOrResume(
    conv: Conversation,
    scope: Scope,
    opts: { harness?: string; resumeId?: string; savedFp?: string } = {},
  ): Promise<string> {
    const endpoint = this.endpoints[scope]!;
    const key = conversationKey(conv);
    const harness = (opts.harness ? this.harnesses.resolveName(opts.harness) : undefined)
      ?? this.pendingHarness.get(key)
      ?? this.defaultHarness;

    let preparedId = opts.resumeId;
    let preparedName: string | undefined;
    const bin = this.harnesses.localCodexBin(harness);
    if (bin && this.config.nameCodexThread) {
      const name = this.codexTitle(conv);
      try {
        preparedId = await this.config.nameCodexThread({
          bin, cwd: this.config.cwd, threadId: preparedId, name, signal: this.abort.signal,
        });
        preparedName = name;
      } catch (error) {
        this.abort.signal.throwIfAborted();
        // Older Codex versions can still launch and discover their ID by marker.
        this.report(error);
      }
    }

    let spawnedWhere = "";
    const launchAttempt = async (savedFp?: string): Promise<{ fp: string; addr: string; resumeId?: string; launchId?: string; launchedAtMs?: number }> => {
      mkdirSync(this.readyDir, { recursive: true, mode: 0o700 });
      const launchId = randomUUID();
      const launchedAtMs = Date.now();
      const readyFile = path.join(this.readyDir, `${launchId}.json`);
      const agentsMd = path.join(this.stateDir, "AGENTS.md");
      const hasAgentsMd = existsSync(agentsMd);
      const prompt = hasAgentsMd
        ? `${this.runtimePrompt(conv, scope, launchId)}\n${readFileSync(agentsMd, "utf8")}`
        : this.runtimePrompt(conv, scope, launchId);
      const promptFile = this.writePromptFile(conv, prompt);
      const plan = this.harnesses.buildLaunch(harness, {
        convKey: key,
        promptText: prompt,
        promptFile,
        agentsMdPath: hasAgentsMd ? agentsMd : undefined,
        bridgeSession: endpoint.session,
        resumeId: preparedId,
        launchId,
      });
      const hcName = `tg-${String(conv.chat_id).replace("-", "g")}-${conv.message_thread_id ?? 0}`;
      const topicAtLaunch = this.topicNameOfConv.get(key);
      const whereAtLaunch = topicAtLaunch ? formatWhereLabel(topicAtLaunch) : "";
      spawnedWhere = whereAtLaunch;
      let addr: string | undefined;
      try {
        addr = await this.hc.spawn({
          name: hcName,
          cwd: this.config.cwd,
          labels: {
            owner: "tg-bot3",
            bot: this.config.botLabel,
            conv: key,
            scope,
            harness,
            group: endpoint.group,
            ...(whereAtLaunch ? { where: whereAtLaunch } : {}),
          },
          join: endpoint.group,
          lmkHome: endpoint.home,
          readyFile,
          session: savedFp,
          deliver: this.config.deliver ?? "always",
          env: this.config.idleCommand?.length ? { ...plan.env, TG_BOT3_IDLE_COMMAND: "1" } : plan.env,
          argv: plan.argv,
        });
        const deadline = Date.now() + (this.config.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS);
        let checks = 0;
        while (Date.now() < deadline) {
          this.abort.signal.throwIfAborted();
          if (existsSync(readyFile)) {
            const receipt = JSON.parse(readFileSync(readyFile, "utf8")) as {
              fp?: string;
              groups?: string[];
              warnings?: string[];
              error?: string;
            };
            if (receipt.error) {
              const err = new Error(`${harness} letmeknow startup failed: ${receipt.error}`);
              if (!receipt.fp) (err as Error & { retryWithoutSession?: boolean }).retryWithoutSession = true;
              throw err;
            }
            if (!receipt.fp) throw new Error(`${harness} readiness receipt missing fp`);
            if (!receipt.groups?.includes(endpoint.group)) {
              throw new Error(`${harness} ${receipt.fp} did not join group ${endpoint.group}: ${(receipt.warnings ?? []).join("; ")}`);
            }
            let resumeId = plan.resumeId;
            if (!resumeId && plan.discoverResumeId) {
              const basePreset = this.harnesses.basePreset(harness);
              if (basePreset) {
                resumeId = discoverResumeId({
                  preset: basePreset,
                  launchId,
                  launchedAtMs,
                  agyBrainDir: this.config.agyBrainDir,
                  codexSessionsDir: this.config.codexSessionsDir,
                });
              }
            }
            return {
              fp: receipt.fp,
              addr,
              resumeId,
              launchId: !resumeId && plan.discoverResumeId ? launchId : undefined,
              launchedAtMs: !resumeId && plan.discoverResumeId ? launchedAtMs : undefined,
            };
          }
          if (++checks % 10 === 0) {
            const term = await this.hc.get(addr);
            if (!term || term.state !== "live") throw new Error(`hc terminal ${addr} exited before letmeknow became ready`);
          }
          await waitForReceiptTick(readyFile, this.abort.signal);
        }
        throw new Error(`Timed out waiting for ${harness} ${addr} to join letmeknow group ${endpoint.group}`);
      } catch (error) {
        if (addr) await this.hc.killAndRemove(addr).catch(() => {});
        throw error;
      } finally {
        rmSync(readyFile, { force: true });
      }
    };

    let launched: { fp: string; addr: string; resumeId?: string; launchId?: string; launchedAtMs?: number };
    try {
      launched = await launchAttempt(opts.savedFp);
    } catch (error) {
      if (!opts.savedFp || !(error as Error & { retryWithoutSession?: boolean })?.retryWithoutSession) throw error;
      launched = await launchAttempt(undefined);
    }

    this.record({
      bind: conv,
      fp: launched.fp,
      scope,
      group: endpoint.group,
      owned: true,
      harness,
      ...(launched.resumeId ? { resumeId: launched.resumeId } : {}),
      ...(launched.launchId ? { launchId: launched.launchId, launchedAtMs: launched.launchedAtMs } : {}),
      hc: launched.addr,
    });
    const bound = this.bindingOfConv.get(key);
    const currentTopic = this.topicNameOfConv.get(key);
    if (bound && preparedName) {
      bound.codexName = preparedName;
      if (preparedName !== this.codexTitle(conv)) this.syncCodexName(bound);
    }
    if (bound && currentTopic && formatWhereLabel(currentTopic) !== spawnedWhere) {
      this.syncWhereLabel(bound);
    }
    return launched.fp;
  }

  private async lookupHcTopicName(fp: string): Promise<string | undefined> {
    const pickFrom = (term: HcTerminal | null | undefined): string | undefined => {
      if (!term || term.state !== "live") return undefined;
      return topicNameFromHint(term.labels?.where ?? term.where)
        ?? topicNameFromHint(term.labels?.name)
        ?? topicNameFromHint(term.name);
    };
    for (const term of this.liveTerminals.values()) {
      if (term.state === "live" && term.labels?.lmk === fp) {
        const name = pickFrom(term);
        if (name) return name;
      }
    }
    if (!this.hc.listLive) return undefined;
    try {
      const matches = await this.hc.listLive({ lmk: fp }, this.abort.signal);
      for (const match of matches) {
        const direct = topicNameFromHint(match.labels?.where ?? match.where) ?? topicNameFromHint(match.labels?.name);
        if (direct) return direct;
        if (!match.labels) {
          const full = await this.hc.get(match.address).catch(() => null);
          const fromFull = pickFrom(full);
          if (fromFull) return fromFull;
        }
        const fromName = topicNameFromHint(match.name);
        if (fromName) return fromName;
      }
    } catch {
      // Best-effort: hc outage must never block letmeknow topic creation.
    }
    return undefined;
  }

  private async createOwnerTopic(fp: string): Promise<Binding> {
    const endpoint = this.endpoints.owner!;
    const { members } = await endpoint.call(["members", "--all"]);
    const memberList: Json[] = Array.isArray(members)
      ? members.flatMap((member: Json) => [member, ...(Array.isArray(member.routes) ? member.routes : [])])
      : [];
    const member = memberList.find((m) => m?.fp === fp);
    let name = (await this.lookupHcTopicName(fp)) ?? topicNameFromHint(member?.intro);
    if (!name) {
      const others = new Set<string>([
        ...memberList.map((m) => m.fp),
        ...[...this.bindingOfFp.values()].filter((b) => b.scope === "owner").map((b) => b.fp),
      ]);
      others.delete(fp);
      // A device can have many terminals. Start with the route suffix for a useful short name.
      const short = (address: string) => address.split("/").at(-1)!;
      let prefix = short(fp).slice(0, 4);
      while (prefix.length < short(fp).length && [...others].some((other) => short(other).startsWith(prefix))) {
        prefix = short(fp).slice(0, prefix.length + 1);
      }
      name = [...others].some((other) => short(other) === prefix) ? fp : prefix;
    }
    const created = await this.telegram.send(conversation(this.config.owner.chat), { method: "createForumTopic", name }) as Json;
    const conv = conversation(this.config.owner.chat, created.message_thread_id);
    this.record({ bind: conv, fp, scope: "owner", group: endpoint.group, owned: false });
    this.noteTopicName(conv, name);
    return this.bindingOfFp.get(`owner:${fp}`)!;
  }

  private async sendWithHtmlFallback(target: Conversation, request: Json, raw: boolean): Promise<any> {
    try {
      return await this.telegram.send(target, request, { raw });
    } catch (error) {
      if (request.parse_mode !== "HTML" || !isEntityParseError(error)) throw error;
      const plain = { ...request };
      delete plain.parse_mode;
      return this.telegram.send(target, plain, { raw });
    }
  }

  private async fromLmk(scope: Scope, event: Json, log?: string): Promise<void> {
    const endpoint = this.endpoints[scope]!;
    if (event.type !== "message") {
      if (scope === "owner") {
        const chat = conversation(this.config.owner.chat);
        for (const text of JSON.stringify(event).match(/[^]{1,4096}/gu) ?? []) {
          await this.telegram.send(chat, { method: "sendMessage", text });
        }
      }
      return;
    }
    const { id, from, attachment } = event;
    try {
      let content: string = event.content ?? "";
      if (event.truncated && log && existsSync(log)) {
        for (const line of newestLines(log)) {
          if (!line.includes(id)) continue;
          try {
            const item = JSON.parse(line);
            if (item.type === "message" && item.id === id && (!event.group || item.group === event.group)) {
              content = item.content;
              break;
            }
          } catch {
            // Ignore malformed log entries, as for unrelated messages.
          }
        }
      }

      const binding = this.bindingOfFp.get(`${scope}:${from}`);
      if (binding) {
        binding.lastActiveMs = Date.now();
        if (binding.owned && !binding.resumeId && binding.launchId) this.maybeDiscoverResumeId(binding);
        if (event.reply_to && !this.tgByLmk.has(`${scope}:${event.reply_to}`)) {
          await this.queues.get(conversationKey(binding.conv));
        }
      }
      if (scope === "local" && !binding) {
        throw new Error(`Unbound local sender ${from} cannot send to Telegram`);
      }
      const allowedChat = binding ? binding.conv.chat_id : this.config.owner.chat;
      const replyEntry = event.reply_to ? this.tgByLmk.get(`${scope}:${event.reply_to}`) : undefined;
      const replyParams = replyEntry && replyEntry.chat === allowedChat
        ? { message_id: replyEntry.tg, allow_sending_without_reply: true }
        : undefined;

      // A replacement belongs to the whole response, including later chunks and media.
      let topic = binding;
      let replaced = false;
      const sendToTopic = async (send: (target: Conversation) => Promise<any>, override?: Conversation) => {
        if (override) return { target: override, result: await send(override) };
        topic ??= await this.createOwnerTopic(from);
        try {
          return { target: topic.conv, result: await send(topic.conv) };
        } catch (error) {
          if (scope !== "owner" || replaced || !(error instanceof Error) || !/message thread not found/.test(error.message)) throw error;
          // A concurrent reset or rebind must win over this failed request.
          if (topic.owned || this.bindingOfFp.get(`${scope}:${from}`) !== topic) throw error;
          replaced = true;
          this.record({ unbind: topic.conv });
          topic = await this.createOwnerTopic(from);
          return { target: topic.conv, result: await send(topic.conv) };
        }
      };

      if (content.startsWith("tg: ")) {
        const parsed = JSON.parse(content.slice(4)) as Json;
        if (typeof parsed?.method !== "string" || !/^[A-Za-z0-9_]+$/.test(parsed.method) || POLLING_METHODS.has(parsed.method)) {
          throw new Error("invalid Bot API call");
        }
        if ("chat_id" in parsed && parsed.chat_id !== allowedChat) {
          throw new Error(`chat_id ${parsed.chat_id} is outside bound chat ${allowedChat}`);
        }
        const request = applyAttachRefs(parsed, attachment);
        const explicitThread = "message_thread_id" in request;
        if (request.message_thread_id === null) delete request.message_thread_id;
        if (replyParams) request.reply_parameters ??= replyParams;

        const override = explicitThread
          ? conversation(allowedChat, typeof request.message_thread_id === "number" ? request.message_thread_id : undefined)
          : undefined;
        const { target, result } = await sendToTopic((conv) => this.telegram.send(conv, request, { raw: true }), override);
        if (clearsTelegramTyping(request.method)) this.noteOutboundTypingClear(target);
        if (request.method === "editForumTopic" && typeof request.name === "string" && target.message_thread_id !== undefined) {
          this.noteTopicName(target, request.name);
        } else if (request.method === "createForumTopic" && typeof request.name === "string" && typeof result?.message_thread_id === "number") {
          this.noteTopicName(conversation(allowedChat, result.message_thread_id), request.name);
        }

        const foreignTopic = explicitThread && (!binding || (request.message_thread_id ?? 0) !== (binding.conv.message_thread_id ?? 0));
        if (!foreignTopic) this.recordTelegramResult(allowedChat, scope, id, from, result);

        const replyText = JSON.stringify({ request: id, result });
        if (request.method === "getFile" && result?.file_path) {
          const temp = await mkdtemp(path.join(tmpdir(), "tg-bot3-lmk-"));
          try {
            const name = path.basename(result.file_path);
            const file = path.join(temp, name && name !== "." && name !== ".." ? name : "file");
            await writeFile(file, await this.telegram.downloadFile(result.file_path, this.abort.signal));
            await endpoint.call(["send", "--reply-to", id, "--to", from, "--attach", file], replyText);
          } finally {
            await rm(temp, { recursive: true });
          }
        } else {
          await endpoint.call(["send", "--reply-to", id, "--to", from], replyText);
        }
        return;
      }

      // Ordinary text / media send (HTML default with plain-text entity-parse fallback, silent on success).
      const sendOrdinary = async (req: Json, raw = false) => {
        const withReply = replyParams ? { reply_parameters: replyParams, ...req } : req;
        const { target, result } = await sendToTopic((conv) => this.sendWithHtmlFallback(conv, withReply, raw));
        this.noteOutboundTypingClear(target);
        return result;
      };

      const trimmed = content.trim();
      if (attachment) {
        const useCaption = Boolean(trimmed) && trimmed.length <= 1024;
        if (trimmed && !useCaption) {
          for (const chunk of splitHtml(content)) {
            if (!/\S/.test(chunk)) continue;
            const res = await sendOrdinary({ method: "sendMessage", text: chunk, parse_mode: "HTML" });
            this.recordTelegramResult(allowedChat, scope, id, from, res);
          }
        }
        const spec = mediaSpecFor(attachment.name);
        const buildMediaReq = (method: string, field: string): Json => ({
          method,
          [field]: new InputFile(attachment.path, attachment.name),
          ...(useCaption ? { caption: trimmed, parse_mode: "HTML" } : {}),
        });
        let res: any;
        try {
          res = await sendOrdinary(buildMediaReq(spec.method, spec.field), true);
        } catch (error) {
          if (!spec.fallbackDoc) throw error;
          res = await sendOrdinary(buildMediaReq("sendDocument", "document"), true);
        }
        this.recordTelegramResult(allowedChat, scope, id, from, res);
      } else {
        const chunks = splitHtml(content).filter((text) => /\S/.test(text));
        if (!chunks.length) chunks.push(content);
        for (const text of chunks) {
          const res = await sendOrdinary({ method: "sendMessage", text, parse_mode: "HTML" });
          this.recordTelegramResult(allowedChat, scope, id, from, res);
        }
      }
    } catch (error) {
      await endpoint.call(["send", "--reply-to", id, "--to", from], String(error)).catch((err) => this.report(err));
    }
  }

  private recordTelegramResult(chat: number, scope: Scope, lmkId: string, fp: string, result: any): void {
    for (const item of Array.isArray(result) ? result : [result]) {
      if (item?.message_id && (item.chat?.id ?? chat) === chat) {
        this.record({ chat, tg: item.message_id, lmk: lmkId, scope, fp });
        if (item.poll?.id) this.record({ chat, poll: item.poll.id, lmk: lmkId, scope, fp });
      }
    }
  }

  private report(error: unknown): void {
    if (!this.abort.signal.aborted) console.error("tg-bot3 bridge error:", (error as Error).message ?? error);
  }

  private record(entry: Json): void {
    appendFileSync(this.statePath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    this.apply(entry);
  }

  private apply(entry: Json): void {
    if ("pending" in entry) {
      this.pending.set(entry.pending.seq, entry.pending);
      return;
    }
    if ("delivered" in entry) {
      this.pending.delete(entry.delivered);
      return;
    }
    if ("unbind" in entry) {
      const key = conversationKey(entry.unbind);
      this.stopTyping(key);
      this.typingNextAt.delete(key);
      const prev = this.bindingOfConv.get(key);
      if (prev) {
        this.bindingOfConv.delete(key);
        const fpKey = `${prev.scope}:${prev.fp}`;
        if (this.bindingOfFp.get(fpKey) === prev) this.bindingOfFp.delete(fpKey);
      }
      return;
    }
    if ("reaped" in entry) {
      const key = conversationKey(entry.reaped);
      const prev = this.bindingOfConv.get(key);
      if (prev && (!entry.hc || prev.hc === entry.hc)) prev.hc = undefined;
      this.syncTypingForConv(key);
      return;
    }
    if ("topicName" in entry) {
      const key = conversationKey(entry.topicName);
      const name = normalizeTopicName(entry.name);
      if (name) this.topicNameOfConv.set(key, name);
      else this.topicNameOfConv.delete(key);
      return;
    }
    if ("nextHarness" in entry) {
      const key = conversationKey(entry.nextHarness);
      if (typeof entry.harness === "string" && entry.harness) this.pendingHarness.set(key, entry.harness);
      else this.pendingHarness.delete(key);
      return;
    }
    if ("resume" in entry) {
      const key = conversationKey(entry.resume);
      const prev = this.bindingOfConv.get(key);
      if (prev && (!entry.fp || prev.fp === entry.fp) && typeof entry.resumeId === "string") {
        prev.resumeId = entry.resumeId;
        prev.launchId = undefined;
        prev.launchedAtMs = undefined;
      }
      return;
    }
    if ("bind" in entry) {
      const conv: Conversation = entry.bind;
      const scope: Scope = entry.scope ?? "owner";
      const key = conversationKey(conv);
      const prev = this.bindingOfConv.get(key);
      if (prev) {
        const oldFpKey = `${prev.scope}:${prev.fp}`;
        if (this.bindingOfFp.get(oldFpKey) === prev) this.bindingOfFp.delete(oldFpKey);
      }
      const owned = Boolean(entry.owned);
      let harness: string | undefined = typeof entry.harness === "string" ? entry.harness : undefined;
      let resumeId: string | undefined = typeof entry.resumeId === "string" ? entry.resumeId : undefined;
      if (!harness && typeof entry.conversationId === "string") {
        harness = "agy";
        resumeId ??= entry.conversationId;
      } else if (!harness && typeof entry.sessionId === "string") {
        harness = "pi";
        resumeId ??= entry.sessionId;
      } else if (!harness && owned) {
        harness = this.defaultHarness;
      }
      const binding: Binding = {
        conv,
        fp: entry.fp,
        scope,
        group: typeof entry.group === "string" ? entry.group : undefined,
        owned,
        harness,
        resumeId,
        launchId: typeof entry.launchId === "string" ? entry.launchId : undefined,
        launchedAtMs: typeof entry.launchedAtMs === "number" ? entry.launchedAtMs : undefined,
        hc: entry.hc,
        lastActiveMs: Date.now(),
      };
      this.bindingOfConv.set(key, binding);
      this.bindingOfFp.set(`${scope}:${entry.fp}`, binding);
      if (owned) {
        this.ownedConvByFp.set(`${scope}:${entry.fp}`, conv);
        this.pendingHarness.delete(key);
      }
      this.syncTypingForConv(key);
      return;
    }
    // Legacy entries from pre-unification lmk-state.jsonl:
    if ("poll" in entry) {
      const poll: PollEntry = {
        chat: entry.chat ?? this.config.owner.chat,
        poll: entry.poll,
        lmk: entry.lmk,
        scope: entry.scope ?? "owner",
        fp: entry.fp,
      };
      this.pollOf.set(poll.poll, poll);
      return;
    }
    if ("topic" in entry) {
      const conv = conversation(entry.chat ?? this.config.owner.chat, entry.topic);
      const scope: Scope = entry.scope ?? "owner";
      const binding: Binding = { conv, fp: entry.fp, scope, owned: false, lastActiveMs: Date.now() };
      this.bindingOfConv.set(conversationKey(conv), binding);
      this.bindingOfFp.set(`${scope}:${entry.fp}`, binding);
      return;
    }
    if ("tg" in entry) {
      const msg: MsgEntry = {
        chat: entry.chat ?? this.config.owner.chat,
        tg: entry.tg,
        lmk: entry.lmk,
        scope: entry.scope ?? "owner",
        ...(entry.fp ? { fp: entry.fp } : {}),
      };
      this.msgByTg.set(`${msg.chat}:${msg.tg}`, msg);
      if (!msg.fp) this.tgByLmk.set(`${msg.scope}:${msg.lmk}`, { chat: msg.chat, tg: msg.tg });
    }
  }
}
