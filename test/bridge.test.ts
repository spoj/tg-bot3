import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { GrammyError, InputFile } from "grammy";
import { Bridge, formatWhereLabel, splitHtml } from "../src/bridge.ts";
import type { CodexThreadNamer } from "../src/codex.ts";
import type { HarnessConfigMap } from "../src/harnesses.ts";
import type {
  DeliverMode,
  HcClient,
  HcEventSubscription,
  HcTerminal,
  HcWatchEvent,
  HcWatchOptions,
  SpawnSpec,
} from "../src/hc.ts";
import { completeEvent } from "../src/lmk.ts";
import { Telegram } from "../src/telegram.ts";
import { Timeline } from "../src/timeline.ts";

const OWNER_CHAT = 10;
const OWNER_USER = 10;
const DAISY_CHAT = 20;
const GROUP_CHAT = -100;
const REMOTE_FP = "aaaa1";

const user = (id: number) => ({ id, is_bot: false, first_name: "U" });
const chat = (id: number) => id > 0 ? { id, type: "private", first_name: "U" } : { id, type: "supergroup", title: "G", is_forum: true };

class FakeHc implements HcClient {
  spawns: Array<{ addr: string; spec: SpawnSpec; fp: string; promptContent?: string; promptMode?: number }> = [];
  terminals = new Map<string, HcTerminal>();
  reapable = new Set<string>();
  killed: string[] = [];
  keyCalls: string[][] = [];
  async keys(address: string, keys: string[]): Promise<void> {
    this.keyCalls.push(keys);
    this.terminals.get(address)!.title = keys.slice(8, -1).map(k => k === "space" ? " " : k).join("");
  }
  labelCalls: Array<{ address: string; labels: Record<string, string> }> = [];
  compactListLive = false;
  nextFp?: (spec: SpawnSpec, n: number) => string;
  nextReceipt?: (spec: SpawnSpec, n: number) => object;
  onSpawn?: (spec: SpawnSpec, n: number, addr: string) => void;
  watchers = new Set<{ labels?: Record<string, string>; onEvent: (ev: HcWatchEvent) => void; closed: boolean }>();
  watchClosedCount = 0;

  private matches(term: HcTerminal, labels?: Record<string, string>): boolean {
    if (!labels) return true;
    for (const [k, v] of Object.entries(labels)) {
      if (term.labels?.[k] !== v) return false;
    }
    return true;
  }

  addTerminal(term: HcTerminal): void {
    const copy: HcTerminal = {
      ...term,
      status: term.status ? { ...term.status } : null,
      labels: term.labels ? { ...term.labels } : undefined,
      where: term.where ?? term.labels?.where,
    };
    this.terminals.set(copy.address, copy);
    for (const w of this.watchers) {
      if (!w.closed && this.matches(copy, w.labels)) {
        w.onEvent({ type: "created", terminal: { ...copy, labels: copy.labels ? { ...copy.labels } : undefined } });
      }
    }
  }

  setStatus(address: string, state: string | null): void {
    const term = this.terminals.get(address);
    if (!term) return;
    term.status = state ? { state } : null;
    for (const w of this.watchers) {
      if (!w.closed && this.matches(term, w.labels)) {
        w.onEvent({ type: "status", address, status: term.status ? { ...term.status } : null });
      }
    }
  }

  setLabels(address: string, labels: Record<string, string>): void {
    const term = this.terminals.get(address);
    if (!term) return;
    term.labels = { ...labels };
    term.where = labels.where;
    for (const w of this.watchers) {
      if (!w.closed && this.matches(term, w.labels)) {
        w.onEvent({ type: "labels", address, labels: { ...labels } });
      }
    }
  }

  async label(address: string, labels: Record<string, string>): Promise<void> {
    this.labelCalls.push({ address, labels: { ...labels } });
    const term = this.terminals.get(address);
    if (!term) return;
    const next = { ...(term.labels ?? {}) };
    for (const [k, v] of Object.entries(labels)) {
      if (v === "") delete next[k];
      else next[k] = v;
    }
    this.setLabels(address, next);
  }

  emitEvent(event: HcWatchEvent): void {
    for (const w of this.watchers) {
      if (!w.closed) w.onEvent(event);
    }
  }

  async spawn(spec: SpawnSpec): Promise<string> {
    const n = this.spawns.length + 1;
    const addr = `t${n}`;
    const fp = this.nextFp ? this.nextFp(spec, n) : (spec.session ?? `spawn${n}`);
    const promptFile = spec.env?.AGY_PROMPT_FILE;
    const promptContent = promptFile && existsSync(promptFile) ? readFileSync(promptFile, "utf8") : undefined;
    const promptMode = promptFile && existsSync(promptFile) ? statSync(promptFile).mode & 0o777 : undefined;
    this.spawns.push({ addr, spec, fp, promptContent, promptMode });
    const term: HcTerminal = {
      address: addr,
      state: "live",
      name: spec.name ?? null,
      where: spec.labels.where,
      status: { state: "idle" },
      labels: { ...spec.labels },
    };
    this.terminals.set(addr, term);
    for (const w of this.watchers) {
      if (!w.closed && this.matches(term, w.labels)) {
        w.onEvent({ type: "created", terminal: { ...term, labels: { ...term.labels! } } });
      }
    }
    this.onSpawn?.(spec, n, addr);
    if (spec.readyFile) {
      mkdirSync(path.dirname(spec.readyFile), { recursive: true });
      const groups = spec.join.split(",").filter(Boolean);
      const receipt = this.nextReceipt ? this.nextReceipt(spec, n) : { fp, groups, warnings: [] };
      writeFileSync(spec.readyFile, JSON.stringify(receipt) + "\n");
    }
    return addr;
  }

  async get(address: string): Promise<HcTerminal | null> {
    return this.terminals.get(address) ?? null;
  }

  async listLive(labels?: Record<string, string>): Promise<HcTerminal[]> {
    return [...this.terminals.values()]
      .filter((t) => t.state === "live" && this.matches(t, labels))
      .map((t) => this.compactListLive
        ? {
            address: t.address,
            state: t.state,
            name: t.name ?? null,
            where: t.where ?? t.labels?.where,
            status: t.status ? { ...t.status } : null,
          }
        : {
            ...t,
            where: t.where ?? t.labels?.where,
            labels: t.labels ? { ...t.labels } : undefined,
            status: t.status ? { ...t.status } : null,
          });
  }

  watchEvents(
    labels: Record<string, string> | undefined,
    onEvent: (event: HcWatchEvent) => void,
    options?: HcWatchOptions,
  ): HcEventSubscription {
    const entry = { labels, onEvent, closed: false };
    this.watchers.add(entry);
    const snapshot = [...this.terminals.values()]
      .filter((t) => this.matches(t, labels))
      .map((t) => ({
        ...t,
        where: t.where ?? t.labels?.where,
        labels: t.labels ? { ...t.labels } : undefined,
        status: t.status ? { ...t.status } : null,
      }));
    queueMicrotask(() => {
      if (!entry.closed && !options?.signal?.aborted) {
        onEvent({ type: "snapshot", terminals: snapshot });
      }
    });
    const close = () => {
      if (entry.closed) return;
      entry.closed = true;
      this.watchers.delete(entry);
      this.watchClosedCount += 1;
    };
    options?.signal?.addEventListener("abort", close, { once: true });
    return { close };
  }

  async isReapable(address: string): Promise<boolean> {
    return this.reapable.has(address);
  }

  async killAndRemove(address: string): Promise<void> {
    const term = this.terminals.get(address);
    this.killed.push(address);
    this.terminals.delete(address);
    this.reapable.delete(address);
    if (term) {
      for (const w of this.watchers) {
        if (!w.closed && this.matches(term, w.labels)) {
          w.onEvent({ type: "ended", address });
        }
      }
    }
  }
}

type SetupOptions = {
  ownerChat?: number;
  dir?: string;
  entries?: object[];
  agentsMd?: string;
  harness?: string;
  harnesses?: HarnessConfigMap;
  agy?: string;
  deliver?: DeliverMode;
  agyBrainDir?: string;
  codexSessionsDir?: string;
  nameCodexThread?: CodexThreadNamer;
  apiHook?: (method: string, params: any) => any;
  idleMs?: number;
  unbindIdleMs?: number;
  idleCommand?: string[];
  typingDelayMs?: number;
  typingIntervalMs?: number;
  typingPostSendDelayMs?: number;
  sendRetryMs?: number;
  initialTerminals?: HcTerminal[];
  hc?: HcClient;
};

