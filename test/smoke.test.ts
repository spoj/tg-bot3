import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// Run with TG_BOT3_SMOKE=1 node --test test/smoke.test.ts (requires hc).
test("real hc terminal receives a Telegram update and replies with $TG through the host socket", {
  skip: process.env.TG_BOT3_SMOKE !== "1" || process.platform === "win32",
  timeout: 25_000,
}, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "tg-smoke-"));
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("HC_")));
  env.HOME = dir;
  env.HC_SESSION = `tg-smoke-${randomUUID().slice(0, 12)}`;
  const hc = (...args: string[]) => execFileSync("hc", args, { env, cwd: dir, encoding: "utf8", timeout: 5_000 });
  let bot: ReturnType<typeof spawn> | undefined;
  let closed: Promise<void> | undefined;
  t.after(async () => {
    try {
      if (bot) {
        bot.kill("SIGTERM");
        const hardKill = setTimeout(() => bot?.kill("SIGKILL"), 4_000).unref();
        try { await closed; } finally { clearTimeout(hardKill); }
        hc("server", "stop", "--json");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  // Never take an inherited core socket or state path, even if launched inside hc.
  for (const key of ["CONFIG_HOME", "STATE_HOME", "RUNTIME_DIR", "CACHE_HOME", "DATA_HOME"]) {
    const scratch = path.join(dir, key);
    env[`XDG_${key}`] = scratch;
    mkdirSync(scratch, { mode: 0o700 });
  }

  const user = { id: 19, is_bot: false, first_name: "Smoke" };
  const me = { id: 2, is_bot: true, first_name: "Mock", username: "smoke_bot" };
  const mention = `@${me.username}`;
  const message = {
    message_id: 73, date: 1, from: user,
    chat: { id: -1001007, type: "supergroup", title: "Smoke fixture", is_forum: true },
    message_thread_id: 42, is_topic_message: true,
    text: `${mention} hello $HOME\nsecond line`,
    entities: [{ type: "mention", offset: 0, length: mention.length }],
  };
  const update = { update_id: 81, message };
  const replyText = "<b>ack from terminal</b> $HOME";

  // Run real main.ts and real long polling; replace every Telegram API call
  // in-process before either startup or inbound processing can use the network.
  const preload = path.join(dir, "mock-telegram.mjs");
  writeFileSync(preload, `
import { setTimeout as sleep } from "node:timers/promises";
import { Telegram } from ${JSON.stringify(new URL("../src/telegram.ts", import.meta.url).href)};
const run = Telegram.prototype.run;
let remaining = [${JSON.stringify(update)}];
Telegram.prototype.run = function (onStart) {
  this.bot.api.config.use(async (_network, method) => {
    const ok = (result) => ({ ok: true, result });
    switch (method) {
      case "getMe": return ok(${JSON.stringify(me)});
      case "setMyCommands":
      case "deleteWebhook":
      case "sendChatAction": return ok(true);
      case "getChatAdministrators": return ok([{ status: "creator", user: ${JSON.stringify(user)} }]);
      case "getUpdates": {
        const batch = remaining.splice(0);
        if (!batch.length) await sleep(100);
        return ok(batch);
      }
      case "sendMessage": return ok({ message_id: 74 });
      default: throw new Error("Unexpected mock Telegram API call: " + method);
    }
  });
  return run.call(this, onStart);
};
`);
  const agent = path.join(dir, "agent.sh");
  writeFileSync(agent, String.raw`set -eu
printf '\033]7501;state=idle\007'
IFS= read -r line
printf '\033]7501;state=working\007'
printf '%s\n' "$line" > received.txt
printf '%s' "$1" | "$TG" --reply-to "$2" -
printf '\033]7501;state=idle\007'
printf '%s\n' "$HC_TERMINAL_ID" > replied.txt
IFS= read -r _
`);
  writeFileSync(path.join(dir, "config.json"), JSON.stringify({
    token: "2:mock-token", cwd: dir, harness: "fake-agent",
    harnesses: { "fake-agent": { bin: "/bin/sh", args: [agent, replyText, String(message.message_id)] } },
  }));
  writeFileSync(path.join(dir, "allowed.json"), JSON.stringify([user.id, message.chat.id]));
  bot = spawn(process.execPath, ["--import", preload, fileURLToPath(new URL("../src/main.ts", import.meta.url)), dir], {
    env, cwd: dir, stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  bot.on("error", (error) => { log += error.message; });
  for (const output of [bot.stdout!, bot.stderr!]) output.on("data", (data) => { log = (log + data).slice(-4_000); });
  closed = new Promise(resolve => bot!.once("close", () => resolve()));

  const receipt = path.join(dir, "replied.txt");
  const deadline = Date.now() + 16_000;
  while (!existsSync(receipt) || !readFileSync(receipt, "utf8").endsWith("\n")) {
    assert.ok(bot.exitCode === null && bot.signalCode === null && Date.now() < deadline, `No reply from smoke agent. Bot log:\n${log}`);
    await sleep(40, undefined, { signal: t.signal });
  }
  const received = readFileSync(path.join(dir, "received.txt"), "utf8");
  assert.ok(received.startsWith("[Telegram] "));
  assert.deepEqual(JSON.parse(received.slice("[Telegram] ".length)), update);
  const address = readFileSync(receipt, "utf8").trim();
  const terminal = JSON.parse(hc("get", "--json", "--", address));
  assert.equal(terminal.state, "live");
  assert.equal(terminal.labels.owner, "tg-bot3");
  assert.equal(terminal.labels.bot, path.basename(dir));
  assert.equal(terminal.labels.conv, `${message.chat.id}:${message.message_thread_id}`);
  const timeline = readFileSync(path.join(dir, "timeline.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(timeline.filter(row => row.type === "telegram.sent").map(row => [row.conversation, row.request, row.response]), [[
    { chat_id: message.chat.id, message_thread_id: message.message_thread_id },
    { method: "sendMessage", text: replyText, parse_mode: "HTML", reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true } },
    { message_id: 74 },
  ]]);
});
