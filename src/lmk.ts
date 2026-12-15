import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { newestLines } from "./jsonl.ts";
import { lmkErrorCode } from "./lmk-error.ts";

const run = promisify(execFile);
type Json = Record<string, any>;
export type Scope = "owner" | "local";
export type EndpointConfig = { session: string; group: string; letmeknow?: string };
export type Delivery = { to?: string; replyTo?: string; file?: string; payload: string };

function parseCommand(spec: string): { command: string; prefix: string[]; shared: string[]; membership: string[] } {
  const [command, ...args] = (spec.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [])
    .map((arg) => arg.replace(/"([^"]*)"|'([^']*)'/g, "$1$2"));
  if (!command) throw new Error("letmeknow must name a command");
  const prefix: string[] = [];
  const shared: string[] = [];
  const membership: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--membership") membership.push(arg, args[++i]!);
    else if (arg.startsWith("--membership=")) membership.push(arg);
    else if (arg === "--home") {
      const home = args[++i]!;
      shared.push(arg, home);
      prefix.push(arg, home);
    } else {
      if (arg.startsWith("--home=")) shared.push(arg);
      prefix.push(arg);
    }
  }
  return { command, prefix, shared, membership };
}

// Older 0.29 listeners ignore LETMEKNOW_FULL_CONTENT. Keep their log format
// here at the process boundary. Routing only sees a message and its content.
export function completeEvent(event: Json, log?: string): Json {
  if (event.type !== "message" || !event.truncated || !log || !existsSync(log)) return event;
  for (const line of newestLines(log)) {
    if (!line.includes(event.id)) continue;
    try {
      const item = JSON.parse(line);
      if (item.type === "message" && item.id === event.id && item.group === event.group &&
          item.from === event.from && typeof item.content === "string") {
        return { ...event, content: item.content, truncated: false };
      }
    } catch {
      // Skip malformed log entries.
    }
  }
  return event;
}

export class LmkEndpoint {
  readonly scope: Scope;
  readonly session: string;
  readonly group: string;
  readonly home?: string;
  private readonly spec: string;
  private readonly env = { ...process.env, LETMEKNOW_SESSION: undefined, LETMEKNOW_FULL_CONTENT: "1", LETMEKNOW_JSON_ERRORS: "1" };
  private readonly abort: AbortController;
  private readonly onEvent: (scope: Scope, event: Json) => Promise<void>;
  private readonly onError: (error: unknown) => void;
  private shared: string[] = [];
  private listener?: ReturnType<typeof spawn>;
  private closed?: Promise<void>;
  private ready?: Promise<{ bin: string; log?: string }>;

  constructor(
    scope: Scope,
    config: EndpointConfig,
    defaultCmd: string,
    abort: AbortController,
    onEvent: (scope: Scope, event: Json) => Promise<void>,
    onError: (error: unknown) => void,
  ) {
    this.scope = scope;
    this.session = config.session;
    this.group = config.group;
    this.spec = config.letmeknow ?? defaultCmd;
    const { shared } = parseCommand(this.spec);
    this.home = shared[0] === "--home" ? shared[1] : shared[0]?.slice("--home=".length);
    this.abort = abort;
    this.onEvent = onEvent;
    this.onError = onError;
  }

  start(): void {
    const { command, prefix, shared, membership } = parseCommand(this.spec);
    this.shared = shared;
    const spawnListener = () => {
      if (this.abort.signal.aborted) return;
      const listener = spawn(command, [...prefix, "--session", this.session, "listen", ...membership], {
        env: this.env, detached: true, stdio: ["ignore", "pipe", "inherit"],
      });
      this.listener = listener;
      listener.on("error", (error) => this.onError(error));
      this.closed = new Promise((resolve) => listener.once("close", (code, signal) => {
        if (this.listener === listener) this.listener = undefined;
        resolve();
        if (!this.abort.signal.aborted) {
          this.onError(new Error(`listen (${this.scope}) exited (${code ?? signal}); restarting in 5s`));
          void sleep(5_000, undefined, { signal: this.abort.signal }).then(() => spawnListener()).catch(() => {});
        }
      }));
      const lines = createInterface({ input: listener.stdout })[Symbol.asyncIterator]();
      this.ready = lines.next().then(({ value, done }) => {
        if (done) throw new Error(`listen (${this.scope}) ended before ready`);
        const { bin, log } = JSON.parse(value);
        if (typeof bin !== "string" || !bin) throw new Error(`listen (${this.scope}) did not report its binary`);
        return { bin, log };
      });
      void this.ready.then(async ({ log }) => {
        for await (const line of lines) {
          if (this.abort.signal.aborted) break;
          try {
            const event = JSON.parse(line);
            if (event.group && event.group !== this.group) continue;
            await this.onEvent(this.scope, completeEvent(event, log));
          } catch (error) {
            this.onError(error);
          }
        }
      }).catch((error) => this.onError(error));
    };
    spawnListener();
  }

  async stop(): Promise<void> {
    const pid = this.listener?.pid;
    if (!pid) return this.closed;
    const kill = (signal: NodeJS.Signals) => {
      try {
        process.kill(-pid, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    };
    kill("SIGTERM");
    const timer = setTimeout(() => kill("SIGKILL"), 2_000);
    await this.closed;
    clearTimeout(timer);
  }

  async deliver({ to, replyTo, file, payload }: Delivery, retryMs = 15_000): Promise<Json> {
    const deadline = Date.now() + retryMs;
    let delayMs = Math.min(200, Math.max(10, retryMs));
    for (;;) {
      const args = ["send"];
      if (replyTo) args.push("--reply-to", replyTo);
      if (to) args.push("--to", to);
      if (file) args.push("--attach", file);
      try {
        return await this.call(args, payload);
      } catch (error) {
        const code = lmkErrorCode(error);
        if (code === "invalid_reply_reference" && replyTo && to) {
          replyTo = undefined;
          continue;
        }
        if (code !== "unknown_member" || !to || Date.now() >= deadline) throw error;
        await sleep(delayMs, undefined, { signal: this.abort.signal });
        delayMs = Math.min(delayMs * 2, 1_500);
      }
    }
  }

  async retire(address: string): Promise<void> {
    if (!address.includes("/")) return;
    const ready = await this.ready;
    if (!ready) return;
    this.abort.signal.throwIfAborted();
    try {
      await run(ready.bin, [...this.shared, "--session", this.session, "retire", address], {
        env: this.env, signal: this.abort.signal,
      });
    } catch {
      // Best-effort: older 0.29 binaries lack `retire`, and already-retired routes are harmless.
    }
  }

  async call(args: string[], text?: string): Promise<Json> {
    const ready = await this.ready;
    if (!ready) throw new Error(`letmeknow listener (${this.scope}) has not started`);
    this.abort.signal.throwIfAborted();
    const call = run(ready.bin, [...this.shared, "--session", this.session, ...args, "--group", this.group, ...(text === undefined ? [] : ["-"])], {
      env: this.env, signal: this.abort.signal,
    });
    call.child.stdin!.on("error", () => {});
    call.child.stdin!.end(text);
    return JSON.parse((await call).stdout);
  }
}