function setup(t: TestContext, opts: SetupOptions = {}) {
  const ownsDir = !opts.dir;
  const dir = opts.dir ?? mkdtempSync(path.join(tmpdir(), "tg-bot3-bridge-"));
  const state = (file: string) => path.join(dir, file);
  const read = (file: string): any[] => existsSync(state(file))
    ? readFileSync(state(file), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : [];
  if (!existsSync(state("allowed.json"))) {
    writeFileSync(state("allowed.json"), JSON.stringify([OWNER_USER, DAISY_CHAT, GROUP_CHAT]));
  }
  if (!existsSync(state("owner-events.jsonl"))) writeFileSync(state("owner-events.jsonl"), "");
  if (!existsSync(state("local-events.jsonl"))) writeFileSync(state("local-events.jsonl"), "");
  if (opts.agentsMd !== undefined) writeFileSync(state("AGENTS.md"), opts.agentsMd);
  if (opts.entries?.length) writeFileSync(state("lmk-state.jsonl"), opts.entries.map((e) => JSON.stringify(e) + "\n").join(""));

  const timeline = new Timeline(state("timeline.jsonl"));
  const hc = new FakeHc();
  for (const term of opts.initialTerminals ?? []) hc.terminals.set(term.address, term);
  const hcClient: HcClient = opts.hc ?? hc;
  let bridge!: Bridge;
  const telegram = new Telegram({
    token: "1:x",
    timeline,
    allowedPath: state("allowed.json"),
    attachmentsDir: state("attachments"),
    canReset: (target, actor) => bridge.acceptsSender(target, actor, true),
    onNew: (target, harness) => bridge.resetConversation(target, harness),
    pollConversation: (id) => bridge.pollConversation(id),
  });
  telegram.bot.botInfo = { id: 1, is_bot: true, first_name: "Bot", username: "the_bot" } as any;

  const requests: Array<[string, any]> = [];
  let messageId = 50;
  telegram.bot.api.config.use(async (_prev, method, params) => {
    if (method === "getChatAdministrators") return { ok: true, result: [{ status: "creator", user: user(OWNER_USER) }] } as any;
    requests.push([method, params]);
    if (opts.apiHook) {
      const hookRes = opts.apiHook(method, params);
      if (hookRes !== undefined) return hookRes;
    }
    const result = method === "createForumTopic" ? { message_thread_id: 9 }
      : method === "getFile" ? { file_path: "docs/bytes.txt" }
      : method === "answerCallbackQuery" ? true
      : { message_id: messageId++ };
    return { ok: true, result } as any;
  });

  bridge = new Bridge(
    {
      letmeknow: `"${path.join(import.meta.dirname, "fake-letmeknow.mjs")}" --home "${dir}"`,
      owner: { session: "owner", group: "G_OWNER", chat: opts.ownerChat ?? OWNER_CHAT, user: OWNER_USER },
      local: { session: "local", group: "G_LOCAL" },
      cwd: dir,
      harness: opts.harness,
      harnesses: opts.harnesses,
      agy: opts.agy,
      deliver: opts.deliver,
      botLabel: "test",
      idleMs: opts.idleMs ?? 1_000,
      unbindIdleMs: opts.unbindIdleMs,
      idleCommand: opts.idleCommand,
      idleCommandDelayMs: 30,
      reapIntervalMs: 0,
      readyTimeoutMs: 5_000,
      sendRetryMs: opts.sendRetryMs,
      typingDelayMs: opts.typingDelayMs ?? 0,
      typingIntervalMs: opts.typingIntervalMs ?? 0,
      typingPostSendDelayMs: opts.typingPostSendDelayMs,
      agyBrainDir: opts.agyBrainDir ?? path.join(dir, "brain"),
      codexSessionsDir: opts.codexSessionsDir ?? path.join(dir, "codex-sessions"),
      nameCodexThread: opts.nameCodexThread,
    },
    dir,
    telegram,
    hcClient,
  );
  timeline.subscribe((record) => bridge.handleRecord(record));
  t.after(async () => {
    await bridge.stop();
    if (ownsDir) rmSync(dir, { force: true, recursive: true });
  });
  bridge.start();

  const lmkEvent = (scope: "owner" | "local", id: string, from: string, fields: object) =>
    appendFileSync(state(`${scope}-events.jsonl`), JSON.stringify({ type: "message", id, from, ...fields }) + "\n");
  const attachment = (name: string, contents: string) => {
    writeFileSync(state(name), contents);
    return { name, path: state(name) };
  };
  const wait = async (file: string, count: number) => {
    for (let i = 0; i < 250; i++) {
      const rows = read(file);
      if (rows.length >= count) return rows;
      await sleep(10);
    }
    assert.fail(`Timed out waiting for ${count} entries in ${file}: ${JSON.stringify(read(file))}`);
  };
  const waitReq = async (count: number) => {
    for (let i = 0; i < 250; i++) {
      if (requests.length >= count) return requests;
      await sleep(10);
    }
    assert.fail(`Timed out waiting for ${count} Telegram requests: ${JSON.stringify(requests)}`);
  };

  return { dir, state, read, timeline, telegram, bridge, hc, requests, lmkEvent, attachment, wait, waitReq };
}

test("ordinary text defaults to HTML, falls back to plain text only on entity parse error, and stays silent on success", async (t) => {
  let parseFailOnce = true;
  const { lmkEvent, waitReq, read, requests, state } = setup(t, {
    apiHook: (method, params) => {
      if (method === "sendMessage" && params.parse_mode === "HTML" && params.text === "a < b" && parseFailOnce) {
        parseFailOnce = false;
        throw new GrammyError("parse", { ok: false, error_code: 400, description: "Bad Request: can't parse entities" } as any, method, params);
      }
      return undefined;
    },
  });
  lmkEvent("owner", "m1", REMOTE_FP, { content: "<b>hi</b>" });
  lmkEvent("owner", "m2", REMOTE_FP, { content: "a < b" });
  await waitReq(4);
  assert.deepEqual(requests[0], ["createForumTopic", { chat_id: OWNER_CHAT, name: "aaaa1" }]);
  assert.deepEqual(requests[1], ["sendMessage", { chat_id: OWNER_CHAT, message_thread_id: 9, text: "<b>hi</b>", parse_mode: "HTML" }]);
  assert.deepEqual(requests[2], ["sendMessage", { chat_id: OWNER_CHAT, message_thread_id: 9, text: "a < b", parse_mode: "HTML" }]);
  assert.deepEqual(requests[3], ["sendMessage", { chat_id: OWNER_CHAT, message_thread_id: 9, text: "a < b" }]);
  await sleep(50);
  assert.equal(read("owner-calls.jsonl").length, 0);
  assert.equal(statSync(state("lmk-state.jsonl")).mode & 0o777, 0o600);
});

test("plain --attach selects media method (including .ogg/.oga -> sendVoice, .json -> sendDocument) and uses short text as HTML caption", async (t) => {
  const { lmkEvent, attachment, waitReq, requests } = setup(t, {
    entries: [{ topic: 9, fp: REMOTE_FP }],
  });
  lmkEvent("owner", "a1", REMOTE_FP, { content: "<b>chart</b>", attachment: attachment("chart.png", "PNG") });
  lmkEvent("owner", "a2", REMOTE_FP, { content: "", attachment: attachment("note.ogg", "OGG") });
  lmkEvent("owner", "a3", REMOTE_FP, { content: "", attachment: attachment("voice.oga", "OGA") });
  lmkEvent("owner", "a4", REMOTE_FP, { content: "config", attachment: attachment("data.json", '{"method":"getUpdates"}') });
  await waitReq(4);
  assert.equal(requests[0]![0], "sendPhoto");
  assert.equal(requests[0]![1].caption, "<b>chart</b>");
  assert.equal(requests[0]![1].parse_mode, "HTML");
  assert.ok(requests[0]![1].photo instanceof InputFile);
  assert.equal(requests[1]![0], "sendVoice");
  assert.ok(requests[1]![1].voice instanceof InputFile);
  assert.equal(requests[2]![0], "sendVoice");
  assert.ok(requests[2]![1].voice instanceof InputFile);
  assert.equal(requests[3]![0], "sendDocument");
  assert.equal(requests[3]![1].caption, "config");
  assert.ok(requests[3]![1].document instanceof InputFile);
  assert.equal(requests[3]![1].document.filename, "data.json");
});

test("explicit 'tg: ' Bot API calls support attach://, block cross-chat overrides, protect foreign topic bindings, and return correlated replies", async (t) => {
  const { lmkEvent, attachment, wait, requests } = setup(t, {
    entries: [{ topic: 9, fp: REMOTE_FP }],
  });
  t.mock.method(globalThis, "fetch", async () => new Response("TG bytes"));
  lmkEvent("owner", "c1", REMOTE_FP, {
    content: 'tg: {"method":"sendDocument","document":"attach://file","caption":"quiet","disable_notification":true}',
    attachment: attachment("rep.pdf", "PDF"),
  });
  lmkEvent("owner", "c2", REMOTE_FP, {
    content: `tg: {"method":"sendMessage","chat_id":${DAISY_CHAT},"text":"sneaky"}`,
  });
  lmkEvent("owner", "c3", REMOTE_FP, {
    content: 'tg: {"method":"sendMessage","message_thread_id":31,"text":"other topic"}',
  });
  lmkEvent("owner", "c4", REMOTE_FP, {
    content: 'tg: {"method":"getFile","file_id":"f","message_thread_id":null}',
  });
  const calls = await wait("owner-calls.jsonl", 4);
  assert.equal(requests.length, 3);
  assert.equal(requests[0]![0], "sendDocument");
  assert.equal(requests[0]![1].chat_id, OWNER_CHAT);
  assert.equal(requests[0]![1].message_thread_id, 9);
  assert.ok(requests[0]![1].document instanceof InputFile);
  assert.equal(requests[0]![1].document.filename, "rep.pdf");
  assert.equal(requests[1]![0], "sendMessage");
  assert.equal(requests[1]![1].message_thread_id, 31);
  assert.equal(requests[2]![0], "getFile");
  assert.equal(JSON.parse(calls[0].body).request, "c1");
  assert.match(calls[1].body, /outside bound chat/);
  assert.equal(JSON.parse(calls[2].body).request, "c3");
  assert.equal(calls[3].name, "bytes.txt");
  assert.equal(calls[3].file, "TG bytes");
});

test("multi-chat isolation: owner spawns in G_OWNER, Daisy spawns in G_LOCAL, bursts serialize into one spawn, and prompt files persist", async (t) => {
  const { telegram, hc, wait, lmkEvent, waitReq, requests, state } = setup(t, {
    agentsMd: "# Custom Bot Rules\nBe brief.\n",
  });
  await Promise.all([
    telegram.bot.handleUpdate({ update_id: 1, message: { message_id: 101, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 77, text: "first" } } as any),
    telegram.bot.handleUpdate({ update_id: 2, message: { message_id: 102, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 77, text: "second" } } as any),
  ]);
  const ownerCalls = await wait("owner-calls.jsonl", 2);
  assert.equal(hc.spawns.length, 1);
  const s0 = hc.spawns[0]!;
  assert.equal(s0.spec.join, "G_OWNER");
  assert.equal(s0.spec.lmkHome, path.dirname(state("test")));
  assert.equal(s0.spec.deliver, "always");
  assert.equal(s0.spec.labels.harness, "agy");
  assert.equal(s0.spec.argv[0], "agy");
  assert.equal(s0.spec.argv[1], "--dangerously-skip-permissions");
  assert.equal(s0.spec.argv[2], "-i");
  assert.doesNotMatch(s0.spec.argv[3]!, /agy-letmeknow/);
  assert.match(s0.spec.argv[3]!, /lmk send --to owner -/);
  const expectedPromptPath = state(path.join("prompts", `${OWNER_CHAT}_77.md`));
  assert.equal(s0.spec.env?.AGY_PROMPT_FILE, expectedPromptPath);
  assert.equal(s0.promptMode, 0o600);
  assert.match(s0.promptContent!, /You are the agent for Telegram chat_id 10, message_thread_id 77/);
  assert.match(s0.promptContent!, /lmk send --to owner -/);
  assert.match(s0.promptContent!, /lmk send --to owner --attach \/abs\/path -/);
  assert.doesNotMatch(s0.promptContent!, /agy-letmeknow/);
  assert.match(s0.promptContent!, /# Custom Bot Rules\nBe brief\./);
  // Ready file is cleaned up, while persistent prompt file stays intact (no race with harness boot).
  assert.equal(existsSync(s0.spec.readyFile), false);
  assert.equal(existsSync(expectedPromptPath), true);
  assert.equal(statSync(expectedPromptPath).mode & 0o777, 0o600);
  assert.deepEqual(ownerCalls.map((c) => JSON.parse(c.body).message.text), ["first", "second"]);

  await telegram.bot.handleUpdate({
    update_id: 3,
    message: { message_id: 201, date: 0, chat: chat(DAISY_CHAT), from: user(DAISY_CHAT), is_topic_message: true, message_thread_id: 3836, text: "hi from daisy" },
  } as any);
  const localCalls = await wait("local-calls.jsonl", 1);
  assert.equal(hc.spawns.length, 2);
  assert.equal(hc.spawns[1]!.spec.join, "G_LOCAL");
  assert.match(hc.spawns[1]!.promptContent!, /lmk send --to local -/);
  assert.equal(JSON.parse(localCalls[0].body).message.text, "hi from daisy");

  // Daisy's agent replies over local endpoint -> routes strictly to Daisy's chat/topic.
  lmkEvent("local", "d1", hc.spawns[1]!.fp, { content: "<b>你好 Daisy</b>" });
  await waitReq(1);
  assert.deepEqual(requests[0], ["sendMessage", { chat_id: DAISY_CHAT, message_thread_id: 3836, text: "<b>你好 Daisy</b>", parse_mode: "HTML" }]);

  // Unbound sender on local endpoint is rejected.
  lmkEvent("local", "rogue", "unknownfp", { content: "hello" });
  const localAfter = await wait("local-calls.jsonl", 2);
  assert.match(localAfter[1].body, /Unbound local sender/);
});

test("all 4 harness presets via /new <harness>, savedFp reuse on resume, discovery for agy/codex, and /new persistence across restart", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "tg-bot3-harnesses-"));
  const brainDir = path.join(dir, "brain");
  const codexDir = path.join(dir, "codex-sessions");

  let env1: ReturnType<typeof setup> | undefined;
  let env2: ReturnType<typeof setup> | undefined;
  t.after(async () => {
    await env1?.bridge.stop();
    await env2?.bridge.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  env1 = setup(t, { dir, agyBrainDir: brainDir, codexSessionsDir: codexDir });

  // 1. Default agy in topic 100 -> simulate AGY creating transcript with marker -> reapIdle discovers resumeId -> resume reuses resumeId AND savedFp.
  const agyUuid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  env1.hc.onSpawn = (spec) => {
    if (spec.labels.harness === "agy" && !spec.argv.includes("--conversation")) {
      const m = spec.argv[spec.argv.indexOf("-i") + 1]!.match(/tg-bot3-run:[0-9a-f-]+/);
      if (m) {
        const logDir = path.join(brainDir, agyUuid, ".system_generated", "logs");
        mkdirSync(logDir, { recursive: true });
        writeFileSync(path.join(logDir, "transcript.jsonl"), JSON.stringify({ content: m[0] }) + "\n");
      }
    }
  };
  await env1.telegram.bot.handleUpdate({
    update_id: 1,
    message: { message_id: 1001, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 100, text: "start agy" },
  } as any);
  await env1.wait("owner-calls.jsonl", 1);
  const agyFp = env1.hc.spawns[0]!.fp;
  assert.equal(env1.hc.spawns[0]!.spec.session, undefined);

  env1.hc.reapable.add("t1");
  await env1.bridge.reapIdle(Date.now() + 2_000);
  assert.deepEqual(env1.hc.killed, ["t1"]);

  // Next message resumes agy with discovered --conversation AND --session <agyFp>.
  await env1.telegram.bot.handleUpdate({
    update_id: 2,
    message: { message_id: 1002, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 100, text: "resume agy" },
  } as any);
  await env1.wait("owner-calls.jsonl", 2);
  assert.equal(env1.hc.spawns[1]!.spec.session, agyFp);
  assert.equal(env1.hc.spawns[1]!.spec.argv[env1.hc.spawns[1]!.spec.argv.indexOf("--conversation") + 1], agyUuid);

  // Unknown /new harness is rejected WITHOUT killing live terminal t2.
  await env1.telegram.bot.handleUpdate({
    update_id: 3,
    message: { message_id: 1003, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 100, text: "/new unknown", entities: [{ type: "bot_command", offset: 0, length: 4 }] },
  } as any);
  assert.deepEqual(env1.hc.killed, ["t1"]);
  assert.match(env1.requests.at(-1)![1].text, /Unknown harness "unknown"/);
  assert.match(env1.requests.at(-1)![1].text, /agy, pi, codex, claude/);

  // 2. /new pi -> kills t2, pins pi, spawns pi with UUID, reaps, resumes with same UUID AND savedFp.
  await env1.telegram.bot.handleUpdate({
    update_id: 4,
    message: { message_id: 1004, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 100, text: "/new pi", entities: [{ type: "bot_command", offset: 0, length: 4 }] },
  } as any);
  assert.deepEqual(env1.hc.killed, ["t1", "t2"]);

  await env1.telegram.bot.handleUpdate({
    update_id: 5,
    message: { message_id: 1005, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 100, text: "hi pi" },
  } as any);
  await env1.wait("owner-calls.jsonl", 3);
  const piSpawn1 = env1.hc.spawns[2]!;
  assert.equal(piSpawn1.spec.argv[0], "pi");
  assert.equal(piSpawn1.spec.session, undefined);
  const piSessionId = piSpawn1.spec.argv[piSpawn1.spec.argv.indexOf("--session-id") + 1]!;
  assert.equal(piSpawn1.spec.argv[piSpawn1.spec.argv.indexOf("--name") + 1], `tg ${OWNER_CHAT}:100`);

  env1.hc.reapable.add(piSpawn1.addr);
  await env1.bridge.reapIdle(Date.now() + 2_000);
  await env1.telegram.bot.handleUpdate({
    update_id: 6,
    message: { message_id: 1006, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 100, text: "resume pi" },
  } as any);
  await env1.wait("owner-calls.jsonl", 4);
  const piSpawn2 = env1.hc.spawns[3]!;
  assert.equal(piSpawn2.spec.argv[0], "pi");
  assert.equal(piSpawn2.spec.argv[piSpawn2.spec.argv.indexOf("--session-id") + 1], piSessionId);
  assert.equal(piSpawn2.spec.session, piSpawn1.fp);

  // 3. /new claude -> first launch uses --session-id, resume uses --resume with same UUID and savedFp.
  await env1.telegram.bot.handleUpdate({
    update_id: 7,
    message: { message_id: 1007, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 100, text: "/new claude", entities: [{ type: "bot_command", offset: 0, length: 4 }] },
  } as any);
  await env1.telegram.bot.handleUpdate({
    update_id: 8,
    message: { message_id: 1008, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 100, text: "hi claude" },
  } as any);
  await env1.wait("owner-calls.jsonl", 5);
  const claudeSpawn1 = env1.hc.spawns[4]!;
  assert.equal(claudeSpawn1.spec.argv[0], "claude");
  assert.ok(claudeSpawn1.spec.argv.includes("--dangerously-skip-permissions"));
  const claudeSessionId = claudeSpawn1.spec.argv[claudeSpawn1.spec.argv.indexOf("--session-id") + 1]!;

  env1.hc.reapable.add(claudeSpawn1.addr);
  await env1.bridge.reapIdle(Date.now() + 2_000);
  await env1.telegram.bot.handleUpdate({
    update_id: 9,
    message: { message_id: 1009, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 100, text: "resume claude" },
  } as any);
  await env1.wait("owner-calls.jsonl", 6);
  const claudeSpawn2 = env1.hc.spawns[5]!;
  assert.equal(claudeSpawn2.spec.argv[0], "claude");
  assert.equal(claudeSpawn2.spec.argv.includes("--session-id"), false);
  assert.equal(claudeSpawn2.spec.argv[claudeSpawn2.spec.argv.indexOf("--resume") + 1], claudeSessionId);
  assert.equal(claudeSpawn2.spec.session, claudeSpawn1.fp);

  // 4. /new codex persisted across Bridge restart!
  await env1.telegram.bot.handleUpdate({
    update_id: 10,
    message: { message_id: 1010, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 100, text: "/new codex", entities: [{ type: "bot_command", offset: 0, length: 4 }] },
  } as any);
  await env1.bridge.stop();

  // Restart bridge on the same state directory -> pending codex choice survives!
  env2 = setup(t, { dir, agyBrainDir: brainDir, codexSessionsDir: codexDir });
  const codexUuid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  env2.hc.onSpawn = (spec) => {
    if (spec.labels.harness === "codex" && spec.argv[1] !== "resume") {
      const cfg = spec.argv.find((arg) => arg.startsWith("developer_instructions=")) ?? "";
      const m = cfg.match(/tg-bot3-run:[0-9a-f-]+/);
      if (m) {
        const d = new Date();
        const pad = (n: number) => String(n).padStart(2, "0");
        const dayDir = path.join(codexDir, String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
        mkdirSync(dayDir, { recursive: true });
        writeFileSync(
          path.join(dayDir, `rollout-2026-11-24T16-00-00-${codexUuid}.jsonl`),
          JSON.stringify({ type: "session_meta", payload: { id: codexUuid } }) + "\n"
            + JSON.stringify({ type: "response_item", payload: { role: "developer", content: [{ text: m[0] }] } }) + "\n",
        );
      }
    }
  };
  await env2.telegram.bot.handleUpdate({
    update_id: 11,
    message: { message_id: 1011, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 100, text: "hi codex" },
  } as any);
  await env2.wait("owner-calls.jsonl", 7);
  const codexSpawn1 = env2.hc.spawns[0]!;
  assert.equal(codexSpawn1.spec.argv[0], "codex");
  assert.equal(codexSpawn1.spec.argv[1], "--no-daemon");

  env2.hc.reapable.add(codexSpawn1.addr);
  await env2.bridge.reapIdle(Date.now() + 2_000);
  await env2.telegram.bot.handleUpdate({
    update_id: 12,
    message: { message_id: 1012, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 100, text: "resume codex" },
  } as any);
  await env2.wait("owner-calls.jsonl", 8);
  const codexSpawn2 = env2.hc.spawns[1]!;
  assert.equal(codexSpawn2.spec.argv[0], "codex");
  assert.equal(codexSpawn2.spec.argv[1], "resume");
  assert.equal(codexSpawn2.spec.argv.at(-1), codexUuid);
  assert.equal(codexSpawn2.spec.session, codexSpawn1.fp);

  // 5. Plain /new resets back to default harness (agy).
  await env2.telegram.bot.handleUpdate({
    update_id: 13,
    message: { message_id: 1013, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 100, text: "/new", entities: [{ type: "bot_command", offset: 0, length: 4 }] },
  } as any);
  await env2.telegram.bot.handleUpdate({
    update_id: 14,
    message: { message_id: 1014, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 100, text: "back to agy" },
  } as any);
  await env2.wait("owner-calls.jsonl", 9);
  assert.equal(env2.hc.spawns[2]!.spec.argv[0], "agy");
  assert.equal(env2.hc.spawns[2]!.spec.session, undefined);
});

test("legacy conversationId (agy) and sessionId (pi) bindings replay cleanly and resume with savedFp", async (t) => {
  const { telegram, bridge, hc, wait, read } = setup(t, {
    entries: [
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 42 }, fp: "old_agy_fp", scope: "owner", owned: true, conversationId: "legacy-agy-conv", hc: "dead-42" },
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 43 }, fp: "old_pi_fp", scope: "owner", owned: true, sessionId: "legacy-pi-uuid", hc: "dead-43" },
      { chat: OWNER_CHAT, tg: 601, lmk: "old-lmk-601", scope: "owner", fp: "old_pi_fp" },
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 9 }, fp: REMOTE_FP, scope: "owner", owned: false },
      { chat: OWNER_CHAT, poll: "poll-1", lmk: "lmk-poll-1", scope: "owner", fp: REMOTE_FP },
    ],
  });

  // Legacy conversationId -> resumes as agy with --conversation legacy-agy-conv and --session old_agy_fp.
  await telegram.bot.handleUpdate({
    update_id: 1,
    message: { message_id: 701, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 42, text: "hello 42" },
  } as any);
  await wait("owner-calls.jsonl", 1);
  assert.equal(hc.spawns[0]!.spec.argv[0], "agy");
  assert.equal(hc.spawns[0]!.spec.argv[hc.spawns[0]!.spec.argv.indexOf("--conversation") + 1], "legacy-agy-conv");
  assert.equal(hc.spawns[0]!.spec.session, "old_agy_fp");

  // Legacy sessionId -> resumes as pi with --session-id legacy-pi-uuid and --session old_pi_fp.
  await telegram.bot.handleUpdate({
    update_id: 2,
    message: {
      message_id: 702,
      date: 0,
      chat: chat(OWNER_CHAT),
      from: user(OWNER_USER),
      is_topic_message: true,
      message_thread_id: 43,
      reply_to_message: { message_id: 601, date: 0, chat: chat(OWNER_CHAT) },
      text: "reply 43",
    },
  } as any);
  await wait("owner-calls.jsonl", 2);
  assert.equal(hc.spawns[1]!.spec.argv[0], "pi");
  assert.equal(hc.spawns[1]!.spec.argv[hc.spawns[1]!.spec.argv.indexOf("--session-id") + 1], "legacy-pi-uuid");
  assert.equal(hc.spawns[1]!.spec.session, "old_pi_fp");

  const newBinds = read("lmk-state.jsonl").filter((e) => "bind" in e && e.harness);
  assert.deepEqual(
    newBinds.map((b) => ({ harness: b.harness, resumeId: b.resumeId, fp: b.fp })),
    [
      { harness: "agy", resumeId: "legacy-agy-conv", fp: "old_agy_fp" },
      { harness: "pi", resumeId: "legacy-pi-uuid", fp: "old_pi_fp" },
    ],
  );

  // Unowned bindings and poll maps remain intact.
  await telegram.bot.handleUpdate({
    update_id: 3,
    message: { message_id: 703, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 9, text: "to remote" },
  } as any);
  const calls = await wait("owner-calls.jsonl", 3);
  assert.equal(hc.spawns.length, 2);
  assert.ok(calls[2].args.includes(REMOTE_FP));
  assert.deepEqual(bridge.pollConversation("poll-1"), { chat_id: OWNER_CHAT, message_thread_id: 9 });
});

