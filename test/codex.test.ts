import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { nameCodexThread, nameFreshCodex } from "../src/codex.ts";
import type { HcTerminal } from "../src/hc.ts";

const threadId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

test("only a fresh idle Codex receives the numeric rename, once, before confirmation", async () => {
  const idle: HcTerminal = {
    address: "t1", state: "live", status: { state: "idle", app: "codex" }, turn: 0, title: threadId,
  };
  const snapshots = [
    { ...idle, status: null }, { ...idle, title: "starting" }, idle, idle, { ...idle, title: "tg -123" },
  ];
  const calls: string[][] = [];
  const hc = {
    get: async () => snapshots.shift() ?? null,
    keys: async (address: string, keys: string[]) => {
      assert.equal(snapshots.length, 2);
      calls.push([address, ...keys]);
    },
  };
  const signal = new AbortController().signal;
  assert.deepEqual(await nameFreshCodex(hc, "t1", -123, signal, () => true), { threadId, name: "tg -123" });
  assert.deepEqual(calls, [["t1", ..."/rename", "space", "t", "g", "space", ..."-123", "enter"]]);
  snapshots.push({ ...idle, turn: 1 }, idle);
  await assert.rejects(nameFreshCodex(hc, "t1", -123, signal, () => true), /initial Codex title/);
  await assert.rejects(nameFreshCodex(hc, "t1", -123, signal, () => false), /initial Codex title/);
  await assert.rejects(nameFreshCodex(hc, "t1", NaN, signal, () => true), /numeric topic/);
  assert.equal(calls.length, 1);
});

function fakeCodex(t: TestContext) {
  const cwd = mkdtempSync(path.join(tmpdir(), "tg-bot3-codex-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const bin = path.join(cwd, "fake-codex.mjs");
  writeFileSync(bin, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv.slice(2).join(" ") !== "app-server --stdio") process.exit(1);
for await (const line of createInterface({ input: process.stdin })) {
  appendFileSync("requests.jsonl", line + "\\n");
  const { id, method, params } = JSON.parse(line);
  if (id == null) continue;
  console.log(JSON.stringify({ method: "notification" }));
  if (params.name === "reject") {
    console.log(JSON.stringify({ id, error: { message: "private server response" } }));
  } else {
    console.log(JSON.stringify({ id, result: {} }));
  }
}
`, { mode: 0o700 });
  const readRequests = () => readFileSync(path.join(cwd, "requests.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  return { opts: { bin, cwd, signal: new AbortController().signal }, readRequests };
}

test("Codex only renames saved threads, without starting them or editing settings", async (t) => {
  const { opts, readRequests } = fakeCodex(t);
  const { bin } = opts;
  const name = '名字 "quoted" $HOME';
  await nameCodexThread({ ...opts, threadId, name });
  const requests = readRequests();
  assert.deepEqual(requests.map(r => r.method), ["initialize", "initialized", "thread/name/set"]);
  assert.deepEqual(requests.at(-1).params, { threadId, name });
  await assert.rejects(nameCodexThread({ ...opts, threadId: "bad", name }), /Invalid Codex thread ID/);
  await assert.rejects(nameCodexThread({ ...opts, threadId, name: "reject" }), {
    message: "Codex app-server rejected thread/name/set",
  });
  await assert.rejects(nameCodexThread({ ...opts, bin: bin + ".missing", threadId, name }), /app-server closed/);
});
