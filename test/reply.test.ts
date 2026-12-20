import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { InputFile } from "grammy";
import { reply, splitHtml } from "../src/reply.ts";
import { Telegram } from "../src/telegram.ts";
import { conversation, Timeline } from "../src/timeline.ts";

const conv = conversation(-20, 9);

function tempDir(t: TestContext) {
  const dir = mkdtempSync(path.join(tmpdir(), "tg-reply-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setup(t: TestContext, api?: (method: string, params: Record<string, any>) => object) {
  const dir = tempDir(t);
  const timeline = new Timeline(path.join(dir, "timeline.jsonl"));
  const telegram = new Telegram({
    token: "1:x", timeline, allowedPath: path.join(dir, "allowed.json"), attachmentsDir: dir,
    canReset: () => false, onNew: () => {},
  });
  const calls: Array<{ method: string; params: Record<string, any> }> = [];
  telegram.bot.api.config.use(async (_prev, method, payload) => {
    const params = payload as Record<string, any>;
    calls.push({ method, params });
    return (api?.(method, params) ?? { ok: true, result: { message_id: 50 } }) as any;
  });
  return { telegram, calls, timeline, dir };
}

const parseError = { ok: false, error_code: 400, description: "Bad Request: can't parse entities" };

test("ordinary replies use HTML, retry entity errors as plain text, and keep the Telegram reply id", async (t) => {
  const { telegram, dir, calls, timeline } = setup(t, (_method, params) => params.parse_mode === "HTML"
    ? parseError : { ok: true, result: { message_id: 50 } });
  assert.equal(await reply(telegram, conv, { content: "a < b", replyTo: 12 }, dir), undefined);
  const common = { ...conv, text: "a < b", reply_parameters: { message_id: 12, allow_sending_without_reply: true } };
  assert.deepEqual(calls, [
    { method: "sendMessage", params: { ...common, parse_mode: "HTML" } },
    { method: "sendMessage", params: common },
  ]);
  assert.deepEqual(timeline.read().map(({ type, conversation }) => [type, conversation]), [["telegram.sent", conv]]);
});

test("splitHtml reopens formatting and preserves entities and emoji across breaks", () => {
  const open = '<pre><code class="language-ts">';
  const close = "</code></pre>";
  const inner = "const x = 1;\n".repeat(12);
  const chunks = splitHtml(open + inner + close, 80);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 80);
    assert.ok(chunk.startsWith(open));
    assert.ok(chunk.endsWith(close));
  }
  assert.equal(chunks.map((chunk) => chunk.slice(open.length, -close.length)).join(""), inner);
  const text = "aaaaaaa&lt;bbbbbbb&gt;c😀😀😀";
  const split = splitHtml(text, 10);
  assert.equal(split.join(""), text);
  for (const chunk of split) {
    assert.ok(chunk.length <= 10);
    assert.doesNotMatch(chunk, /&[a-z]*$|[\uD800-\uDBFF]$/);
  }
});

test("media replies choose a method, fall back to document, and send long captions separately", async (t) => {
  const { telegram, dir, calls } = setup(t, (method, params) => {
    if (method === "sendPhoto") return { ok: false, error_code: 400, description: "Bad Request: invalid photo" };
    if (method === "sendDocument" && params.parse_mode === "HTML") return parseError;
    return { ok: true, result: { message_id: 50 } };
  });
  await reply(telegram, conv, { file: path.join(dir, "chart.png"), content: "a < b" }, dir);
  await reply(telegram, conv, { file: path.join(dir, "note.ogg"), content: "c".repeat(4097) }, dir);
  assert.deepEqual(calls.map(({ method }) => method), ["sendPhoto", "sendDocument", "sendDocument", "sendMessage", "sendMessage", "sendVoice"]);
  assert.ok(calls[0]!.params.photo instanceof InputFile);
  assert.equal(calls[0]!.params.caption, "a < b");
  assert.equal(calls[1]!.params.document.filename, "chart.png");
  assert.equal(calls[1]!.params.parse_mode, "HTML");
  assert.equal(calls[2]!.params.parse_mode, undefined);
  assert.equal(calls[2]!.params.caption, "a < b");
  assert.equal(calls[3]!.params.text.length, 4096);
  assert.equal(calls[4]!.params.text, "c");
  assert.equal(calls[5]!.params.voice.filename, "note.ogg");
  assert.equal(calls[5]!.params.caption, undefined);
});