test("originFp rebind edge case: replies to older messages in owned topics route to current/fresh session after fp rotation or /new, while remote originFp stays intact", async (t) => {
  const { telegram, bridge, hc, lmkEvent, wait, waitReq } = setup(t, {
    entries: [
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 9 }, fp: REMOTE_FP, scope: "owner", owned: false },
      { chat: OWNER_CHAT, tg: 900, lmk: "remote-lmk-900", scope: "owner", fp: REMOTE_FP },
    ],
  });

  // 1. Owned topic 50 spawns with fp1 and sends a message (Telegram message_id 50) -> recorded in msgByTg with fp1.
  hc.nextFp = (_spec, n) => `owned_fp_${n}`;
  await telegram.bot.handleUpdate({
    update_id: 1,
    message: { message_id: 501, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 50, text: "init" },
  } as any);
  await wait("owner-calls.jsonl", 1);
  assert.equal(hc.spawns[0]!.fp, "owned_fp_1");

  lmkEvent("owner", "agent-msg-1", "owned_fp_1", { content: "hello from owned_fp_1" });
  await waitReq(1); // receives message_id 50

  // 2. Reap and rotate fp to owned_fp_2 (e.g. after 7-day letmeknow retention expiry).
  hc.reapable.add("t1");
  await bridge.reapIdle(Date.now() + 2_000);
  await telegram.bot.handleUpdate({
    update_id: 2,
    message: { message_id: 502, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 50, text: "wake rotated" },
  } as any);
  const callsAfterRotate = await wait("owner-calls.jsonl", 2);
  assert.equal(hc.spawns[1]!.fp, "owned_fp_2");
  assert.ok(callsAfterRotate[1].args.includes("owned_fp_2"));

  // 3. Reply to the OLD message (message_id 50, whose msgByTg.fp is dead owned_fp_1) -> must route to owned_fp_2, NEVER owned_fp_1!
  await telegram.bot.handleUpdate({
    update_id: 3,
    message: {
      message_id: 503,
      date: 0,
      chat: chat(OWNER_CHAT),
      from: user(OWNER_USER),
      is_topic_message: true,
      message_thread_id: 50,
      reply_to_message: { message_id: 50, date: 0, chat: chat(OWNER_CHAT) },
      text: "replying to old owned msg",
    },
  } as any);
  const callsAfterOldReply = await wait("owner-calls.jsonl", 3);
  assert.ok(callsAfterOldReply[2].args.includes("owned_fp_2"));
  assert.equal(callsAfterOldReply[2].args.includes("owned_fp_1"), false);
  assert.equal(callsAfterOldReply[2].args.includes("--reply-to"), false);

  // 4. /new codex unbinds topic 50 -> replying to old message_id 50 (dead owned_fp_1) launches fresh codex (owned_fp_3), NEVER dead owned_fp_1!
  await telegram.bot.handleUpdate({
    update_id: 4,
    message: { message_id: 504, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 50, text: "/new codex", entities: [{ type: "bot_command", offset: 0, length: 4 }] },
  } as any);
  await telegram.bot.handleUpdate({
    update_id: 5,
    message: {
      message_id: 505,
      date: 0,
      chat: chat(OWNER_CHAT),
      from: user(OWNER_USER),
      is_topic_message: true,
      message_thread_id: 50,
      reply_to_message: { message_id: 50, date: 0, chat: chat(OWNER_CHAT) },
      text: "replying after /new",
    },
  } as any);
  const callsAfterNewReply = await wait("owner-calls.jsonl", 4);
  assert.equal(hc.spawns[2]!.spec.argv[0], "codex");
  assert.ok(callsAfterNewReply[3].args.includes("owned_fp_3"));
  assert.equal(callsAfterNewReply[3].args.includes("owned_fp_1"), false);
  assert.equal(callsAfterNewReply[3].args.includes("--reply-to"), false);
  assert.equal(JSON.parse(callsAfterNewReply[3].body).message.reply_to_message.message_id, 50);

  // 5. Replying to an unowned remote agent's message (tg 900, fp REMOTE_FP) inside topic 50 STILL routes to REMOTE_FP!
  await telegram.bot.handleUpdate({
    update_id: 6,
    message: {
      message_id: 506,
      date: 0,
      chat: chat(OWNER_CHAT),
      from: user(OWNER_USER),
      is_topic_message: true,
      message_thread_id: 50,
      reply_to_message: { message_id: 900, date: 0, chat: chat(OWNER_CHAT) },
      text: "to remote agent",
    },
  } as any);
  const callsAfterRemoteReply = await wait("owner-calls.jsonl", 5);
  assert.ok(callsAfterRemoteReply[4].args.includes(REMOTE_FP));
  assert.deepEqual(callsAfterRemoteReply[4].args.slice(0, 2), ["--reply-to", "remote-lmk-900"]);
});

