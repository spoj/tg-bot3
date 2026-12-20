import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Bridge, formatWhereLabel, type BridgeConfig } from "../src/bridge.ts";
import type { HcClient, HcTerminal, HcWatchEvent, SpawnSpec } from "../src/hc.ts";
import { Telegram } from "../src/telegram.ts";
import { conversation, Timeline, type Conversation } from "../src/timeline.ts";

class FakeHc implements HcClient {
  spawns: SpawnSpec[] = [];
  terminals = new Map<string, HcTerminal>();
  killed: string[] = [];
  keysSent: string[][] = [];
  inputs: { address: string; text: string }[] = [];
  onSpawn?: (term: HcTerminal) => void;
  event = (_event: HcWatchEvent) => {};

  watchEvents(labels: Record<string, string> | undefined, fn: (e: HcWatchEvent) => void) {
    assert.deepEqual(labels, { owner: "tg-bot3", bot: "test" });
    this.event = fn;
    this.snapshot();
    return { close: () => { this.event = () => {}; } };
  }

  snapshot() {
    this.event({ type: "snapshot", terminals: [...this.terminals.values()] });
  }

  async spawn(spec: SpawnSpec) {
    const address = `t${this.spawns.push(spec)}`;
    const terminal: HcTerminal = { address, state: "live", labels: { ...spec.labels }, status: { state: "idle" } };
    this.terminals.set(address, terminal);
    this.onSpawn?.(terminal);
    this.event({ type: "created", terminal });
    return address;
  }

  async get(address: string) { return this.terminals.get(address) ?? null; }
  async send(address: string, text: string, _signal: AbortSignal, beforeSend: (term: HcTerminal) => void) {
    beforeSend(this.terminals.get(address)!);
    this.inputs.push({ address, text });
  }
  async keys(address: string, keys: string[]) {
    this.keysSent.push(keys);
    this.terminals.get(address)!.title = keys.slice(8, -1).map(k => k === "space" ? " " : k).join("");
  }
  async label(address: string, changes: Record<string, string>) {
    const term = this.terminals.get(address)!;
    term.labels = { ...term.labels, ...changes };
    this.event({ type: "labels", address, labels: term.labels });
  }
  status(address: string, state: string) {
    this.terminals.get(address)!.status = { state };
    this.event({ type: "status", address, status: { state } });
  }
  async isReapable(address: string) {
    const term = this.terminals.get(address)!;
    return !term.labels?.hold && ["done", "idle"].includes(term.status?.state ?? "");
  }
  async killAndRemove(address: string) {
    this.killed.push(address);
    this.terminals.delete(address);
    this.event({ type: "ended", address });
  }
  caller(hc = "t1") { return { hc, run: this.terminals.get(hc)!.labels!.run }; }
  update(i: number) {
    assert.match(this.inputs[i].text, /^\[Telegram\] /);
    return JSON.parse(this.inputs[i].text.slice("[Telegram] ".length));
  }
}

const owner = conversation(10, 77);
const other = conversation(20, 77);
const group = conversation(-100, 7);
const user = (id: number) => ({ id, is_bot: false, first_name: "U" });

