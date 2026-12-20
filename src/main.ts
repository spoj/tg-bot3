import { chmodSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Bridge, type OwnerConfig } from "./bridge.ts";
import { nameCodexThread } from "./codex.ts";
import type { HarnessConfigMap } from "./harnesses.ts";
import { Hc } from "./hc.ts";
import { Telegram } from "./telegram.ts";
import { Timeline } from "./timeline.ts";

type Config = {
  token: string;
  cwd: string;
  harness?: string;
  harnesses?: HarnessConfigMap;
  agy?: string;
  hc?: string;
  owner?: OwnerConfig;
  ownerOnly?: boolean;
  idleMs?: number;
  unbindIdleMs?: number;
  idleCommand?: string[];
  // Read only the access policy from existing installations.
  lmk?: { owner: OwnerConfig; local?: unknown };
};

const expand = (value: string) => path.resolve(value.replace(/^~(?=\/|$)/, homedir()));
if (!process.argv[2]) throw new Error("usage: node src/main.ts <state directory>");
const stateDir = expand(process.argv[2]);
const state = (name: string) => path.join(stateDir, name);
const rawConfig = readFileSync(state("config.json"), "utf8");
let config: Config;
try {
  config = JSON.parse(rawConfig);
} catch {
  console.error(`Invalid JSON in ${state("config.json")}`);
  process.exit(1);
}
const owner = config.owner ?? config.lmk?.owner;
if ((config.owner !== undefined || config.lmk !== undefined)
    && (!Number.isSafeInteger(owner?.chat) || !Number.isSafeInteger(owner?.user))) {
  console.error("config.json owner must contain numeric chat and user IDs");
  process.exit(1);
}
if (config.ownerOnly !== undefined && (typeof config.ownerOnly !== "boolean" || (config.ownerOnly && !owner))) {
  throw new Error("ownerOnly must be a boolean and requires an owner when enabled");
}
if (config.unbindIdleMs !== undefined && (typeof config.unbindIdleMs !== "number" || !Number.isFinite(config.unbindIdleMs) || config.unbindIdleMs < 0)) {
  console.error(`config.json unbindIdleMs must be a non-negative finite number`);
  process.exit(1);
}
if (config.idleCommand !== undefined && (!Array.isArray(config.idleCommand) || !config.idleCommand.length
  || config.idleCommand.some(arg => typeof arg !== "string") || !config.idleCommand[0])) {
  throw new Error("idleCommand must be a nonempty argv array");
}
const cwd = expand(config.cwd);
mkdirSync(state("attachments"), { recursive: true });

await new Promise<void>((resolve, reject) => {
  const probe = net.connect(state("host.sock"));
  probe.on("connect", () => {
    probe.destroy();
    reject(new Error(`Another bot is already using ${stateDir}`));
  });
  probe.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ECONNREFUSED") resolve();
    else reject(error);
  });
});

const timeline = new Timeline(state("timeline.jsonl"));
const hc = new Hc(config.hc);
let bridge!: Bridge;
const telegram = new Telegram({
  token: config.token,
  timeline,
  allowedPath: state("allowed.json"),
  attachmentsDir: state("attachments"),
  canReset: (target, actor) => bridge.acceptsSender(target, actor, true),
  onNew: (target, harness) => bridge.resetConversation(target, harness),
});
bridge = new Bridge(
  {
    owner,
    ownerOnly: config.ownerOnly ?? (!!config.lmk && !config.lmk.local),
    cwd,
    harness: config.harness,
    harnesses: config.harnesses,
    nameCodexThread,
    agy: config.agy,
    botLabel: (path.basename(stateDir) === "bot" ? path.basename(path.dirname(stateDir)) : path.basename(stateDir)) || "default",
    idleMs: config.idleMs,
    unbindIdleMs: config.unbindIdleMs,
    idleCommand: config.idleCommand,
  },
  stateDir,
  telegram,
  hc,
);

// Scheduled jobs can send or wake a topic. Agent replies resolve the topic
// from a live managed terminal, never from a supplied chat ID.
async function hostRequest({ caller, tool, params }: any): Promise<unknown> {
  if (tool === "reply") return bridge.reply(caller, params);
  if (!Number.isSafeInteger(caller?.chat_id)
      || (caller.message_thread_id != null && !Number.isSafeInteger(caller.message_thread_id))) {
    throw new Error("Invalid host conversation");
  }
  if (tool === "send") return telegram.send(caller, params);
  if (tool !== "wake") throw new Error(`Unknown host op ${tool}`);
  if (typeof params?.message !== "string" || !params.message.trim()) throw new Error("wake requires a non-empty message");
  return timeline.publish({ type: "wake", conversation: caller, message: params.message });
}

const server = net.createServer((socket) => {
  let buffer = "";
  socket.on("error", (error) => console.error("Host socket connection failed", error));
  socket.setEncoding("utf8").on("data", async (chunk: string) => {
    buffer += chunk;
    const newline = buffer.indexOf("\n");
    if (newline === -1) return;
    socket.removeAllListeners("data");
    try {
      const result = await hostRequest(JSON.parse(buffer.slice(0, newline)));
      socket.end(JSON.stringify({ ok: true, result: result ?? null }));
    } catch (error) {
      socket.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    }
  });
});
rmSync(state("host.sock"), { force: true });
server.listen(state("host.sock"), () => chmodSync(state("host.sock"), 0o600));

timeline.subscribe((record) => bridge.handleRecord(record));

// grammY errors print the token in request URLs and API objects, so only their stacks are logged.
let shuttingDown: Promise<void> | undefined;
function shutdown(code = 0): Promise<void> {
  return shuttingDown ??= (async () => {
    await Promise.race([
      Promise.all([
        bridge.stop().catch((error: Error) => console.error("Stopping session manager failed", error.stack)),
        telegram.bot.stop().catch((error: Error) => console.error("Stopping Telegram polling failed", error.stack)),
        running.catch(() => {}),
      ]),
      sleep(3_000),
    ]);
    server.close();
    rmSync(state("host.sock"), { force: true });
    process.exit(code);
  })();
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

const running = telegram.run(() => {
  if (shuttingDown) return;
  bridge.start();
});
await running.catch((error: Error) => {
  console.error("Telegram polling failed", error.stack);
  return shutdown(1);
});
