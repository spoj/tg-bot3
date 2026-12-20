import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import type { HcClient, HcTerminal } from "./hc.ts";

const THREAD_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

// Let the local TUI create a fresh thread. A cold resume of an empty thread
// loses model defaults. Only the live TUI can name it before the first turn.
export async function nameFreshCodex(
  hc: Pick<HcClient, "get" | "keys">, addr: string, topic: number, signal: AbortSignal,
  controls: (term: HcTerminal) => boolean,
): Promise<{ threadId: string; name: string }> {
  if (!hc.keys || !Number.isSafeInteger(topic)) throw new Error("Codex launch needs hc keys and a numeric topic");
  const name = `tg ${topic}`;
  const deadline = Date.now() + 5_000;
  let threadId: string | undefined;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    const term = await hc.get(addr);
    if (term?.state !== "live" || !controls(term) || term.status?.state === "blocked" || term.turn) break;
    if (term.status?.app === "codex" && term.status.state === "idle" && term.turn === 0) {
      if (threadId && term.title === name) return { threadId, name };
      if (!threadId && term.title && THREAD_ID.test(term.title)) {
        threadId = term.title;
        // Never type Telegram-provided text. User titles go through the RPC below.
        const keys = [...`/rename ${name}`].map(k => k === " " ? "space" : k);
        await hc.keys(addr, [...keys, "enter"], signal);
      }
    }
    await sleep(50, undefined, { signal });
  }
  throw new Error(`Could not confirm the initial Codex title on ${addr}`);
}

export type CodexThreadNamer = (opts: {
  bin: string;
  cwd: string;
  name: string;
  threadId: string;
  signal: AbortSignal;
}) => Promise<void>;

// Only update the saved name. The live terminal may be busy by now.
export const nameCodexThread: CodexThreadNamer = async ({ bin, cwd, name, threadId, signal }) => {
  signal.throwIfAborted();
  if (!THREAD_ID.test(threadId)) throw new Error("Invalid Codex thread ID");
  const child = spawn(bin, ["app-server", "--stdio"], {
    cwd, signal, timeout: 10_000, killSignal: "SIGTERM", stdio: ["pipe", "pipe", "ignore"],
  });
  const closed = new Promise<number | null>((resolve) => {
    child.on("error", () => resolve(null));
    child.once("close", resolve);
  });
  child.stdin.on("error", () => child.kill());
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const responses = lines[Symbol.asyncIterator]();
  let nextId = 0;
  const send = (message: object) => child.stdin.write(JSON.stringify(message) + "\n");
  async function rpc(method: string, params: object) {
    const id = ++nextId;
    send({ id, method, params });
    for (;;) {
      const { done, value } = await responses.next();
      if (done) throw new Error(`Codex app-server closed during ${method}`);
      const reply = JSON.parse(value);
      if (reply.method || reply.id !== id) continue;
      if (reply.error || !reply.result) throw new Error(`Codex app-server rejected ${method}`);
      return reply.result;
    }
  }
  try {
    await rpc("initialize", {
      clientInfo: { name: "tg-bot3", version: "1" },
      capabilities: { experimentalApi: true },
    });
    send({ method: "initialized" });
    await rpc("thread/name/set", { threadId, name });
    child.stdin.end();
    if (await closed !== 0) throw new Error("Codex app-server exited abnormally");
  } finally {
    lines.close();
    if (child.exitCode === null) child.kill();
  }
};
