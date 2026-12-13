import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

export type CodexThreadNamer = (opts: {
  bin: string;
  cwd: string;
  name: string;
  threadId?: string;
  signal: AbortSignal;
}) => Promise<string>;

// Create a saved, named thread before the TUI sees any input. Renames only
// touch the saved name, never resume a running thread or type into its TUI.
export const nameCodexThread: CodexThreadNamer = async ({ bin, cwd, name, threadId, signal }) => {
  signal.throwIfAborted();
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
    let initialEffort: string | null | undefined;
    if (!threadId) {
      const result = await rpc("thread/start", { cwd, ephemeral: false });
      threadId = result.thread?.id;
      initialEffort = result.reasoningEffort;
    }
    if (!threadId || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(threadId)) {
      throw new Error("Invalid Codex thread ID");
    }
    await rpc("thread/name/set", { threadId, name });
    // Naming an empty thread can persist a null effort. Save the resolved
    // value before the first TUI resume without changing existing threads.
    if (initialEffort) {
      await rpc("thread/settings/update", { threadId, effort: initialEffort });
    }
    child.stdin.end();
    if (await closed !== 0) throw new Error("Codex app-server exited abnormally");
    return threadId;
  } finally {
    lines.close();
    if (child.exitCode === null) child.kill();
  }
};
