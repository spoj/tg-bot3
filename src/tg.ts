#!/usr/bin/env node
import { createConnection } from "node:net";
import path from "node:path";
import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import type { ReplyParams } from "./reply.ts";

const usage = 'Usage: "$TG" [--attach path] [--reply-to message_id] [text|-]';

async function main() {
  const { values, positionals } = parseArgs({
    options: { attach: { type: "string" }, "reply-to": { type: "string" }, help: { type: "boolean" } },
    allowPositionals: true,
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (positionals.length > 1) throw new Error(usage);
  if (values.attach === "") throw new Error("--attach requires a path");
  const file = values.attach === undefined ? undefined : path.resolve(values.attach);
  const replyArg = values["reply-to"];
  const replyTo = replyArg === undefined ? undefined : Number(replyArg);
  if (replyArg !== undefined && (!/^\d+$/.test(replyArg) || !Number.isSafeInteger(replyTo) || replyTo! < 1)) {
    throw new Error("--reply-to requires a positive Telegram message id");
  }

  const { HC_TERMINAL_ID: hc, TG_BOT3_RUN: run, TG_BOT3_SOCKET: socketPath } = process.env;
  if (!hc || !run || !socketPath) throw new Error("not in a bot-controlled terminal (missing HC_TERMINAL_ID, TG_BOT3_RUN or TG_BOT3_SOCKET)");
  const argument = positionals[0];
  const content = argument === "-" || (argument === undefined && !(file && process.stdin.isTTY))
    ? await text(process.stdin)
    : argument ?? "";
  if (!file && !content.trim()) throw new Error("reply requires text or --attach");
  const params: ReplyParams = { content, file, replyTo };
  const socket = createConnection(socketPath);
  socket.write(`${JSON.stringify({ tool: "reply", caller: { hc, run }, params })}\n`);
  // The server closes after sending the response; don't half-close while it is still handling the request.
  let response: { ok?: boolean; result?: unknown; error?: string };
  try {
    response = JSON.parse(await text(socket));
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error("invalid response from bot socket");
    throw error;
  }
  if (response?.ok !== true) throw new Error(response?.error ?? "reply failed");
  if (response.result != null) console.log(JSON.stringify(response.result));
}

try {
  await main();
} catch (error) {
  console.error("tg:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