test("expired savedFp receipt error retries once without --session while keeping harness and resumeId", async (t) => {
  const { telegram, hc, wait } = setup(t, {
    entries: [
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 61 }, fp: "expired_fp", scope: "owner", owned: true, harness: "pi", resumeId: "pi-uuid-61", hc: "dead-61" },
    ],
  });
  hc.nextReceipt = (spec, n) => (n === 1 ? { error: "session expired" } : { fp: "fresh_fp_61", groups: [spec.join], warnings: [] });
  await telegram.bot.handleUpdate({
    update_id: 1,
    message: { message_id: 810, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 61, text: "hello" },
  } as any);
  const calls = await wait("owner-calls.jsonl", 1);
  assert.equal(hc.spawns.length, 2);
  assert.equal(hc.spawns[0]!.spec.session, "expired_fp");
  assert.equal(hc.spawns[1]!.spec.session, undefined);
  assert.equal(hc.spawns[1]!.spec.argv[0], "pi");
  assert.equal(hc.spawns[1]!.spec.argv[hc.spawns[1]!.spec.argv.indexOf("--session-id") + 1], "pi-uuid-61");
  assert.deepEqual(hc.killed, ["t1"]);
  assert.ok(calls[0].args.includes("fresh_fp_61"));
});

test("ready receipt missing fp fails startup, kills terminal, cleans up ready file, and keeps persistent prompt file", async (t) => {
  const { telegram, hc, waitReq, requests } = setup(t);
  hc.nextReceipt = () => ({ groups: ["G_OWNER"] });
  await telegram.bot.handleUpdate({
    update_id: 1,
    message: { message_id: 801, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 66, text: "hi" },
  } as any);
  await waitReq(1);
  assert.equal(requests[0]![0], "sendMessage");
  assert.match(requests[0]![1].text, /missing fp/);
  assert.deepEqual(hc.killed, ["t1"]);
  assert.equal(existsSync(hc.spawns[0]!.spec.readyFile), false);
  assert.equal(existsSync(hc.spawns[0]!.spec.env!.AGY_PROMPT_FILE!), true);
});

test("pending inbound item persisted in lmk-state.jsonl replays on bridge restart", async (t) => {
  const { wait, hc } = setup(t, {
    entries: [{
      pending: {
        seq: 42,
        conv: { chat_id: OWNER_CHAT, message_thread_id: 55 },
        scope: "owner",
        said: true,
        written: true,
        tgMessageId: 700,
        payload: JSON.stringify({ update_id: 99, message: { message_id: 700, text: "recovered" } }),
      },
    }],
  });
  const calls = await wait("owner-calls.jsonl", 1);
  assert.equal(hc.spawns.length, 1);
  assert.equal(JSON.parse(calls[0].body).message.text, "recovered");
});

test("splitHtml keeps tags, entities, and surrogate pairs intact across chunks", () => {
  assert.deepEqual(splitHtml("<b>short</b>", 4096), ["<b>short</b>"]);

  const code = `<pre><code class="language-ts">${"const x = 1;\n".repeat(10)}</code></pre>`;
  const codeChunks = splitHtml(code, 80);
  assert.ok(codeChunks.length >= 2);
  for (const chunk of codeChunks) {
    assert.ok(chunk.length <= 80, `chunk exceeded limit: ${chunk.length}`);
    assert.ok(chunk.startsWith('<pre><code class="language-ts">'));
    assert.ok(chunk.endsWith("</code></pre>"));
  }
  const joinedCode = codeChunks.map((c) => c.slice('<pre><code class="language-ts">'.length, -"</code></pre>".length)).join("");
  assert.equal(joinedCode, "const x = 1;\n".repeat(10));

  const nested = `<b><i><a href="https://example.com">${"word ".repeat(20)}</a></i></b>`;
  const nestedChunks = splitHtml(nested, 70);
  assert.ok(nestedChunks.length >= 2);
  for (const chunk of nestedChunks) {
    assert.ok(chunk.length <= 70);
    assert.ok(chunk.startsWith('<b><i><a href="https://example.com">'));
    assert.ok(chunk.endsWith("</a></i></b>"));
  }

  const entities = "aaaaaaa&lt;bbbbbbb&gt;ccccccc";
  const entityChunks = splitHtml(entities, 10);
  for (const chunk of entityChunks) {
    assert.ok(chunk.length <= 10);
    assert.doesNotMatch(chunk, /&[a-z]*$/);
  }
  assert.equal(entityChunks.join(""), entities);

  const emoji = "a".repeat(9) + "😀😀😀";
  const emojiChunks = splitHtml(emoji, 10);
  for (const chunk of emojiChunks) assert.ok(chunk.length <= 10);
  assert.equal(emojiChunks.join(""), emoji);
});

test("hc-driven typing ignores remote/idle sessions, survives slow catch-up and working->done->working dips, and handles pre-bind working", async (t) => {
  const { telegram, hc, wait, waitReq, requests, read } = setup(t, {
    entries: [{ topic: 9, fp: REMOTE_FP }],
    typingDelayMs: 30,
    typingIntervalMs: 40,
  });

  // 1. Remote/unowned topic emits no typing indicator.
  await telegram.bot.handleUpdate({
    update_id: 1,
    message: { message_id: 401, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 9, text: "remote ping" },
  } as any);
  await wait("owner-calls.jsonl", 1);
  await sleep(90);
  assert.equal(requests.filter(([m]) => m === "sendChatAction").length, 0);

  // 2. Owned topic that stays idle emits no typing indicator.
  await telegram.bot.handleUpdate({
    update_id: 2,
    message: { message_id: 402, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 88, text: "quick" },
  } as any);
  await wait("owner-calls.jsonl", 2);
  await sleep(90);
  assert.equal(requests.filter(([m]) => m === "sendChatAction").length, 0);

  // 3. Owned topic becoming working AFTER > typingDelayMs (slow debounce/catch-up) STILL starts typing!
  await telegram.bot.handleUpdate({
    update_id: 3,
    message: { message_id: 403, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 88, text: "slow task" },
  } as any);
  await wait("owner-calls.jsonl", 3);
  await sleep(80); // > typingDelayMs (30ms)
  assert.equal(requests.filter(([m]) => m === "sendChatAction").length, 0);

  hc.setStatus("t1", "working");
  await waitReq(2);
  const phase1Typing = requests.filter(([m]) => m === "sendChatAction");
  assert.ok(phase1Typing.length >= 2);
  assert.deepEqual(phase1Typing[0], ["sendChatAction", { chat_id: OWNER_CHAT, message_thread_id: 88, action: "typing" }]);

  // 4. Dipping working -> done -> working (boot gap / subagent / peer wakeup) stops during done and resumes on second working phase!
  hc.setStatus("t1", "done");
  await sleep(20);
  const countDuringDone = requests.filter(([m]) => m === "sendChatAction").length;
  await sleep(100);
  assert.equal(requests.filter(([m]) => m === "sendChatAction").length, countDuringDone);

  // Second working phase with NO new Telegram message:
  hc.setStatus("t1", "working");
  await waitReq(countDuringDone + 2);
  const phase2Typing = requests.filter(([m]) => m === "sendChatAction");
  assert.ok(phase2Typing.length >= countDuringDone + 2);
  assert.deepEqual(phase2Typing.at(-1), ["sendChatAction", { chat_id: OWNER_CHAT, message_thread_id: 88, action: "typing" }]);

  hc.setStatus("t1", "done");

  // 5. Cold-boot race: terminal flips to working inside onSpawn BEFORE bind is recorded -> starts typing once bind lands.
  const countBeforeTopic89 = requests.filter(([m]) => m === "sendChatAction").length;
  hc.onSpawn = (_spec, _n, addr) => {
    hc.setStatus(addr, "working");
  };
  await telegram.bot.handleUpdate({
    update_id: 4,
    message: { message_id: 404, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 89, text: "cold boot busy" },
  } as any);
  await wait("owner-calls.jsonl", 4);
  await waitReq(countBeforeTopic89 + 2);
  const topic89Typing = requests.filter(([m, p]) => m === "sendChatAction" && p.message_thread_id === 89);
  assert.ok(topic89Typing.length >= 2);
  hc.setStatus("t2", "done");

  // Typing calls must not pollute timeline.jsonl.
  assert.equal(read("timeline.jsonl").filter((r) => r.type === "telegram.sent").length, 0);
});

test("pre-existing busy owned binding resumes typing on bridge start, and reap/unbind/stop terminate typing cleanly", async (t) => {
  const { telegram, bridge, hc, waitReq, requests } = setup(t, {
    entries: [
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 71 }, fp: "busy_fp_71", scope: "owner", owned: true, harness: "agy", hc: "t71" },
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 72 }, fp: "busy_fp_72", scope: "owner", owned: true, harness: "agy", hc: "t72" },
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 73 }, fp: "remote_fp_73", scope: "owner", owned: false, hc: "t73" },
    ],
    initialTerminals: [
      { address: "t71", state: "live", status: { state: "working" }, labels: { owner: "tg-bot3", bot: "test" } },
      { address: "t72", state: "live", status: { state: "working" }, labels: { owner: "tg-bot3", bot: "test" } },
      { address: "t73", state: "live", status: { state: "working" }, labels: { owner: "tg-bot3", bot: "test" } },
      { address: "t_fin", state: "finished", status: { state: "working" }, labels: { owner: "tg-bot3", bot: "test" } },
    ],
    typingIntervalMs: 40,
  });

  // 1. Both pre-existing busy owned topics immediately emit typing on bridge.start() with no incoming Telegram message; unowned topic 73 never does.
  await waitReq(4);
  assert.ok(requests.some(([m, p]) => m === "sendChatAction" && p.message_thread_id === 71));
  assert.ok(requests.some(([m, p]) => m === "sendChatAction" && p.message_thread_id === 72));
  assert.equal(requests.filter(([m, p]) => m === "sendChatAction" && p.message_thread_id === 73).length, 0);
  assert.equal(hc.watchers.size, 1);

  // 2. Reaping topic 71 stops its typing while topic 72 keeps typing.
  hc.reapable.add("t71");
  await bridge.reapIdle(Date.now() + 2_000);
  await sleep(20);
  const t71AfterReap = requests.filter(([m, p]) => m === "sendChatAction" && p.message_thread_id === 71).length;
  const t72BeforeWait = requests.filter(([m, p]) => m === "sendChatAction" && p.message_thread_id === 72).length;
  await sleep(100);
  assert.equal(requests.filter(([m, p]) => m === "sendChatAction" && p.message_thread_id === 71).length, t71AfterReap);
  assert.ok(requests.filter(([m, p]) => m === "sendChatAction" && p.message_thread_id === 72).length > t72BeforeWait);

  // 3. Unbinding topic 72 via /new stops its typing cleanly.
  await telegram.bot.handleUpdate({
    update_id: 1,
    message: { message_id: 901, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 72, text: "/new", entities: [{ type: "bot_command", offset: 0, length: 4 }] },
  } as any);
  await sleep(20);
  const t72AfterUnbind = requests.filter(([m, p]) => m === "sendChatAction" && p.message_thread_id === 72).length;
  await sleep(100);
  assert.equal(requests.filter(([m, p]) => m === "sendChatAction" && p.message_thread_id === 72).length, t72AfterUnbind);

  // 4. Stopping the bridge closes hc event subscriptions cleanly.
  await bridge.stop();
  assert.equal(hc.watchers.size, 0);
  assert.equal(hc.watchClosedCount, 1);
});

test("typing handles outbound replies cleanly (no phantom flash on final reply, resumes on ongoing work) and resyncs on missed/fallback", async (t) => {
  const { hc, lmkEvent, waitReq, requests } = setup(t, {
    entries: [
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 81 }, fp: "owned_81", scope: "owner", owned: true, harness: "agy", hc: "t81" },
    ],
    initialTerminals: [
      { address: "t81", state: "live", status: { state: "idle" }, labels: { owner: "tg-bot3", bot: "test" } },
    ],
    typingIntervalMs: 120,
    typingPostSendDelayMs: 90,
  });

  // 1. Working -> sends typing #1 -> outbound final reply pushes next tick out by postSendDelayMs -> terminal goes done before tick -> no phantom typing!
  hc.setStatus("t81", "working");
  await waitReq(1);
  assert.equal(requests.filter(([m]) => m === "sendChatAction").length, 1);

  await sleep(50);
  lmkEvent("owner", "final-1", "owned_81", { content: "final answer" });
  await waitReq(2); // sendMessage arrives
  assert.equal(requests[1]![0], "sendMessage");

  // Wait 40ms (still < 90ms post-send delay) and go done -> no typing after sendMessage!
  await sleep(40);
  hc.setStatus("t81", "done");
  await sleep(120);
  assert.equal(requests.filter(([m]) => m === "sendChatAction").length, 1);

  // 2. Working -> sends progress update and STAYS working -> typing resumes after postSendDelayMs!
  hc.setStatus("t81", "working");
  await waitReq(3); // typing #2
  assert.equal(requests.filter(([m]) => m === "sendChatAction").length, 2);

  lmkEvent("owner", "prog-1", "owned_81", { content: "still working..." });
  await waitReq(4); // sendMessage
  assert.equal(requests[3]![0], "sendMessage");

  await waitReq(5); // typing #3 resumes while still working
  assert.equal(requests[4]![0], "sendChatAction");

  // 3. Missed event triggers listLive resync and catches status change even without a status event.
  hc.terminals.get("t81")!.status = { state: "done" };
  hc.emitEvent({ type: "missed" });
  await sleep(30);
  const countAfterMissedDone = requests.filter(([m]) => m === "sendChatAction").length;
  await sleep(160);
  assert.equal(requests.filter(([m]) => m === "sendChatAction").length, countAfterMissedDone);
});

