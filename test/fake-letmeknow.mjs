#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

const [homeOption, home, sessionOption, session, command, ...args] = process.argv.slice(2);
if (homeOption !== "--home" || sessionOption !== "--session" || !session || "LETMEKNOW_SESSION" in process.env) {
  throw new Error("unexpected bridge configuration");
}
const state = (file) => path.join(home, `${session}-${file}`);
if (command === "listen") {
  const log = state("log.jsonl");
  console.log(JSON.stringify({ type: "ready", bin: fileURLToPath(import.meta.url), log }));
  let count = 0;
  setInterval(() => {
    const eventsPath = state("events.jsonl");
    if (!existsSync(eventsPath)) return;
    const events = readFileSync(eventsPath, "utf8").split("\n").slice(0, -1);
    for (const line of events.slice(count)) {
      appendFileSync(log, line + "\n");
      const event = JSON.parse(line);
      if (event.truncated) event.content = event.content.slice(0, 10);
      console.log(JSON.stringify(event));
    }
    count = events.length;
  }, 10);
} else if (command === "retire") {
  appendFileSync(state("retires.jsonl"), JSON.stringify({ address: args[0] }) + "\n");
  console.log(JSON.stringify({ fp: args[0], retired: true, active: false }));
} else if (command === "members") {
  const membersFile = state("members.json");
  const members = existsSync(membersFile)
    ? JSON.parse(readFileSync(membersFile, "utf8"))
    : [{ fp: "aaaa1" }, { fp: "aaaa2" }];
  console.log(JSON.stringify({ members }));
} else if (command === "send") {
  const toIdx = args.indexOf("--to");
  const targetFp = toIdx >= 0 ? args[toIdx + 1] : undefined;
  const failFile = state("fail-unknown.json");
  if (targetFp && existsSync(failFile)) {
    const counts = JSON.parse(readFileSync(failFile, "utf8"));
    if ((counts[targetFp] ?? 0) > 0) {
      counts[targetFp] -= 1;
      writeFileSync(failFile, JSON.stringify(counts));
      process.stderr.write(`letmeknow: no member of G_OWNER has a fingerprint that begins ${targetFp}\n`);
      process.exit(1);
    }
  }
  const attach = args.indexOf("--attach");
  const file = args[attach + 1];
  const body = await text(process.stdin);
  const calls = state("calls.jsonl");
  const id = `${session}-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
  appendFileSync(calls, JSON.stringify({
    id, args, body,
    ...(attach < 0 ? {} : { name: path.basename(file), file: readFileSync(file, "utf8") }),
  }) + "\n");
  console.log(JSON.stringify({ id }));
}
