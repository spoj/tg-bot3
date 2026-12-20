import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Hc, type HcWatchEvent } from "../src/hc.ts";

function fakeHc(t: TestContext, body: string) {
  const dir = mkdtempSync(path.join(tmpdir(), "tg-fake-hc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, "calls");
  writeFileSync(log, "");
  const executable = path.join(dir, "fake-hc");
  writeFileSync(executable, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const cmd = args[0];
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const reply = (value) => console.log(JSON.stringify(value));
const fail = (kind, code = 1, message = "secret debug output") => {
  console.error(JSON.stringify({ error: { kind, message } }));
  process.exitCode = code;
};
${body}
`, { mode: 0o700 });
  return {
    hc: new Hc(executable),
    calls: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as string[]),
  };
}

test("hc runs direct argv and retries only a confirmed name collision", async (t) => {
  const { hc, calls } = fakeHc(t, `
const i = args.indexOf("--name");
const name = i < 0 ? undefined : args[i + 1];
if (cmd !== "run") throw new Error("expected run");
if (!name || name === "topic-15") reply({ address: "t1" });
else if (name === "bad-json") console.log("secret debug output");
else if (name === "no-address") reply({});
else {
  if (name === "collision-with-output") reply({ address: "t2" });
  fail(name.startsWith("collision") ? "name_taken" : "registry_save_failed");
}
`);
  const spec = {
    cwd: "/cwd with spaces", labels: { owner: "tg-bot3", where: "tg:topic" },
    env: { TG_CONTEXT: "/prompt path" }, argv: ["pi", "--append-system-prompt", "secret message\n$(false)"],
  };
  assert.equal(await hc.spawn({ ...spec, name: "Topic #15" }), "t1");
  assert.deepEqual(calls()[0], [
    "run", "--bg", "--json", "--no-parent", "--outlive-parent", "--no-notify", "--cwd", spec.cwd,
    "--label", "owner=tg-bot3", "--label", "where=tg:topic", "--name", "topic-15",
    "--", "env", "TG_CONTEXT=/prompt path", ...spec.argv,
  ]);
  for (const name of ["bad-json", "no-address", "uncertain", "collision-with-output"]) {
    await assert.rejects(hc.spawn({ ...spec, name }), { message: "Could not confirm the hc terminal launch." });
  }
  assert.equal(await hc.spawn({ ...spec, name: "collision" }), "t1");
  assert.deepEqual(calls().map(args => args.includes("--name") ? args[args.indexOf("--name") + 1] : "unnamed"),
    ["topic-15", "bad-json", "no-address", "uncertain", "collision-with-output", "collision", "unnamed"]);
});

test("hc send waits for initial status, without waiting for an already working agent", async (t) => {
  const { hc, calls } = fakeHc(t, `
const address = args.at(cmd === "send" ? -2 : -1);
if (cmd === "get") reply({
  address, state: "live", status: address === "t_working" ? { state: "working" } : null,
  created_ms: address === "t_custom" ? Date.now() - 10_000 : Date.now(),
  labels: address === "t_custom" ? {} : { "status-reporting": "1" },
});
else if (cmd === "wait") reply({ terminal: address, reason: "timeout", status: "working", ended: false });
else if (cmd === "send") reply({ turn: 2, status: "working", started: false });
else throw new Error("unexpected command");
`);
  const signal = new AbortController().signal;
  const prompt = "--force\nhello; $USER\n";
  await hc.send("t_booting", prompt, signal);
  await hc.send("t_working", prompt, signal);
  await hc.send("t_custom", prompt, signal);
  const args = calls();
  assert.deepEqual(args.map(call => call[0]), ["get", "wait", "get", "send", "get", "send", "get", "get", "send"]);
  assert.deepEqual(args[1], ["wait", "--json", "--timeout", "1", "--", "t_booting"]);
  for (const address of ["t_booting", "t_working", "t_custom"]) {
    assert.deepEqual(args.find(a => a[0] === "send" && a[3] === address), ["send", "--json", "--", address, prompt]);
  }
});

test("hc never sends when readiness fails, the terminal exits, or the terminal is blocked", async (t) => {
  const { hc, calls } = fakeHc(t, `
const address = args.at(-1);
if (cmd === "get") {
  if (address === "t_bad_get") fail("other");
  else if (address === "t_missing") fail("not_found", 3);
  else reply({
    address, state: address === "t_finished" ? "finished" : "live",
    argv: ["secret command line"],
    status: address === "t_blocked" ? { state: "blocked", msg: "secret dialog" } : null,
    labels: { "status-reporting": "1" },
    created_ms: address === "t_expired" ? 1 : Date.now(),
  });
} else if (cmd === "wait") {
  if (address === "t_exit") reply({ terminal: address, reason: "exit", status: null });
  else if (address === "t_startup_blocked") reply({ terminal: address, reason: "status", status: "blocked" });
  else console.log("secret detail");
}
`);
  for (const [address, message] of [
    ["t_expired", "The hc terminal did not report readiness; message was not sent."],
    ["t_exit", "The hc terminal is no longer running."],
    ["t_finished", "The hc terminal is no longer running."],
    ["t_missing", "The hc terminal is no longer running."],
    ["t_blocked", "The hc terminal is blocked. Resolve its dialog before sending."],
    ["t_startup_blocked", "The hc terminal is blocked. Resolve its dialog before sending."],
    ["t_bad_get", "Could not check the hc terminal."],
    ["t_bad_wait", "Could not check hc readiness; message was not sent."],
  ]) {
    await assert.rejects(hc.send(address, "secret message", new AbortController().signal), { message });
  }
  assert.ok(!calls().some(call => call[0] === "send"));
});

test("hc does not replay ambiguous sends or expose prompt text, stdout, or stderr in errors", async (t) => {
  const { hc, calls } = fakeHc(t, `
const address = args.at(cmd === "send" ? -2 : -1);
if (cmd === "get") reply({ address, state: "live", status: "idle" });
else if (cmd === "send") {
  if (address === "t_rejected") fail("blocked", 9);
  else if (address === "t_racing_exit") fail("finished", 11);
  else if (address === "t_bad_json") console.log("secret malformed result");
  else if (address === "t_missing_turn") reply({});
  else if (address === "t_hang") setInterval(() => {}, 1000);
  else fail("other");
}
`);
  const unknown = "Could not confirm hc delivery. Check the terminal before retrying.";
  for (const [address, message] of [
    ["t_rejected", "The hc terminal is blocked. Resolve its dialog before sending."],
    ["t_racing_exit", "The hc terminal is no longer running."],
    ["t_bad_json", unknown], ["t_missing_turn", unknown], ["t_unknown", unknown],
  ]) {
    await assert.rejects(hc.send(address, "secret message", new AbortController().signal), { message });
  }
  const controller = new AbortController();
  const deadline = AbortSignal.timeout(5_000);
  const sent = assert.rejects(hc.send("t_hang", "secret message", AbortSignal.any([controller.signal, deadline])), { message: unknown });
  while (!calls().some(call => call[0] === "send" && call[3] === "t_hang")) await sleep(10, undefined, { signal: deadline });
  controller.abort();
  await sent;
  const destinations = calls().filter(call => call[0] === "send").map(call => call[3]);
  assert.deepEqual(destinations, ["t_rejected", "t_racing_exit", "t_bad_json", "t_missing_turn", "t_unknown", "t_hang"]);
});

test("hc idle reap guards hold, monitors, and live children from full snapshots", async (t) => {
  const { hc, calls } = fakeHc(t, `
const address = args.at(-1);
if (cmd === "get") reply({
  address, state: "live", status: address === "t_active" ? "working" : "idle",
  labels: address === "t_held" ? { hold: "yes" } : address === "t_watched" ? { monitors: "1" } : { hold: "false" },
});
else if (cmd === "events") {
  if (address === "t_events_error") fail("unknown");
  else {
    const state = address === "t_parent" ? "live" : "finished";
    reply({ seq: 4, terminals: [{ address: "t_child", state, parent: address }] });
    setInterval(() => {}, 1000);
  }
}
`);
  for (const address of ["t_active", "t_held", "t_watched", "t_parent"]) assert.equal(await hc.isReapable(address), false);
  assert.equal(await hc.isReapable("t_finished_child"), true);
  await assert.rejects(hc.isReapable("t_events_error"), { message: "Could not check for live hc children." });
  assert.deepEqual(calls().filter(args => args[0] !== "get"), [
    ["events", "--json", "--children-of", "t_parent"],
    ["events", "--json", "--children-of", "t_finished_child"],
    ["events", "--json", "--children-of", "t_events_error"],
  ]);
});

test("hc missed-event snapshot keeps labels and discards statuses at or before its sequence", async (t) => {
  const { hc } = fakeHc(t, `
const terminal = { address: "t1", state: "live", status: "idle", labels: { bot: "tg", conv: "1:2", run: "r1" } };
reply({ channel: null, seq: 3, terminals: [terminal] });
reply({ method: "missed", params: { seq: 7, terminals: [{ ...terminal, status: { state: "working" } }] } });
reply({ method: "event", params: { seq: 6, terminal: "t1", type: "status", data: { status: "done" } } });
reply({ method: "event", params: { seq: 8, terminal: "t1", type: "status", data: { status: "idle" } } });
setInterval(() => {}, 1000);
`);
  const events: HcWatchEvent[] = [];
  const deadline = AbortSignal.timeout(5_000);
  const sub = hc.watchEvents({ bot: "tg" }, (event) => events.push(event), { signal: deadline });
  t.after(() => sub.close());
  while (!events.some(event => event.type === "status")) await sleep(10, undefined, { signal: deadline });
  assert.deepEqual(events.map(event => event.type === "snapshot" ? {
    type: event.type, status: event.terminals[0].status, labels: event.terminals[0].labels,
  } : event), [
    { type: "snapshot", status: { state: "idle" }, labels: { bot: "tg", conv: "1:2", run: "r1" } },
    { type: "snapshot", status: { state: "working" }, labels: { bot: "tg", conv: "1:2", run: "r1" } },
    { type: "status", address: "t1", status: { state: "idle" } },
  ]);
});