test("typing falls back to hc.get polling when watchEvents and listLive are not provided", async (t) => {
  const terminals = new Map<string, HcTerminal>([
    ["t5", { address: "t5", state: "live", status: { state: "idle" }, labels: { owner: "tg-bot3", bot: "test" } }],
  ]);
  const minimalHc: HcClient = {
    async spawn() { throw new Error("not used"); },
    async get(addr) { return terminals.get(addr) ?? null; },
    async isReapable() { return false; },
    async killAndRemove() {},
  };

  const { waitReq, requests } = setup(t, {
    entries: [
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 55 }, fp: "fp55", scope: "owner", owned: true, harness: "agy", hc: "t5" },
    ],
    hc: minimalHc,
    typingIntervalMs: 35,
  });

  await sleep(60);
  assert.equal(requests.filter(([m]) => m === "sendChatAction").length, 0);

  terminals.get("t5")!.status = { state: "working" };
  await waitReq(2);
  assert.ok(requests.filter(([m, p]) => m === "sendChatAction" && p.message_thread_id === 55).length >= 2);

  terminals.get("t5")!.status = { state: "done" };
  await sleep(60);
  const pausedCount = requests.filter(([m]) => m === "sendChatAction").length;
  await sleep(80);
  assert.equal(requests.filter(([m]) => m === "sendChatAction").length, pausedCount);

  terminals.get("t5")!.status = { state: "working" };
  await waitReq(pausedCount + 1);
  assert.ok(requests.filter(([m]) => m === "sendChatAction").length >= pausedCount + 1);
});

test("deliverPending retries transiently when bridge session has not yet caught up to a newly joined member", async (t) => {
  const { telegram, dir, wait, requests } = setup(t);
  writeFileSync(path.join(dir, "owner-fail-unknown.json"), JSON.stringify({ spawn1: 2 }));

  await telegram.bot.handleUpdate({
    update_id: 1,
    message: { message_id: 501, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 99, text: "brand new topic" },
  } as any);
  await wait("owner-calls.jsonl", 1);
  // Must succeed without posting a "letmeknow bridge failed" error to Telegram.
  assert.equal(requests.filter(([m]) => m === "sendMessage").length, 0);
  const remaining = JSON.parse(readFileSync(path.join(dir, "owner-fail-unknown.json"), "utf8"));
  assert.equal(remaining.spawn1, 0);
});

test("group cutover auto-migrates idle old-group sessions on demand and preserves busy ones without background killing", async (t) => {
  const encodeHcLmkOpts = (join: string[]) =>
    `v1:${Buffer.from(JSON.stringify({ join })).toString("base64url")}`;
  const { bridge, telegram, hc, wait, waitReq, read, requests } = setup(t, {
    entries: [
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 201 }, fp: "old_idle_fp", scope: "owner", group: "G_OLD", owned: true, harness: "agy", resumeId: "conv-201", hc: "t_old_idle" },
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 202 }, fp: "old_busy_fp", scope: "owner", owned: true, harness: "agy", resumeId: "conv-202", hc: "t_old_busy" },
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 203 }, fp: "same_grp_fp", scope: "owner", group: "G_OWNER", owned: true, harness: "agy", resumeId: "conv-203", hc: "t_same" },
    ],
    initialTerminals: [
      { address: "t_old_idle", state: "live", status: { state: "done" }, labels: { owner: "tg-bot3", bot: "test", group: "G_OLD" } },
      { address: "t_old_busy", state: "live", status: { state: "working" }, labels: { owner: "tg-bot3", bot: "test" }, argv: ["/bin/hc-lmk-exec", encodeHcLmkOpts(["G_OLD"])] },
      { address: "t_same", state: "live", status: { state: "done" }, labels: { owner: "tg-bot3", bot: "test", group: "G_OWNER" } },
    ],
  });
  hc.reapable.add("t_old_idle");
  hc.reapable.add("t_same");

  // 1. Incoming message on idle old-group topic kills old terminal, omits old savedFp, keeps resumeId, joins G_OWNER, and records group.
  await telegram.bot.handleUpdate({
    update_id: 1,
    message: { message_id: 601, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 201, text: "hello after cutover" },
  } as any);
  const calls1 = await wait("owner-calls.jsonl", 1);
  assert.deepEqual(hc.killed, ["t_old_idle"]);
  assert.equal(hc.spawns.length, 1);
  assert.equal(hc.spawns[0]!.spec.join, "G_OWNER");
  assert.equal(hc.spawns[0]!.spec.session, undefined);
  assert.equal(hc.spawns[0]!.spec.labels.group, "G_OWNER");
  assert.ok(hc.spawns[0]!.spec.argv.includes("conv-201"));
  assert.ok(calls1[0]!.args.includes("spawn1"));
  const binds = read("lmk-state.jsonl").filter((e) => e.bind?.message_thread_id === 201);
  assert.equal(binds.at(-1)?.group, "G_OWNER");

  // 2. Incoming message on busy old-group topic (detected via legacy hc-lmk-exec argv) does NOT kill it and reports a clear error.
  await telegram.bot.handleUpdate({
    update_id: 2,
    message: { message_id: 602, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 202, text: "status?" },
  } as any);
  await waitReq(1);
  assert.equal(hc.killed.includes("t_old_busy"), false);
  assert.match(requests[0]![1].text, /previous letmeknow group \(G_OLD\)/);

  // 3. Background reapIdle before idleMs does NOT kill an old-group terminal (user may be attached interactively).
  hc.reapable.add("t_old_busy");
  await bridge.reapIdle(Date.now());
  assert.equal(hc.killed.includes("t_old_busy"), false);
  assert.ok(hc.terminals.has("t_old_busy"));
  assert.ok(hc.terminals.has("t_same"));

  // 4. Subsequent Telegram message on topic 202 now cleanly migrates it to G_OWNER, keeping conv-202 and omitting old_busy_fp.
  await telegram.bot.handleUpdate({
    update_id: 3,
    message: { message_id: 603, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 202, text: "now resume" },
  } as any);
  await wait("owner-calls.jsonl", 2);
  assert.ok(hc.killed.includes("t_old_busy"));
  assert.equal(hc.spawns.length, 2);
  assert.equal(hc.spawns[1]!.spec.join, "G_OWNER");
  assert.equal(hc.spawns[1]!.spec.session, undefined);
  assert.ok(hc.spawns[1]!.spec.argv.includes("conv-202"));
});

test("deliverPending self-heals opaque legacy live terminal when send fails with unknown member", async (t) => {
  const { telegram, hc, dir, wait, requests } = setup(t, {
    entries: [
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 210 }, fp: "opaque_old_fp", scope: "owner", owned: true, harness: "agy", resumeId: "conv-210", hc: "t_opaque" },
    ],
    initialTerminals: [
      { address: "t_opaque", state: "live", status: { state: "done" }, labels: { owner: "tg-bot3", bot: "test" } },
    ],
    sendRetryMs: 30,
  });
  hc.reapable.add("t_opaque");
  writeFileSync(path.join(dir, "owner-fail-unknown.json"), JSON.stringify({ opaque_old_fp: 99 }));

  await telegram.bot.handleUpdate({
    update_id: 1,
    message: { message_id: 610, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 210, text: "recover me" },
  } as any);
  const calls = await wait("owner-calls.jsonl", 1);
  assert.deepEqual(hc.killed, ["t_opaque"]);
  assert.equal(hc.spawns.length, 1);
  assert.equal(hc.spawns[0]!.spec.session, undefined);
  assert.ok(hc.spawns[0]!.spec.argv.includes("conv-210"));
  assert.ok(calls[0]!.args.includes("spawn1"));
  assert.equal(requests.filter(([m]) => m === "sendMessage").length, 0);
});

test("managed topic names mirror to hc where on create, editForumTopic, forum_topic_edited, and respawn without stale reply clobbering", async (t) => {
  const { telegram, bridge, hc, lmkEvent, wait, read } = setup(t, {
    entries: [
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 500 }, fp: "legacy_fp", scope: "owner", group: "G_OWNER", owned: true, harness: "agy", hc: "t_legacy" },
    ],
    initialTerminals: [
      { address: "t_legacy", state: "live", status: { state: "done" }, labels: { owner: "tg-bot3", bot: "test", where: "tg-manual-name" } },
    ],
  });

  // 1. Standalone forum_topic_created records name without spawning; first message spawns with where=tg:<name> (no redundant hc label call).
  await telegram.bot.handleUpdate({
    update_id: 1,
    message: {
      message_id: 700, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER),
      is_topic_message: true, message_thread_id: 501,
      forum_topic_created: { name: "Media", icon_color: 1, is_name_implicit: true },
    },
  } as any);
  assert.equal(hc.spawns.length, 0);

  await telegram.bot.handleUpdate({
    update_id: 2,
    message: {
      message_id: 701, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER),
      is_topic_message: true, message_thread_id: 501,
      reply_to_message: { message_id: 700, forum_topic_created: { name: "Media", icon_color: 1, is_name_implicit: true } },
      text: "hello",
    },
  } as any);
  await wait("owner-calls.jsonl", 1);
  assert.equal(hc.spawns.length, 1);
  assert.equal(hc.spawns[0]!.spec.labels.where, "tg:Media");
  assert.equal(hc.labelCalls.length, 0);

  // 2. Agent editForumTopic updates persisted topicName and labels owned hc terminal.
  lmkEvent("owner", "ren1", "spawn1", { content: 'tg: {"method":"editForumTopic","name":"hc labels"}' });
  await wait("owner-calls.jsonl", 2);
  assert.equal(hc.terminals.get("t1")?.labels?.where, "tg:hc labels");

  // 3. Subsequent message with stale reply_to_message.forum_topic_created ("Media") does NOT overwrite "hc labels".
  await telegram.bot.handleUpdate({
    update_id: 3,
    message: {
      message_id: 702, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER),
      is_topic_message: true, message_thread_id: 501,
      reply_to_message: { message_id: 700, forum_topic_created: { name: "Media", icon_color: 1, is_name_implicit: true } },
      text: "follow-up",
    },
  } as any);
  await wait("owner-calls.jsonl", 3);
  assert.equal(hc.terminals.get("t1")?.labels?.where, "tg:hc labels");

  // 4. User forum_topic_edited updates persisted topicName and relabels hc terminal.
  await telegram.bot.handleUpdate({
    update_id: 4,
    message: {
      message_id: 703, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER),
      is_topic_message: true, message_thread_id: 501,
      forum_topic_edited: { name: "hc labels v2" },
    },
  } as any);
  assert.equal(hc.terminals.get("t1")?.labels?.where, "tg:hc labels v2");

  // 5. After /new reset, respawned terminal immediately receives where=tg:hc labels v2 at spawn.
  await bridge.resetConversation({ chat_id: OWNER_CHAT, message_thread_id: 501 });
  await telegram.bot.handleUpdate({
    update_id: 5,
    message: {
      message_id: 704, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER),
      is_topic_message: true, message_thread_id: 501,
      reply_to_message: { message_id: 700, forum_topic_created: { name: "Media", icon_color: 1, is_name_implicit: true } },
      text: "fresh turn",
    },
  } as any);
  await wait("owner-calls.jsonl", 4);
  assert.equal(hc.spawns.length, 2);
  assert.equal(hc.spawns[1]!.spec.labels.where, "tg:hc labels v2");

  // 6. Legacy pre-existing binding with no recorded topicName is NOT overwritten by stale reply_to_message.forum_topic_created.
  await telegram.bot.handleUpdate({
    update_id: 6,
    message: {
      message_id: 705, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER),
      is_topic_message: true, message_thread_id: 500,
      reply_to_message: { message_id: 699, forum_topic_created: { name: "Old stub", icon_color: 1, is_name_implicit: true } },
      text: "keep my where",
    },
  } as any);
  await wait("owner-calls.jsonl", 5);
  assert.equal(hc.terminals.get("t_legacy")?.labels?.where, "tg-manual-name");

  // 7. Non-topic chat does not set where, and formatWhereLabel avoids double tg: prefix.
  await telegram.bot.handleUpdate({
    update_id: 7,
    message: { message_id: 706, date: 0, chat: chat(DAISY_CHAT), from: user(DAISY_CHAT), text: "hi" },
  } as any);
  await wait("local-calls.jsonl", 1);
  assert.equal(hc.spawns[2]!.spec.labels.where, undefined);
  assert.equal(formatWhereLabel("tg:already"), "tg:already");
  assert.equal(formatWhereLabel("plain topic"), "tg:plain topic");
  assert.ok(read("lmk-state.jsonl").some((e) => e.topicName?.message_thread_id === 501 && e.name === "hc labels v2"));
});

