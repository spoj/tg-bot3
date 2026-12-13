import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { nameCodexThread } from "../src/codex.ts";

const threadId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function fakeCodex(t: TestContext, effort: string | null) {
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
    const result = method === "thread/start" ? { thread: { id: "${threadId}" }, reasoningEffort: ${JSON.stringify(effort)} } : {};
    console.log(JSON.stringify({ id, result }));
  }
}
`, { mode: 0o700 });
  const readRequests = () => readFileSync(path.join(cwd, "requests.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  return { opts: { bin, cwd, signal: new AbortController().signal }, readRequests };
}

test("Codex saves the initial effort before first resume and leaves renames alone", async (t) => {
  const { opts, readRequests } = fakeCodex(t, "high");
  const { bin, cwd } = opts;
  assert.equal(await nameCodexThread({ ...opts, name: "tg 123" }), threadId);
  const name = '名字 "quoted" $HOME';
  assert.equal(await nameCodexThread({ ...opts, threadId, name }), threadId);
  const requests = readRequests();
  assert.deepEqual(requests.map(r => r.method), [
    "initialize", "initialized", "thread/start", "thread/name/set", "thread/settings/update",
    "initialize", "initialized", "thread/name/set",
  ]);
  assert.deepEqual(requests[2].params, { cwd, ephemeral: false });
  assert.deepEqual(requests[3].params, { threadId, name: "tg 123" });
  assert.deepEqual(requests[4].params, { threadId, effort: "high" });
  assert.deepEqual(requests.at(-1).params, { threadId, name });
  await assert.rejects(nameCodexThread({ ...opts, threadId, name: "reject" }), {
    message: "Codex app-server rejected thread/name/set",
  });
  await assert.rejects(nameCodexThread({ ...opts, bin: bin + ".missing", name }), /app-server closed/);
});

test("Codex leaves an unset reasoning effort at the model default", async (t) => {
  const { opts, readRequests } = fakeCodex(t, null);
  assert.equal(await nameCodexThread({ ...opts, name: "tg 456" }), threadId);
  assert.deepEqual(readRequests().map(r => r.method), [
    "initialize", "initialized", "thread/start", "thread/name/set",
  ]);
});