function setup(t: TestContext, config: Partial<BridgeConfig> = {}, journal?: object[]) {
  const dir = mkdtempSync(path.join(tmpdir(), "tg-topics-"));
  const file = (name: string) => path.join(dir, name);
  const state = () => JSON.parse(readFileSync(file("sessions.json"), "utf8"));
  writeFileSync(file("allowed.json"), "[10,20,-100]");
  writeFileSync(file("AGENTS.md"), "# Topic rules\nBe brief.");
  if (journal) writeFileSync(file("lmk-state.jsonl"), journal.map(e => JSON.stringify(e) + "\n").join("") + '{"partial":');
  const hc = new FakeHc();
  const requests: Array<[string, any]> = [];
  const timeline = new Timeline(file("timeline.jsonl"));
  let bridge: Bridge;
  const telegram = new Telegram({
    token: "1:x", timeline, allowedPath: file("allowed.json"), attachmentsDir: file("attachments"),
    canReset: (conv, id) => bridge.acceptsSender(conv, id, true),
    onNew: (conv, harness) => bridge.resetConversation(conv, harness),
  });
  telegram.bot.botInfo = { id: 1, is_bot: true, first_name: "Bot", username: "the_bot" } as any;
  telegram.bot.api.config.use(async (_prev, method, params) => {
    if (method === "getChatAdministrators") return { ok: true, result: [{ status: "creator", user: user(10) }] } as any;
    requests.push([method, params]);
    const result = method === "sendPoll" ? { poll: { id: "poll" }, message_id: 80 }
      : method === "createForumTopic" ? { message_thread_id: 90 } : { message_id: 50 };
    return { ok: true, result } as any;
  });
  const start = () => {
    bridge = new Bridge({
      cwd: dir, botLabel: "test", owner: { chat: 10, user: 10 }, harness: "pi",
      reapIntervalMs: 0, typingIntervalMs: 0, idleMs: 1_000, agyBrainDir: file("brain"),
      codexSessionsDir: file("codex"), ...config,
    }, dir, telegram, hc);
    bridge.start();
  };
  timeline.subscribe(r => bridge.handleRecord(r));
  start();
  t.after(async () => {
    await bridge.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const drain = async () => {
    while (bridge["queues"].size) await Promise.allSettled(bridge["queues"].values());
  };
  const restart = async () => { await bridge.stop(); start(); await drain(); };
  let id = 0;
  const update = async (fields: object, conv: Conversation = owner, sender?: number) => {
    const chat = conv.chat_id > 0 ? { type: "private", id: conv.chat_id } : { type: "supergroup", is_forum: true, id: conv.chat_id };
    const message = {
      message_id: ++id, date: 0, chat, from: user(sender ?? (conv.chat_id > 0 ? conv.chat_id : 10)),
      is_topic_message: !!conv.message_thread_id, message_thread_id: conv.message_thread_id, ...fields,
    };
    await telegram.bot.handleUpdate({ update_id: id, message } as any);
  };
  const say = async (text: string, conv?: Conversation) => { await update({ text }, conv); await drain(); };
  const reset = (arg: string, conv?: Conversation, sender?: number) => update({
    text: `/new ${arg}`, entities: [{ type: "bot_command", offset: 0, length: 4 }],
  }, conv, sender);
  return { hc, file, state, requests, telegram, timeline, get bridge() { return bridge; }, update, say, reset, drain, restart };
}

test("bursts serialize per topic, files stay local, replies require the current managed launch", async t => {
  const e = setup(t, { harness: "agy" });
  const { hc } = e;
  await Promise.all([e.update({ text: "first" }), e.update({ text: "/run\n\u001b[31m" })]);
  await e.drain();
  assert.equal(hc.spawns.length, 1);
  assert.deepEqual(hc.inputs.map(i => i.address), ["t1", "t1"]);
  assert.deepEqual([hc.update(0).message.text, hc.update(1).message.text], ["first", "/run\n\u001b[31m"]);
  assert.doesNotMatch(hc.inputs[1].text, /[\n\x1b]/);
  const spec = hc.spawns[0];
  assert.equal(spec.labels.conv, "10:77");
  assert.equal(spec.labels["status-reporting"], "1");
  assert.equal(spec.env?.TG_BOT3_RUN, spec.labels.run);
  assert.equal(spec.env?.TG_BOT3_SOCKET, e.file("host.sock"));
  assert.ok(statSync(spec.env!.TG).mode & 0o100);
  const prompt = spec.env!.AGY_PROMPT_FILE;
  assert.equal(statSync(prompt).mode & 0o777, 0o600);
  assert.equal(statSync(e.file("sessions.json")).mode & 0o777, 0o600);
  assert.match(readFileSync(prompt, "utf8"), /Be brief\.[\s\S]+chat_id 10, message_thread_id 77[\s\S]+"\$TG" --attach/);
  e.timeline.publish({ type: "telegram.message", conversation: other, payload: { from: user(20), voice: {} },
    meta: { private: true, user_content: true, allowed_sender: true }, attachments: [{ path: "/tmp/local.ogg" }] });
  await e.drain();
  assert.equal(hc.inputs[2].address, "t2");
  assert.deepEqual(hc.update(2).attachments, [{ path: "/tmp/local.ogg" }]);
  await assert.rejects(e.bridge.reply({ ...hc.caller(), hc: "t2" }, { content: "wrong" }), /Unknown/);
  await assert.rejects(e.bridge.reply(hc.caller(), { content: 'tg: {"method":"sendMessage","chat_id":20}' }), /outside/);
  assert.equal(e.requests.length, 0);
  await e.bridge.reply(hc.caller("t2"), { content: "answer", replyTo: 32 });
  assert.deepEqual(e.requests[0], ["sendMessage", { chat_id: 20, message_thread_id: 77, text: "answer", parse_mode: "HTML",
    reply_parameters: { message_id: 32, allow_sending_without_reply: true } }]);
  e.timeline.publish({ type: "telegram.message", conversation: owner, payload: { from: user(10), message_id: 3 },
    meta: { private: true, user_content: true, allowed_sender: true }, attachments: [{ failure: "private details" }] });
  assert.equal(hc.inputs.length, 3);
  assert.match(e.requests.at(-1)![1].text, /Could not download/);
});

test("shared owner chat restricts wake and /new; reactions, service updates and undirected chatter stay quiet", async t => {
  const e = setup(t, { owner: { chat: group.chat_id, user: 10 } });
  const mention = { text: "@the_bot hi", entities: [{ type: "mention", offset: 0, length: 8 }] };
  await e.update(mention, group, 20);
  await e.update({ text: "hello" }, group, 10);
  await e.update({ forum_topic_created: { name: "Topic", icon_color: 0 } }, group, 10);
  await e.drain();
  assert.deepEqual(e.hc.spawns, []);
  await e.update(mention, group, 10);
  await e.drain();
  assert.equal(e.hc.terminals.get("t1")?.labels?.where, "tg:Topic");
  await e.reset("claude", group, 20);
  await e.update({ forum_topic_edited: { name: "Updated" } }, group, 10);
  e.timeline.publish({ type: "telegram.message_reaction", conversation: group, payload: { user: user(10) }, meta: { allowed_sender: true } });
  await e.drain();
  assert.deepEqual(e.hc.killed, []);
  assert.equal(e.hc.inputs.length, 1);
  await e.reset("claude", group, 10);
  assert.deepEqual(e.hc.killed, ["t1"]);
});

test("owner-only mode excludes other allowed chats and scheduled wakes", async t => {
  const e = setup(t, { ownerOnly: true });
  await e.say("hi", other);
  await e.reset("claude", other);
  assert.throws(() => e.timeline.publish({ type: "wake", conversation: other, message: "no" }), /Owner-only/);
  assert.equal(e.hc.spawns.length, 0);
  await e.say("hi", owner);
  assert.equal(e.hc.spawns.length, 1);
});

test("reset is durable, replies to old messages follow the new topic agent, scheduled sends don't wake it", async t => {
  const e = setup(t);
  await e.say("first");
  const old = e.hc.caller();
  await e.reset("unknown");
  assert.match(e.requests.at(-1)![1].text, /Unknown harness/);
  assert.deepEqual(e.hc.killed, []);
  await e.reset("CLAUDE");
  await e.restart();
  await assert.rejects(e.bridge.reply(old, { content: "late" }), /retired/);
  await e.telegram.send(owner, { method: "sendMessage", text: "schedule" });
  assert.equal(e.hc.spawns.length, 1);
  await e.update({ text: "followup", reply_to_message: { message_id: 3, text: "first" } });
  await e.drain();
  assert.equal(e.hc.spawns[1].labels.harness, "claude");
  assert.equal(e.hc.update(1).message.reply_to_message.text, "first");
  await e.reset("");
  e.timeline.publish({ type: "wake", conversation: owner, message: "reminder" });
  await e.drain();
  assert.equal(e.hc.spawns[2].labels.harness, "pi");
  assert.equal(e.hc.update(2).message, "reminder");
  await e.bridge.reply(e.hc.caller("t3"), { content: 'tg: {"method":"sendPoll","question":"q"}' });
  await e.restart();
  await e.telegram.bot.handleUpdate({ update_id: 60, poll_answer: { poll_id: "poll", user: user(10), option_ids: [1] } } as any);
  await e.drain();
  assert.equal(e.hc.inputs.at(-1)?.address, "t3");
  assert.equal(e.hc.update(3).poll_answer.poll_id, "poll");
});

test("never send, label, reply through, or kill an unrelated terminal reusing a stored address", async t => {
  const e = setup(t);
  await e.say("hi");
  const stale = e.hc.caller();
  await e.hc.label("t1", { run: "other" });
  await e.restart();
  await assert.rejects(e.bridge.reply(stale, { content: "late" }), /no longer live/);
  await e.update({ forum_topic_edited: { name: "new" } });
  await e.say("next");
  assert.equal(e.hc.inputs[1].address, "t2");
  assert.equal(e.hc.terminals.get("t1")?.labels?.where, undefined);
  await e.hc.label("t2", { bot: "different" });
  await e.bridge.resetConversation(owner);
  assert.deepEqual(e.hc.killed, []);
  await e.say("again");
  e.hc.terminals.get("t3")!.parent = "unrelated";
  await e.bridge.reapIdle(Date.now() + 10_000);
  assert.deepEqual(e.hc.killed, []);
});

test("restart reuses the live terminal; a missing or reaped one resumes; busy sessions survive idle expiry", async t => {
  const e = setup(t, { unbindIdleMs: 10_000 });
  await e.update({ forum_topic_created: { name: "Travel", icon_color: 0 } });
  await e.reset("claude");
  await e.say("go");
  const id = e.state().topics["10:77"].session.resumeId;
  await e.restart();
  await e.say("more");
  assert.equal(e.hc.inputs[1].address, "t1");
  e.hc.status("t1", "working");
  await e.bridge.reapIdle(Date.now() + 20_000);
  assert.deepEqual(e.hc.killed, []);
  e.hc.status("t1", "done");
  await e.bridge.reapIdle(Date.now() + 2_000);
  assert.deepEqual(e.hc.killed, ["t1"]);
  await e.restart();
  await e.say("resume");
  assert.deepEqual(e.hc.spawns[1].argv.slice(-2), ["--resume", id]);
  e.hc.terminals.delete("t2");
  await e.say("unexpected exit");
  assert.deepEqual(e.hc.spawns[2].argv.slice(-2), ["--resume", id]);
  await e.bridge.reapIdle(Date.now() + 20_000);
  await e.say("fresh");
  assert.equal(e.hc.spawns[3].labels.harness, "pi");
  assert.equal(e.hc.spawns[3].labels.where, "tg:Travel");
});

test("unbinding an expired session also works on the first incoming message after restart", async t => {
  const e = setup(t, { unbindIdleMs: 5_000 });
  await e.say("hi");
  const old = e.state();
  const before = old.topics["10:77"].session;
  before.lastActiveMs -= 50_000;
  writeFileSync(e.file("sessions.json"), JSON.stringify(old));
  await e.restart();
  await e.telegram.send(owner, { method: "sendMessage", text: "scheduled" });
  await e.say("again");
  assert.deepEqual(e.hc.killed, ["t1"]);
  assert.notEqual(e.state().topics["10:77"].session.resumeId, before.resumeId);
});

test("Codex naming honors user and agent topic edits, stale reply context, and resumes after reap", async t => {
  const names: string[] = [];
  const id = "11111111-1111-7111-8111-111111111111";
  const e = setup(t, { harness: "custom", harnesses: { custom: { preset: "codex", bin: "alternate" } },
    nameCodexThread: async ({ name, threadId }) => { assert.equal(threadId, id); names.push(name); } });
  e.hc.onSpawn = term => Object.assign(term, { title: id, turn: 0, status: { app: "codex", state: "idle" } });
  const reply_to_message = { message_id: 1, forum_topic_created: { name: "/new codex", icon_color: 1 } };
  await e.update({ text: "first", reply_to_message });
  await e.drain();
  assert.deepEqual(e.hc.keysSent, [[..."/rename", "space", "t", "g", "space", "7", "7", "enter"]]);
  assert.equal(e.hc.spawns[0].argv[0], "alternate");
  assert.ok(!e.hc.spawns[0].argv.includes("resume"));
  assert.deepEqual(names, []);
  await e.bridge.reply(e.hc.caller(), { content: 'tg: {"method":"editForumTopic","name":"School"}' });
  await e.update({ text: "more", reply_to_message });
  await e.drain();
  assert.deepEqual(names, ["School"]);
  assert.equal(e.hc.terminals.get("t1")?.labels?.where, "tg:School");
  await e.update({ forum_topic_edited: { name: "Names → /new" } });
  await e.drain();
  assert.equal(names.at(-1), "Names → /new");
  await e.bridge.reapIdle(Date.now() + 2_000);
  await e.say("resume");
  assert.equal(e.hc.spawns[1].argv[1], "resume");
  assert.equal(e.hc.spawns[1].argv.at(-1), id);
  assert.equal(e.hc.keysSent.length, 1);
  assert.equal(formatWhereLabel("tg:already"), "tg:already");
});

test("AGY discovers the session from its launch marker before resuming", async t => {
  const e = setup(t, { harness: "agy" });
  await e.say("go");
  const uuid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const log = e.file(`brain/${uuid}/.system_generated/logs`);
  mkdirSync(log, { recursive: true });
  writeFileSync(path.join(log, "transcript.jsonl"), JSON.stringify({ text: `tg-bot3-run:${e.hc.caller().run}` }));
  await e.bridge.reapIdle(Date.now() + 2_000);
  await e.say("go on");
  const args = e.hc.spawns[1].argv;
  assert.equal(args[args.indexOf("--conversation") + 1], uuid);
});

test("typing follows only managed working terminals, including pre-bind events and reconnected snapshots", async t => {
  const e = setup(t, { typingIntervalMs: 30, typingPostSendDelayMs: 100 });
  const typing = () => e.requests.filter(([m]) => m === "sendChatAction").length;
  e.hc.onSpawn = term => { term.status = { state: "working" }; };
  await e.say("start");
  assert.equal(typing(), 1);
  await e.bridge.reply(e.hc.caller(), { content: "done" });
  e.hc.status("t1", "done");
  await sleep(50);
  assert.equal(typing(), 1);
  e.hc.status("t1", "working");
  await e.restart();
  assert.equal(typing(), 2);
  e.hc.event({ type: "disconnected" });
  await sleep(50);
  assert.equal(typing(), 2);
  e.hc.snapshot();
  assert.equal(typing(), 3);
  await e.reset("");
  await sleep(50);
  assert.equal(typing(), 3);
});

test("idle command coalesces managed completions and rechecks holds and work", async t => {
  const e = setup(t, { idleCommandDelayMs: 20, idleCommand: [process.execPath, "-e", 'require("node:fs").appendFileSync("idle", "1")'] });
  await e.say("one");
  await e.say("two", other);
  assert.equal(e.hc.spawns[0].env?.TG_BOT3_IDLE_COMMAND, "1");
  await e.hc.label("t2", { hold: "1" });
  const complete = () => {
    for (const id of ["t1", "t2"]) { e.hc.status(id, "working"); e.hc.status(id, "done"); }
  };
  complete();
  e.hc.status("t1", "working");
  await sleep(60);
  assert.ok(!existsSync(e.file("idle")));
  complete();
  for (let i = 0; i < 100 && !existsSync(e.file("idle")); i++) await sleep(10);
  assert.equal(readFileSync(e.file("idle"), "utf8"), "1");
});

test("one-time migration retains managed history and queued inputs but never routes to independent agents", async t => {
  const item = { conv: owner, said: true, payload: '{"message":{"text":"persisted"}}', file: "/tmp/file", tgMessageId: 3 };
  const e = setup(t, {}, [
    { bind: owner, owned: true, sessionId: "saved", fp: "previous", hc: "gone" },
    { topicName: owner, name: "Projects" }, { bind: other, owned: false, fp: "independent" },
    { nextHarness: group, harness: "claude" },
    { pending: { ...item, seq: 1 } }, { delivered: 1 }, { pending: { ...item, seq: 2 } },
  ]);
  await e.drain();
  assert.equal(e.hc.inputs.length, 1);
  assert.equal(e.hc.update(0).attachments[0].path, "/tmp/file");
  assert.equal(e.hc.spawns[0].labels.where, "tg:Projects");
  assert.equal(e.hc.spawns[0].argv[2], "saved");
  assert.deepEqual(e.state().pending, {});
  await e.restart();
  assert.equal(e.hc.inputs.length, 1);
  await e.say("hi", other);
  assert.equal(e.hc.spawns.length, 2);
  await e.update({ text: "@the_bot hi", entities: [{ type: "mention", offset: 0, length: 8 }] }, group);
  await e.drain();
  assert.equal(e.hc.spawns[2].labels.harness, "claude");
});

test("startup drains idle pre-upgrade terminals and retains the topic and session", async t => {
  const e = setup(t, { reapIntervalMs: 60_000 }, [
    { bind: owner, owned: true, harness: "pi", resumeId: "prior", hc: "old" },
  ]);
  e.hc.terminals.set("old", { address: "old", state: "live", status: { state: "done" },
    labels: { owner: "tg-bot3", bot: "test", conv: "10:77", where: "tg:Notes" } });
  await e.drain();
  assert.deepEqual(e.hc.killed, ["old"]);
  assert.equal(e.hc.spawns.length, 0);
  await e.say("continue");
  assert.equal(e.hc.spawns[0].argv[2], "prior");
  assert.equal(e.hc.spawns[0].labels.where, "tg:Notes");
});

test("cutover never sends to the previous wrapper or resumes a busy session twice", async t => {
  t.mock.method(console, "error", () => {});
  const e = setup(t, {}, [{ bind: owner, owned: true, harness: "pi", resumeId: "old", hc: "previous" }]);
  e.hc.terminals.set("previous", { address: "previous", state: "live", status: { state: "working" },
    labels: { owner: "tg-bot3", bot: "test", conv: "10:77" } });
  await e.say("hi");
  assert.deepEqual(e.hc.inputs, []);
  assert.deepEqual(e.hc.killed, []);
  assert.match(e.requests[0][1].text, /still busy/);
  e.hc.status("previous", "idle");
  await e.say("again");
  assert.deepEqual(e.hc.killed, ["previous"]);
  assert.equal(e.hc.spawns[0].argv[2], "old");
});

test("shutdown during readiness leaves unsent input queued for the same terminal", async t => {
  const e = setup(t);
  const booting = Promise.withResolvers<void>();
  const send = e.hc.send.bind(e.hc);
  e.hc.send = async (_address, _text, signal) => {
    booting.resolve();
    await sleep(10_000, undefined, { signal });
  };
  await e.update({ text: "pending" });
  await booting.promise;
  await e.bridge.stop();
  assert.equal(Object.keys(e.state().pending).length, 1);
  e.hc.send = send;
  await e.restart();
  assert.equal(e.hc.spawns.length, 1);
  assert.equal(e.hc.update(0).message.text, "pending");
  assert.deepEqual(e.state().pending, {});
});

test("ownership changes during startup and child checks cancel send and reap", async t => {
  t.mock.method(console, "error", () => {});
  const e = setup(t);
  const send = e.hc.send.bind(e.hc);
  e.hc.send = async (...args) => {
    await e.hc.label(args[0], { run: "different" });
    return send(...args);
  };
  await e.say("do not deliver");
  assert.equal(e.hc.inputs.length, 0);
  await e.hc.label("t1", { run: e.hc.spawns[0].labels.run });
  e.hc.isReapable = async address => {
    await e.hc.label(address, { bot: "other" });
    return true;
  };
  await e.bridge.reapIdle(Date.now() + 2_000);
  assert.deepEqual(e.hc.killed, []);
});

test("restart resumes queued delivery but never retries an ambiguous send", async t => {
  t.mock.method(console, "error", () => {});
  const e = setup(t);
  await e.bridge.stop();
  await e.update({ text: "queued" });
  assert.deepEqual(e.hc.inputs, []);
  let attempts = 0;
  e.hc.send = async (address, _text, _signal, beforeSend) => {
    beforeSend(e.hc.terminals.get(address)!);
    assert.deepEqual(e.state().pending, {});
    attempts++;
    throw new Error("Cannot confirm delivery");
  };
  await e.restart();
  assert.equal(attempts, 1);
  assert.match(e.requests[0][1].text, /Cannot confirm delivery/);
  assert.deepEqual(e.state().pending, {});
  await e.restart();
  assert.equal(attempts, 1);
});