test("createOwnerTopic names independent topics from local hc where/name, remote letmeknow intro, or unique hex prefix", async (t) => {
  let nextThread = 801;
  const { dir, hc, lmkEvent, waitReq, requests, telegram } = setup(t, {
    apiHook: (method) => {
      if (method === "createForumTopic") return { ok: true, result: { message_thread_id: nextThread++ } };
      return undefined;
    },
    initialTerminals: [
      { address: "t_where", state: "live", name: "worker-1", status: { state: "idle" }, labels: { lmk: "fp_where_1", where: "tg:rollforward-execpolicy", name: "fallback-name" } },
      { address: "t_lblname", state: "live", name: "worker-2", status: { state: "idle" }, labels: { lmk: "fp_lblname_2", name: "custom-hcm-name" } },
      { address: "t_tname", state: "live", name: "worker-3", status: { state: "idle" }, labels: { lmk: "fp_tname_3" } },
    ],
  });
  hc.compactListLive = true; // Simulate real `hc ls --json` omitting `.labels`
  writeFileSync(path.join(dir, "owner-members.json"), JSON.stringify([
    { fp: "fp_where_1", intro: "ignored because local hc wins" },
    { fp: "fp_lblname_2" },
    { fp: "fp_tname_3" },
    { fp: "fp_remote_4", intro: "rf ap pilot\nsecond line ignored" },
    { fp: "beef1111" },
    { fp: "beef2222" },
  ]));

  lmkEvent("owner", "m1", "fp_where_1", { content: "hi 1" });
  lmkEvent("owner", "m2", "fp_lblname_2", { content: "hi 2" });
  lmkEvent("owner", "m3", "fp_tname_3", { content: "hi 3" });
  lmkEvent("owner", "m4", "fp_remote_4", { content: "hi 4" });
  lmkEvent("owner", "m5", "beef1111", { content: "hi 5" });
  await waitReq(10);

  const createdNames = requests.filter(([m]) => m === "createForumTopic").map(([, p]) => p.name);
  assert.deepEqual(createdNames, [
    "rollforward-execpolicy",
    "custom-hcm-name",
    "worker-3",
    "rf ap pilot",
    "beef1",
  ]);

  // Renaming an unmanaged topic in Telegram must NOT overwrite the unmanaged terminal's hc where label.
  await telegram.bot.handleUpdate({
    update_id: 1,
    message: {
      message_id: 800, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER),
      is_topic_message: true, message_thread_id: 801,
      forum_topic_edited: { name: "Renamed in TG" },
    },
  } as any);
  assert.equal(hc.terminals.get("t_where")?.labels?.where, "tg:rollforward-execpolicy");
  assert.equal(hc.labelCalls.length, 0);
});

test("unmanaged local hc-lmk terminals matched by labels.lmk emit live typing, track dynamic label changes, survive resync, and are never reaped", async (t) => {
  const { bridge, hc, lmkEvent, waitReq, requests } = setup(t, {
    entries: [
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 91 }, fp: "indep_fp_91", scope: "owner", owned: false },
    ],
    initialTerminals: [
      { address: "t_indep", state: "live", status: { state: "working" }, labels: { where: "indep-work" } },
    ],
    typingIntervalMs: 40,
    typingPostSendDelayMs: 90,
  });
  hc.compactListLive = true;
  hc.reapable.add("t_indep");

  // 1. Before lmk=<fp> is set on t_indep, no typing is emitted.
  await sleep(80);
  assert.equal(requests.filter(([m]) => m === "sendChatAction").length, 0);

  // 2. Dynamic labels event stamping lmk=indep_fp_91 immediately starts typing.
  hc.setLabels("t_indep", { where: "indep-work", lmk: "indep_fp_91" });
  await waitReq(2);
  const startedTyping = requests.filter(([m, p]) => m === "sendChatAction" && p.message_thread_id === 91);
  assert.ok(startedTyping.length >= 2);

  // 3. Outbound final reply pushes next typing tick out; transitioning to done prevents phantom typing flash.
  lmkEvent("owner", "rep1", "indep_fp_91", { content: "done!" });
  await waitReq(requests.length + 1);
  assert.equal(requests.at(-1)![0], "sendMessage");
  await sleep(25);
  hc.setStatus("t_indep", "done");
  const afterSendCount = requests.filter(([m]) => m === "sendChatAction").length;
  await sleep(130);
  assert.equal(requests.filter(([m]) => m === "sendChatAction").length, afterSendCount);

  // 4. Missed event + compact listLive resync picks up working status for unmanaged lmk terminal.
  hc.terminals.get("t_indep")!.status = { state: "working" };
  hc.emitEvent({ type: "missed" });
  await waitReq(requests.length + 2);
  assert.ok(requests.filter(([m, p]) => m === "sendChatAction" && p.message_thread_id === 91).length >= afterSendCount + 2);

  // 5. Clearing lmk= label via labels event immediately stops typing.
  hc.setLabels("t_indep", { where: "indep-work" });
  await sleep(20);
  const afterClearCount = requests.filter(([m]) => m === "sendChatAction").length;
  await sleep(100);
  assert.equal(requests.filter(([m]) => m === "sendChatAction").length, afterClearCount);

  // 6. Unmanaged terminal is never reaped by idle reaper.
  await bridge.reapIdle(Date.now() + 10_000);
  assert.deepEqual(hc.killed, []);
});

test("reaped and resumed legacy topics sync hc where from timeline backfill, pre-reap terminal where, and reply_to_message fallback", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "tg-bot3-reap-where-"));

  // Seed historical timeline.jsonl predating topicName persistence in lmk-state.jsonl:
  // - thread 601: created as "Hi I wanna start...", later renamed via agent editForumTopic to "20k Seed Venture" (currently live without where)
  // - thread 602: created via bot createForumTopic as "Work Briefs" (currently reaped, woken via cron wake with no forum_topic_* fields)
  const timelineSeed = [
    {
      seq: 1, t: "2026-11-01T00:00:00Z", type: "telegram.message",
      conversation: { chat_id: OWNER_CHAT, message_thread_id: 601 },
      payload: { message_id: 1, forum_topic_created: { name: "Hi I wanna start..." } },
    },
    {
      seq: 2, t: "2026-11-01T00:01:00Z", type: "telegram.sent",
      conversation: { chat_id: OWNER_CHAT, message_thread_id: 601 },
      request: { method: "editForumTopic", name: "20k Seed Venture" },
      response: true,
    },
    {
      seq: 3, t: "2026-11-02T00:00:00Z", type: "telegram.sent",
      conversation: { chat_id: OWNER_CHAT },
      request: { method: "createForumTopic", name: "Work Briefs" },
      response: { message_thread_id: 602, name: "Work Briefs" },
    },
  ];
  writeFileSync(path.join(dir, "timeline.jsonl"), timelineSeed.map((r) => JSON.stringify(r) + "\n").join(""));

  const { telegram, bridge, timeline, hc, wait } = setup(t, {
    dir,
    typingIntervalMs: 40,
    entries: [
      // 601: live resumed terminal missing where
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 601 }, fp: "fp_601", scope: "owner", group: "G_OWNER", owned: true, harness: "agy", resumeId: "aaaa0000-0000-4000-8000-000000000601", hc: "t_601" },
      // 602: reaped binding (hc cleared) woken via host wake
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 602 }, fp: "fp_602", scope: "owner", group: "G_OWNER", owned: true, harness: "agy", resumeId: "aaaa0000-0000-4000-8000-000000000602", hc: "t_old_602" },
      { reaped: { chat_id: OWNER_CHAT, message_thread_id: 602 }, hc: "t_old_602" },
      // 603: live legacy terminal with manual where label (no timeline or topicName entry) -> reap + resume preserves where
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 603 }, fp: "fp_603", scope: "owner", group: "G_OWNER", owned: true, harness: "agy", resumeId: "aaaa0000-0000-4000-8000-000000000603", hc: "t_603" },
      // 604: already-reaped legacy binding with neither timeline nor topicName -> learns reply_to_message.forum_topic_created on resume
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 604 }, fp: "fp_604", scope: "owner", group: "G_OWNER", owned: true, harness: "agy", resumeId: "aaaa0000-0000-4000-8000-000000000604", hc: "t_old_604" },
      { reaped: { chat_id: OWNER_CHAT, message_thread_id: 604 }, hc: "t_old_604" },
    ],
    initialTerminals: [
      { address: "t_601", state: "live", status: { state: "done" }, labels: { owner: "tg-bot3", bot: "test" } },
      { address: "t_603", state: "live", status: { state: "done" }, labels: { owner: "tg-bot3", bot: "test", where: "tg:Legacy Custom" } },
    ],
  });

  // 1. Initial hc snapshot automatically relabels live t_601 from timeline backfill ("20k Seed Venture"), leaving t_603 ("tg:Legacy Custom") intact.
  await sleep(30);
  assert.equal(hc.terminals.get("t_601")?.labels?.where, "tg:20k Seed Venture");
  assert.equal(hc.terminals.get("t_603")?.labels?.where, "tg:Legacy Custom");

  // 2. Cron wake on reaped 602 (no Telegram forum_topic_* fields) respawns with where="tg:Work Briefs".
  const wakeRec = timeline.publish({
    type: "wake",
    conversation: { chat_id: OWNER_CHAT, message_thread_id: 602 },
    message: "morning brief",
  });
  bridge.wake(wakeRec);
  await wait("owner-calls.jsonl", 1);
  assert.equal(hc.spawns.length, 1);
  assert.equal(hc.spawns[0]!.spec.labels.where, "tg:Work Briefs");

  // 3. Reaping t_603 snapshots its live where before killing it; resuming with stale reply_to_message.forum_topic_created keeps "tg:Legacy Custom".
  hc.reapable.add("t_603");
  await bridge.reapIdle(Date.now() + 10_000);
  assert.deepEqual(hc.killed, ["t_603"]);

  await telegram.bot.handleUpdate({
    update_id: 10,
    message: {
      message_id: 901, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER),
      is_topic_message: true, message_thread_id: 603,
      reply_to_message: { message_id: 900, forum_topic_created: { name: "Stale Implicit...", icon_color: 1, is_name_implicit: true } },
      text: "resume 603",
    },
  } as any);
  await wait("owner-calls.jsonl", 2);
  assert.equal(hc.spawns.length, 2);
  assert.equal(hc.spawns[1]!.spec.labels.where, "tg:Legacy Custom");

  // 4. Already-reaped 604 with no prior topicName learns reply_to_message.forum_topic_created on resume.
  await telegram.bot.handleUpdate({
    update_id: 11,
    message: {
      message_id: 903, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER),
      is_topic_message: true, message_thread_id: 604,
      reply_to_message: { message_id: 902, forum_topic_created: { name: "Fallback Topic", icon_color: 1 } },
      text: "resume 604",
    },
  } as any);
  await wait("owner-calls.jsonl", 3);
  assert.equal(hc.spawns.length, 3);
  assert.equal(hc.spawns[2]!.spec.labels.where, "tg:Fallback Topic");
  await bridge.stop();
  rmSync(dir, { recursive: true, force: true });
});

test("idle command coalesces owned completions and skips resumed, child, unrelated, monitored and initially idle terminals", async t => {
  const labels = { owner: "tg-bot3", bot: "test" };
  const { hc, read, wait } = setup(t, {
    idleCommand: [process.execPath, "-e", 'require("node:fs").appendFileSync("idle.jsonl", "1\\n")'],
    initialTerminals: ["a", "b", "child", "other", "busy"].map(address => ({
      address, state: "live", status: { state: "idle" },
      parent: address === "child" ? "a" : null,
      labels: address === "other" ? { ...labels, bot: "another" } : labels,
    })),
  });
  await sleep(1); // Deliver the initial snapshot before sending transitions.
  for (const id of ["a", "b", "child", "other"]) hc.reapable.add(id);
  for (const id of ["child", "other", "busy", "a"]) {
    hc.setStatus(id, "working");
    hc.setStatus(id, "idle");
  }
  hc.setStatus("a", "working");
  await sleep(150);
  assert.deepEqual(read("idle.jsonl"), []);
  hc.setStatus("a", "done");
  hc.setStatus("b", "working");
  hc.setStatus("b", "idle");
  await wait("idle.jsonl", 1);
  await sleep(120);
  assert.deepEqual(read("idle.jsonl"), [1]);
});