test("raw calls return the Bot API result, route topic overrides, and upload only explicit attachments", async (t) => {
  const rawResult = [{ message_id: 63 }, { message_id: 64 }];
  const { telegram, dir, calls, timeline } = setup(t, () => ({ ok: true, result: rawResult }));
  const run = (request: object, file?: string) => reply(telegram, conv, { content: `tg: ${JSON.stringify(request)}`, file }, dir);
  assert.equal(await run({ method: "sendMediaGroup", message_thread_id: 30, media: [
    { type: "document", media: "attach://file" },
    { type: "document", media: "/private/file.pdf" },
  ] }, path.join(dir, "report.pdf")), rawResult);
  assert.equal(calls[0]!.params.media[0].media.filename, "report.pdf");
  assert.equal(calls[0]!.params.media[1].media, "/private/file.pdf");
  await run({ method: "sendDocument", message_thread_id: null, document: "/private/file.pdf" });
  assert.equal(calls[1]!.params.document, "/private/file.pdf");
  assert.equal(calls[1]!.params.message_thread_id, undefined);
  assert.deepEqual(timeline.read().map(({ conversation: target }) => target), [conversation(-20, 30), conversation(-20)]);

  await assert.rejects(run({ method: "sendMessage", chat_id: 50 }), /outside bound chat/);
  await assert.rejects(run({ method: "forwardMessage", from_chat_id: 50 }), /outside bound chat/);
  await assert.rejects(run({ method: "editMessageText", inline_message_id: "identifier" }), /unsupported target override/);
  await assert.rejects(run({ method: "sendMessage", message_thread_id: "30" }), /message_thread_id/);
  await assert.rejects(run({ method: "sendDocument", document: "attach://file" }), /requires --attach/);
  await assert.rejects(run({ method: "GetUpdates" }), /invalid Bot API call/);
  assert.equal(calls.length, 2);
});

test("raw getFile stores private bytes at a unique path inside the attachment directory", async (t) => {
  const file_path = "../some/path/photo.jpg";
  const { telegram, dir } = setup(t, () => ({ ok: true, result: { file_id: "f", file_path } }));
  const download = t.mock.method(telegram, "downloadFile", async () => Buffer.from("downloaded"));
  const args = { content: 'tg: {"method":"getFile","file_id":"f"}' };
  const first = await reply(telegram, conv, args, dir) as { local_path: string };
  const second = await reply(telegram, conv, args, dir) as { local_path: string };
  assert.deepEqual(download.mock.calls.map((call) => call.arguments), [[file_path], [file_path]]);
  assert.notEqual(first.local_path, second.local_path);
  assert.deepEqual(first, { file_id: "f", file_path, local_path: first.local_path });
  assert.equal(path.dirname(path.dirname(first.local_path)), dir);
  assert.equal(path.basename(first.local_path), "photo.jpg");
  assert.equal(readFileSync(first.local_path, "utf8"), "downloaded");
  assert.equal(statSync(path.dirname(first.local_path)).mode & 0o777, 0o700);
  assert.equal(statSync(first.local_path).mode & 0o777, 0o600);
});

test("$TG uses the private socket for stdin, file-only and raw results, and surfaces reply errors", { timeout: 5000 }, async (t) => {
  const dir = tempDir(t);
  const socketPath = path.join(dir, "host.sock");
  const requests: any[] = [];
  const server = createServer((socket) => {
    let buffer = "";
    socket.setEncoding("utf8").on("data", (chunk) => {
      buffer += chunk;
      const nl = buffer.indexOf("\n");
      if (nl < 0) return;
      const request = JSON.parse(buffer.slice(0, nl));
      requests.push(request);
      const content: string = request.params.content;
      const response = content === "fail" ? { ok: false, error: "stale run" }
        : { ok: true, result: content.startsWith("tg: ") ? { message_id: 42 } : null };
      setImmediate(() => socket.end(JSON.stringify(response)));
    });
  });
  server.listen(socketPath);
  await once(server, "listening");
  t.after(() => server.close());
  const cli = fileURLToPath(new URL("../src/tg.ts", import.meta.url));
  const caller = { hc: "term-1", run: "run-1" };
  async function invoke(args: string[], stdin = "") {
    const child = spawn(cli, args, {
      cwd: dir, env: { ...process.env, HC_TERMINAL_ID: caller.hc, TG_BOT3_RUN: caller.run, TG_BOT3_SOCKET: socketPath },
    });
    child.stdin.end(stdin);
    const [[code], stdout, stderr] = await Promise.all([once(child, "close"), text(child.stdout), text(child.stderr)]);
    return { code, stdout, stderr };
  }
  assert.deepEqual(await invoke(["--reply-to", "7", "-"], "<b>你好</b>\n"), { code: 0, stdout: "", stderr: "" });
  assert.deepEqual(await invoke(["--attach", "one.ogg"]), { code: 0, stdout: "", stderr: "" });
  const raw = 'tg: {"method":"getMe"}';
  assert.deepEqual(await invoke([], raw), { code: 0, stdout: '{"message_id":42}\n', stderr: "" });
  assert.deepEqual(await invoke(["fail"]), { code: 1, stdout: "", stderr: "tg: stale run\n" });
  assert.deepEqual(requests, [
    { tool: "reply", caller, params: { content: "<b>你好</b>\n", replyTo: 7 } },
    { tool: "reply", caller, params: { content: "", file: path.join(dir, "one.ogg") } },
    { tool: "reply", caller, params: { content: raw } },
    { tool: "reply", caller, params: { content: "fail" } },
  ]);
});