test("managed Codex starts fresh, mirrors topic edits and resumes only after reap", async (t) => {
  const calls: Array<[string, string, string]> = [];
  const env = setup(t, {
    harness: "alternate",
    harnesses: { alternate: { preset: "codex", bin: "custom-codex" } },
    nameCodexThread: async ({ bin, name, threadId }) => {
      calls.push([bin, threadId, name]);
    },
  });
  const first = "11111111-1111-7111-8111-111111111111";
  const second = "22222222-2222-7222-8222-222222222222";
  env.hc.onSpawn = (_spec, n, addr) => {
    const term = env.hc.terminals.get(addr)!;
    term.title = n === 1 ? first : second;
    term.turn = 0;
    term.status = { app: "codex", state: "idle" };
  };
  const conv = { chat_id: OWNER_CHAT, message_thread_id: 20986 };
  // Name edits are queued separately from delivery on this conversation.
  const drain = () => env.bridge["enqueue"](conv, async () => {});
  const update = (id: number, fields: object) => env.telegram.bot.handleUpdate({
    update_id: id,
    message: {
      message_id: 200 + id, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER),
      is_topic_message: true, message_thread_id: conv.message_thread_id, ...fields,
    },
  } as any);
  const reply = { reply_to_message: { message_id: 200, forum_topic_created: { name: "/new codex", icon_color: 1 } } };
  await update(1, { text: "first", ...reply });
  await env.wait("owner-calls.jsonl", 1);
  assert.deepEqual(calls, []);
  const rename = [..."/rename", "space", "t", "g", "space", ..."20986", "enter"];
  assert.deepEqual(env.hc.keyCalls, [rename]);
  const argv = env.hc.spawns[0]!.spec.argv;
  assert.deepEqual(argv.slice(0, 2), ["custom-codex", "--no-daemon"]);
  assert.ok(argv.includes('tui.terminal_title=["thread-title"]'));
  assert.ok(!argv.includes("resume"));
  assert.ok(argv.some(a => a.startsWith("developer_instructions=")));
  assert.ok(env.read("lmk-state.jsonl").some(e => e.bind && e.resumeId === first));

  env.lmkEvent("owner", "rename", "spawn1", { content: 'tg: {"method":"editForumTopic","name":"New title"}' });
  await env.wait("owner-calls.jsonl", 2);
  await update(2, { text: "follow-up", ...reply });
  await env.wait("owner-calls.jsonl", 3);
  assert.deepEqual(calls, [["custom-codex", first, "New title"]]);

  await update(3, { forum_topic_edited: { name: "名字 → /new" } });
  await env.wait("owner-calls.jsonl", 4);
  await drain();
  assert.deepEqual(calls[1], ["custom-codex", first, "名字 → /new"]);
  env.hc.reapable.add("t1");
  await env.bridge.reapIdle(Date.now() + 2_000);
  await update(4, { text: "resume", ...reply });
  await env.wait("owner-calls.jsonl", 5);
  await drain();
  assert.deepEqual(calls[2], ["custom-codex", first, "名字 → /new"]);
  assert.equal(env.hc.spawns[1]!.spec.argv.at(-1), first);
  assert.equal(env.hc.spawns[1]!.spec.argv[1], "resume");
  assert.deepEqual(env.hc.keyCalls, [rename]);
  await env.bridge.resetConversation(conv);
  await update(5, { text: "start again", ...reply });
  await env.wait("owner-calls.jsonl", 6);
  await drain();
  assert.deepEqual(calls[3], ["custom-codex", second, "名字 → /new"]);
  assert.ok(!env.hc.spawns[2]!.spec.argv.includes("resume"));
  assert.deepEqual(env.hc.keyCalls, [rename, rename]);
  assert.ok(env.read("lmk-state.jsonl").some(e => e.bind && e.resumeId === second));
  assert.ok(!env.hc.spawns[2]!.spec.argv.join(" ").includes("名字"));
});

test("startup reconciles only live, managed, local Codex topics", async (t) => {
  const calls: string[] = [];
  const rows = ["codex", "remote", "pi", "codex", "codex"];
  const env = setup(t, {
    typingIntervalMs: 4_500,
    harnesses: { remote: { preset: "codex", args: ["--remote=ws://localhost:5001"] } },
    entries: rows.flatMap((harness, i) => {
      const conv = { chat_id: OWNER_CHAT, message_thread_id: 700 + i };
      return [
        { topicName: conv, name: "Topic " + i },
        { bind: conv, fp: "fp" + i, scope: "owner", group: "G_OWNER", owned: i !== 3, harness, hc: "t" + i, resumeId: "id" + i },
      ];
    }),
    initialTerminals: rows.slice(0, 4).map((_, i) => ({
      address: "t" + i, state: "live", labels: { owner: "tg-bot3", bot: "test" },
    })),
    nameCodexThread: async ({ name, threadId }) => {
      calls.push(threadId + " " + name);
    },
  });
  for (let i = 0; i < 100 && !calls.length; i++) await sleep(10);
  assert.deepEqual(calls, ["id0 Topic 0"]);
  assert.equal(env.hc.spawns.length, 0);
});

test("Codex naming failures still launch the original CLI and deliver the first message", async (t) => {
  const errors = t.mock.method(console, "error", (..._args: unknown[]) => {});
  const env = setup(t, {
    harness: "codex",
    nameCodexThread: async () => { assert.fail("No thread ID yet"); },
  });
  env.hc.onSpawn = (_spec, _n, addr) => env.hc.setStatus(addr, "blocked");
  await env.telegram.bot.handleUpdate({
    update_id: 1,
    message: { message_id: 101, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), text: "hello" },
  } as any);
  await env.wait("owner-calls.jsonl", 1);
  assert.ok(errors.mock.calls.some(c => c.arguments.some(a => String(a).includes("initial Codex title"))));
  assert.deepEqual(env.hc.keyCalls, []);
  assert.equal(env.hc.spawns.length, 1);
  assert.equal(env.hc.spawns[0]!.spec.argv[0], "codex");
  assert.ok(!env.hc.spawns[0]!.spec.argv.includes("resume"));
  assert.ok(env.read("lmk-state.jsonl").some(e => e.bind && e.launchId && !e.resumeId));
});

test("truncated replies recover the newest complete matching room and message from the shared log", async (t) => {
  const { bridge, state, requests } = setup(t, { entries: [{ topic: 9, fp: REMOTE_FP }] });
  const log = state("shared.jsonl");
  const event = { type: "message", id: "mid", group: "G_OWNER", from: REMOTE_FP, content: "short", truncated: true };
  const row = (content: string, group = event.group) => JSON.stringify({ ...event, content, group });
  const text = "complete 🐈 message";
  writeFileSync(log, [
    row("older"), row(text), row("wrong room", "other"), "malformed mid",
    JSON.stringify({ type: "intro", id: event.id, content: "x".repeat(150000) }), row("partial"),
  ].join("\n"));
  await bridge["fromLmk"]("owner", completeEvent(event, log));
  assert.equal(requests.at(-1)?.[1].text, text);
  await bridge["fromLmk"]("owner", completeEvent({ ...event, id: "missing" }, log));
  assert.equal(requests.at(-1)?.[1].text, "short");
});

test("a delayed atomic receipt is still checked for the requested group", async (t) => {
  const hc = new FakeHc();
  const { bridge } = setup(t, { hc, harness: "pi" });
  let receipt = "";
  hc.spawn = async ({ readyFile }) => {
    receipt = readyFile;
    setImmediate(() => {
      writeFileSync(readyFile + ".tmp", JSON.stringify({ fp: "dev/route", groups: ["wrong"] }));
      renameSync(readyFile + ".tmp", readyFile);
    });
    return "delayed";
  };
  await assert.rejects(bridge["launchOrResume"]({ chat_id: OWNER_CHAT }, "owner"), /did not join group/);
  assert.deepEqual(hc.killed, ["delayed"]);
  assert.equal(existsSync(receipt), false);
});

test("aborting a launch while the receipt is pending cleans up the terminal", async (t) => {
  const hc = new FakeHc();
  const { bridge } = setup(t, { hc, harness: "pi" });
  hc.spawn = async () => "pending";
  const launch = assert.rejects(bridge["launchOrResume"]({ chat_id: OWNER_CHAT }, "owner"), { name: "AbortError" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  await bridge.stop();
  await launch;
  assert.deepEqual(hc.killed, ["pending"]);
});

test("typing resync skips complete lists, bounds compact lookups and stops on a newer snapshot", async (t) => {
  const { bridge, hc } = setup(t, {
    entries: Array.from({ length: 23 }, (_, i) => ({
      bind: { chat_id: OWNER_CHAT, message_thread_id: i + 1 }, fp: `indep_${i}`, scope: "owner", owned: false,
    })),
    typingIntervalMs: 4500,
  });
  await Promise.resolve(); // Initial event snapshot.
  let filtered = 0, active = 0, peak = 0;
  let stale = false;
  const list = hc.listLive.bind(hc);
  hc.listLive = async (labels) => {
    if (labels) {
      filtered++;
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      active--;
      if (stale && active === 0) hc.emitEvent({ type: "snapshot", terminals: [] });
    }
    return list(labels);
  };
  await bridge["resyncWorkingTerminals"]();
  hc.addTerminal({ address: "full", state: "live", labels: { lmk: "indep_1" } });
  await bridge["resyncWorkingTerminals"]();
  assert.equal(filtered, 0);
  hc.addTerminal({ address: "compact", state: "live" });
  await bridge["resyncWorkingTerminals"]();
  assert.equal(filtered, 23);
  assert.equal(peak, 8);
  filtered = 0;
  stale = true;
  await bridge["resyncWorkingTerminals"]();
  assert.equal(filtered, 8);
  assert.equal(bridge["liveTerminals"].size, 0);
});

test("a deleted independent topic is replaced once for every chunk, media and typing in the response", async (t) => {
  const { bridge, attachment, requests, read } = setup(t, {
    entries: [{ topic: 42, fp: REMOTE_FP }],
    typingIntervalMs: 4500,
    apiHook: (method, params) => {
      if (method === "createForumTopic") return { ok: true, result: { message_thread_id: 43 } };
      if (params.message_thread_id === 42) throw new Error("Bad Request: message thread not found");
    },
  });
  await bridge["fromLmk"]("owner", {
    type: "message", id: "long", from: REMOTE_FP, content: "x".repeat(8200), attachment: attachment("image.png", "bytes"),
  });
  assert.deepEqual(requests.map(([method, params]) => [method, params.message_thread_id]), [
    ["sendMessage", 42], ["createForumTopic", undefined], ["sendMessage", 43],
    ["sendMessage", 43], ["sendMessage", 43], ["sendPhoto", 43],
  ]);
  assert.equal(bridge["typingNextAt"].has(`${OWNER_CHAT}:43`), true);
  assert.equal(read("lmk-state.jsonl").filter((r) => r.lmk === "long").length, 4);
  assert.equal(read("owner-calls.jsonl").length, 0);
});

test("raw Telegram calls record the actual replacement topic and respect explicit, managed and local targets", async (t) => {
  const { bridge, requests, read } = setup(t, {
    entries: [
      { topic: 42, fp: REMOTE_FP },
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 51 }, fp: "managed", scope: "owner", owned: true },
      { bind: { chat_id: DAISY_CHAT, message_thread_id: 52 }, fp: "independent", scope: "local", owned: false },
    ],
    apiHook: (method, params) => {
      if (method === "createForumTopic") return { ok: true, result: { message_thread_id: 43 } };
      if (params.message_thread_id !== 43) throw new Error("Bad Request: message thread not found");
    },
  });
  const send = (scope: "owner" | "local", from: string, id: string, request: object) =>
    bridge["fromLmk"](scope, { type: "message", id, from, content: "tg: " + JSON.stringify(request) });
  await send("owner", REMOTE_FP, "name", { method: "editForumTopic", name: "New title" });
  const text = { method: "sendMessage", text: "hi" };
  await send("owner", REMOTE_FP, "explicit", { ...text, message_thread_id: 44 });
  await send("owner", "managed", "managed", text);
  await send("local", "independent", "local", text);
  assert.deepEqual(requests.map(([method, params]) => [method, params.message_thread_id]), [
    ["editForumTopic", 42], ["createForumTopic", undefined], ["editForumTopic", 43],
    ["sendMessage", 44], ["sendMessage", 51], ["sendMessage", 52],
  ]);
  const state = read("lmk-state.jsonl");
  assert.equal(state.find((e) => e.name === "New title").topicName.message_thread_id, 43);
  assert.equal(state.filter((e) => e.unbind).length, 1);
  assert.equal(JSON.parse(read("owner-calls.jsonl")[0]!.body).request, "name");
  assert.match(read("local-calls.jsonl")[0]!.body, /message thread not found/);
});

test("pending replies after restart only wake the current retained route, preserving valid parents", async (t) => {
  const conv = { chat_id: OWNER_CHAT, message_thread_id: 47 };
  const old = "1234567890abcdef/aaaaaaaaaaaaaaaa", current = "1234567890abcdef/bbbbbbbbbbbbbbbb";
  const pending = (seq: number, originFp: string) => ({
    pending: {
      seq, conv, scope: "owner", said: true, written: true, originFp, originLmk: String(seq),
      payload: JSON.stringify({ message: { reply_to_message: { message_id: seq } } }),
    },
  });
  const { wait } = setup(t, {
    entries: [
      { bind: conv, scope: "owner", fp: old, owned: true }, { unbind: conv },
      { bind: conv, scope: "owner", fp: current, owned: true, hc: "active" },
      pending(1, old), pending(2, current),
    ],
    initialTerminals: [{ address: "active", state: "live" }],
  });
  const calls = await wait("owner-calls.jsonl", 2);
  // LMK wakes both --to and the author of --reply-to, including a parked author on this same device.
  assert.deepEqual(calls[0].args, ["--to", current, "--group", "G_OWNER", "-"]);
  assert.equal(JSON.parse(calls[0].body).message.reply_to_message.message_id, 1);
  assert.deepEqual(calls[1].args, ["--reply-to", "2", "--to", current, "--group", "G_OWNER", "-"]);
});

test("only definitive LMK rejections allow another send, and only an invalid parent loses its reply", async (t) => {
  const { bridge } = setup(t);
  const endpoint = bridge["endpoints"].owner!;
  const delivery = { to: REMOTE_FP, replyTo: "abc", file: "photo.png", payload: "body" };
  const original = ["send", "--reply-to", "abc", "--to", REMOTE_FP, "--attach", "photo.png"];
  const fallback = ["send", "--to", REMOTE_FP, "--attach", "photo.png"];
  const attempts: string[][] = [];
  let failure: Error;
  endpoint.call = async (args, text) => {
    attempts.push(args);
    assert.equal(text, delivery.payload);
    if (attempts.length === 1) throw failure;
    return { id: "sent" };
  };
  for (const stderr of [
    "letmeknow: no message has an id that begins abc\n",
    JSON.stringify({ code: "invalid_reply_reference", error: "unavailable parent" }),
    JSON.stringify({ code: "unknown_member", error: "catching up" }),
  ]) {
    attempts.length = 0;
    failure = Object.assign(new Error("CLI rejection"), { stderr });
    await endpoint.deliver(delivery);
    assert.deepEqual(attempts, [original, stderr.includes("unknown_member") ? original : fallback]);
  }
  for (failure of [
    new Error("could not read subprocess result"),
    new Error("no member of G_OWNER has a fingerprint that begins abc"),
    Object.assign(new Error("CLI failed"), { stderr: "letmeknow: session process closed the connection" }),
  ]) {
    attempts.length = 0;
    await assert.rejects(endpoint.deliver(delivery), failure);
    assert.deepEqual(attempts, [original]);
  }
});

test("replaying binding changes only rebuilds state", (t) => {
  const { bridge } = setup(t);
  const sync = t.mock.method(bridge as any, "syncTypingForConv");
  const stop = t.mock.method(bridge as any, "stopTyping");
  const conv = { chat_id: OWNER_CHAT, message_thread_id: 901 };
  const bind = { bind: conv, scope: "owner", fp: "agent", hc: "t1", owned: true };
  for (const entry of [bind, { reaped: conv }, { unbind: conv }, bind]) bridge["apply"](entry);
  assert.equal(bridge["bindingOfFp"].get("owner:agent")?.hc, "t1");
  assert.equal(sync.mock.callCount() + stop.mock.callCount(), 0);
  bridge["record"]({ unbind: conv });
  assert.equal(stop.mock.callCount(), 1);
});

test("a shared owner chat accepts resets only from the owner", async (t) => {
  const conv = { chat_id: GROUP_CHAT, message_thread_id: 8 };
  const { telegram, hc } = setup(t, { ownerChat: GROUP_CHAT, entries: [
    { bind: conv, scope: "owner", fp: "agent", hc: "t1", owned: true },
  ] });
  const reset = (actor: number) => telegram.bot.handleUpdate({ update_id: actor, message: {
    message_id: actor, date: 0, chat: chat(GROUP_CHAT), from: user(actor), is_topic_message: true,
    message_thread_id: 8, text: "/new", entities: [{ type: "bot_command", offset: 0, length: 4 }],
  } } as any);
  await reset(DAISY_CHAT);
  assert.deepEqual(hc.killed, []);
  await reset(OWNER_USER);
  assert.deepEqual(hc.killed, ["t1"]);
});

test("unbindIdleMs reaps at idleMs, forgets harness/context after unbindIdleMs, and spares busy or independent terminals", async (t) => {
  const { telegram, bridge, hc, wait, read } = setup(t, {
    idleMs: 1_000,
    unbindIdleMs: 10_000,
    entries: [
      { topicName: { chat_id: OWNER_CHAT, message_thread_id: 710 }, name: "Old Codex Topic" },
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 711 }, fp: "ext_fp", scope: "owner", group: "G_OWNER", owned: false },
    ],
  });

  // 1. Pin topic 710 to codex via /new codex and start a session.
  await telegram.bot.handleUpdate({
    update_id: 1,
    message: {
      message_id: 101, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER),
      is_topic_message: true, message_thread_id: 710, text: "/new codex",
      entities: [{ type: "bot_command", offset: 0, length: 4 }],
    },
  } as any);
  await telegram.bot.handleUpdate({
    update_id: 2,
    message: {
      message_id: 102, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER),
      is_topic_message: true, message_thread_id: 710, text: "start on codex",
    },
  } as any);
  await wait("owner-calls.jsonl", 1);
  assert.equal(hc.spawns.length, 1);
  assert.equal(hc.spawns[0]!.spec.labels.harness, "codex");
  const t1 = hc.spawns[0]!.addr;
  const fp1 = hc.spawns[0]!.fp;

  // 2. While t1 is busy (not reapable), even past unbindIdleMs it is neither killed nor unbound.
  const baseNow = Date.now();
  await bridge.reapIdle(baseNow + 20_000);
  assert.deepEqual(hc.killed, []);
  assert.equal(bridge["bindingOfConv"].get(`${OWNER_CHAT}:710`)?.harness, "codex");

  // 3. Once reapable at idleMs (< unbindIdleMs), t1 is reaped but codex binding stays resumable.
  hc.reapable.add(t1);
  await bridge.reapIdle(baseNow + 2_000);
  assert.deepEqual(hc.killed, [t1]);
  assert.equal(bridge["bindingOfConv"].get(`${OWNER_CHAT}:710`)?.harness, "codex");
  assert.equal(bridge["bindingOfConv"].get(`${OWNER_CHAT}:710`)?.hc, undefined);

  // 4. Past unbindIdleMs, the reaped codex binding is auto-unbound while the independent binding (711) stays intact.
  await bridge.reapIdle(baseNow + 15_000);
  assert.equal(bridge["bindingOfConv"].has(`${OWNER_CHAT}:710`), false);
  assert.equal(bridge["bindingOfConv"].get(`${OWNER_CHAT}:711`)?.fp, "ext_fp");

  // 5. Next message (even replying to old message 102) launches a fresh default agy session with topic name intact.
  await telegram.bot.handleUpdate({
    update_id: 3,
    message: {
      message_id: 103, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER),
      is_topic_message: true, message_thread_id: 710, text: "back after a day",
      reply_to_message: { message_id: 102 },
    },
  } as any);
  await wait("owner-calls.jsonl", 2);
  assert.equal(hc.spawns.length, 2);
  assert.equal(hc.spawns[1]!.spec.labels.harness, "agy");
  assert.equal(hc.spawns[1]!.spec.labels.where, "tg:Old Codex Topic");
  assert.equal(hc.spawns[1]!.spec.session, undefined);
  assert.notEqual(hc.spawns[1]!.fp, fp1);
  assert.ok(!hc.spawns[1]!.spec.argv.includes("--conversation"));
  assert.ok(read("lmk-state.jsonl").some((e) => e.unbind?.message_thread_id === 710));
});

test("unbindIdleMs lazily forgets stale bindings on arrival and preserves lastActiveMs across restart", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "tg-bot3-unbind-restart-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));

  const oldIso = new Date(Date.now() - 48 * 3600_000).toISOString();
  const recentIso = new Date(Date.now() - 60_000).toISOString();
  // Thread 720: last real user message 48h ago, plus a scheduled host send 1m ago (must NOT refresh activity).
  // Thread 721: last real user message 1m ago (must remain bound).
  const timelineSeed = [
    { seq: 1, t: oldIso, type: "telegram.message", conversation: { chat_id: OWNER_CHAT, message_thread_id: 720 }, payload: { message_id: 1, text: "old" } },
    { seq: 2, t: recentIso, type: "telegram.sent", conversation: { chat_id: OWNER_CHAT, message_thread_id: 720 }, request: { method: "sendMessage", text: "cron brief" }, response: { message_id: 2 } },
    { seq: 3, t: recentIso, type: "telegram.message", conversation: { chat_id: OWNER_CHAT, message_thread_id: 721 }, payload: { message_id: 3, text: "fresh" } },
  ];
  writeFileSync(path.join(dir, "timeline.jsonl"), timelineSeed.map((r) => JSON.stringify(r) + "\n").join(""));

  const env1 = setup(t, {
    dir,
    idleMs: 3600_000,
    unbindIdleMs: 24 * 3600_000,
    entries: [
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 720 }, fp: "old_codex_fp", scope: "owner", group: "G_OWNER", owned: true, harness: "codex", resumeId: "019a0000-0000-7000-8000-000000000720" },
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 721 }, fp: "fresh_codex_fp", scope: "owner", group: "G_OWNER", owned: true, harness: "codex", resumeId: "019a0000-0000-7000-8000-000000000721" },
    ],
  });

  // Without running reapIdle first, messaging 720 lazily unbinds stale codex and launches fresh agy.
  await env1.telegram.bot.handleUpdate({
    update_id: 10,
    message: {
      message_id: 201, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER),
      is_topic_message: true, message_thread_id: 720, text: "wake stale topic",
    },
  } as any);
  await env1.wait("owner-calls.jsonl", 1);
  assert.equal(env1.hc.spawns.length, 1);
  assert.equal(env1.hc.spawns[0]!.spec.labels.harness, "agy");
  assert.equal(env1.hc.spawns[0]!.spec.session, undefined);

  // Messaging 721 (< 24h old) still resumes its codex session.
  await env1.telegram.bot.handleUpdate({
    update_id: 11,
    message: {
      message_id: 202, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER),
      is_topic_message: true, message_thread_id: 721, text: "continue fresh topic",
    },
  } as any);
  await env1.wait("owner-calls.jsonl", 2);
  assert.equal(env1.hc.spawns.length, 2);
  assert.equal(env1.hc.spawns[1]!.spec.labels.harness, "codex");
  assert.equal(env1.hc.spawns[1]!.spec.session, "fresh_codex_fp");

  // Reap 720 with persisted lastActiveMs, restart bridge, and verify persisted lastActiveMs survives restart.
  const t720 = env1.hc.spawns[0]!.addr;
  env1.hc.reapable.add(t720);
  await env1.bridge.reapIdle(Date.now() + 4_000_000);
  await env1.bridge.stop();

  const env2 = setup(t, { dir, idleMs: 3600_000, unbindIdleMs: 24 * 3600_000 });
  const b720 = env2.bridge["bindingOfConv"].get(`${OWNER_CHAT}:720`);
  assert.ok(b720 && b720.harness === "agy" && !b720.hc);
  // Not expired yet at +1h, expired at +25h.
  await env2.bridge.reapIdle(b720.lastActiveMs + 3600_000);
  assert.equal(env2.bridge["bindingOfConv"].has(`${OWNER_CHAT}:720`), true);
  await env2.bridge.reapIdle(b720.lastActiveMs + 25 * 3600_000);
  assert.equal(env2.bridge["bindingOfConv"].has(`${OWNER_CHAT}:720`), false);
});

test("owned route retirement runs on /new, reapIdle unbind, and lazy unbind without touching bare or independent fps", async (t) => {
  let seq = 0;
  const { telegram, hc, bridge, wait, read } = setup(t, {
    idleMs: 1_000,
    unbindIdleMs: 10_000,
    entries: [
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 801 }, fp: "dev0/1111111111111111", scope: "owner", group: "G_OWNER", owned: true, lastActiveMs: Date.now() - 20_000 },
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 802 }, fp: "dev0/2222222222222222", scope: "owner", group: "G_OWNER", owned: false, lastActiveMs: Date.now() - 20_000 },
      { bind: { chat_id: OWNER_CHAT, message_thread_id: 803 }, fp: "legacy_bare_fp", scope: "owner", group: "G_OWNER", owned: true, lastActiveMs: Date.now() - 20_000 },
    ],
  });
  hc.nextFp = () => `dev0/000000000000000${++seq}`;

  // 1. Lazy unbind on message arrival retires owned route 801 and launches fresh route.
  await telegram.bot.handleUpdate({
    update_id: 1,
    message: { message_id: 10, date: 0, chat: chat(OWNER_CHAT), from: user(OWNER_USER), is_topic_message: true, message_thread_id: 801, text: "hi" },
  } as any);
  await wait("owner-calls.jsonl", 1);
  assert.deepEqual(read("owner-retires.jsonl"), [{ address: "dev0/1111111111111111" }]);

  // 2. /new retires the newly bound route.
  const boundFp = hc.spawns[0]!.fp;
  const res = await bridge.resetConversation({ chat_id: OWNER_CHAT, message_thread_id: 801 });
  assert.equal(res.ok, true);
  assert.deepEqual(read("owner-retires.jsonl"), [
    { address: "dev0/1111111111111111" },
    { address: boundFp },
  ]);

  // 3. reapIdle unbinds expired owned bare fp (803) without calling retire, and spares unowned route (802).
  await bridge.reapIdle(Date.now());
  assert.equal(bridge["bindingOfConv"].has(`${OWNER_CHAT}:803`), false);
  assert.equal(bridge["bindingOfConv"].has(`${OWNER_CHAT}:802`), true);
  assert.deepEqual(read("owner-retires.jsonl"), [
    { address: "dev0/1111111111111111" },
    { address: boundFp },
  ]);
});
