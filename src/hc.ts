import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const exec = promisify(execFile);

export type HcStatus = { state?: string; msg?: string; app?: string };

export type HcTerminal = {
  address: string;
  state: "live" | "finished";
  name?: string | null;
  title?: string;
  turn?: number;
  where?: string;
  parent?: string | null;
  status?: HcStatus | null;
  labels?: Record<string, string>;
  argv?: string[];
  pid?: number;
  created_ms?: number;
};

export type HcWatchEvent =
  | { type: "snapshot"; terminals: HcTerminal[] }
  | { type: "created"; terminal: HcTerminal }
  | { type: "status"; address: string; status: HcStatus | null }
  | { type: "labels"; address: string; labels: Record<string, string> }
  | { type: "ended"; address: string }
  | { type: "missed" }
  | { type: "disconnected" };

export type HcWatchOptions = {
  signal?: AbortSignal;
  onError?: (error: unknown) => void;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
};

export type HcEventSubscription = {
  close(): Promise<void> | void;
};

export type SpawnSpec = {
  name?: string;
  cwd: string;
  labels: Record<string, string>;
  env?: Record<string, string>;
  argv: string[];
};

export interface HcClient {
  spawn(spec: SpawnSpec): Promise<string>;
  get(address: string): Promise<HcTerminal | null>;
  send(address: string, text: string, signal: AbortSignal, beforeSend: (term: HcTerminal) => void): Promise<void>;
  keys?(address: string, keys: string[], signal: AbortSignal): Promise<void>;
  isReapable(address: string): Promise<boolean>;
  killAndRemove(address: string): Promise<void>;
  label?(address: string, labels: Record<string, string>): Promise<void>;
  listLive?(labels?: Record<string, string>, signal?: AbortSignal): Promise<HcTerminal[]>;
  watchEvents?(
    labels: Record<string, string> | undefined,
    onEvent: (event: HcWatchEvent) => void,
    options?: HcWatchOptions,
  ): HcEventSubscription;
}

export function extractStatusState(status: HcStatus | string | null | undefined): string | null {
  if (typeof status === "string") return status;
  if (status && typeof status === "object" && typeof status.state === "string") return status.state;
  return null;
}

function normalizeStatus(raw: unknown): HcStatus | null {
  if (typeof raw === "string") return { state: raw };
  if (raw && typeof raw === "object") {
    const obj = raw as { state?: unknown; msg?: unknown; app?: unknown };
    const out: HcStatus = {};
    if (typeof obj.state === "string") out.state = obj.state;
    if (typeof obj.msg === "string") out.msg = obj.msg;
    if (typeof obj.app === "string") out.app = obj.app;
    return Object.keys(out).length ? out : null;
  }
  return null;
}

function normalizeLabels(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  return Object.fromEntries(Object.entries(raw).filter(([, v]) => typeof v === "string"));
}

type TerminalRow = Record<string, unknown> & Pick<HcTerminal, "address" | "state">;

function isTerminalRow(raw: unknown): raw is TerminalRow {
  if (!raw || typeof raw !== "object") return false;
  const { address, state } = raw as Record<string, unknown>;
  return typeof address === "string" && address.length > 0 && (state === "live" || state === "finished");
}

function normalizeTerminal(raw: TerminalRow): HcTerminal {
  const labels = normalizeLabels(raw?.labels);
  return {
    address: raw.address,
    state: raw.state,
    name: typeof raw?.name === "string" ? raw.name : null,
    title: typeof raw?.title === "string" ? raw.title : undefined,
    turn: typeof raw?.turn === "number" ? raw.turn : undefined,
    where: typeof raw?.where === "string" ? raw.where : labels?.where,
    parent: typeof raw.parent === "string" ? raw.parent : null,
    status: normalizeStatus(raw.status),
    labels,
    argv: Array.isArray(raw.argv) && raw.argv.every((v) => typeof v === "string") ? raw.argv : undefined,
    pid: typeof raw?.pid === "number" ? raw.pid : undefined,
    created_ms: typeof raw?.created_ms === "number" ? raw.created_ms : undefined,
  };
}

export function sanitizeTerminalName(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return (cleaned || "tg").slice(0, 32);
}

function hcError(error: unknown): { code?: number; kind?: string; stdout?: string } {
  const { code, stderr, stdout } = (error ?? {}) as { code?: unknown; stderr?: string; stdout?: string };
  let kind: string | undefined;
  try {
    const raw = JSON.parse(stderr ?? "")?.error?.kind;
    if (typeof raw === "string") kind = raw;
  } catch {
    if (stderr?.trim() === "name already exists") kind = "name_taken";
  }
  return { code: typeof code === "number" ? code : undefined, kind, stdout };
}

function missing(error: ReturnType<typeof hcError>): boolean {
  return error.code === 3 || error.kind === "not_found";
}

function finished(error: ReturnType<typeof hcError>): boolean {
  return error.code === 11 || error.kind === "finished";
}

const COMMAND_TIMEOUT_MS = 30_000;
const READY_TIMEOUT_MS = 90_000;
const PLAIN_PROGRAM_GRACE_MS = 5_000;
const NO_TERMINAL = "The hc terminal is no longer running.";
const BLOCKED_TERMINAL = "The hc terminal is blocked. Resolve its dialog before sending.";

export function idleAndUnheld(term?: HcTerminal | null): term is HcTerminal {
  if (term?.state !== "live") return false;
  const status = term.status?.state;
  if (status !== "idle" && status !== "done") return false;
  const { hold, monitors } = term.labels ?? {};
  return (!hold || hold === "0" || hold === "false") && Number(monitors ?? 0) === 0;
}

export class Hc implements HcClient {
  private readonly command: string;

  constructor(command = "hc") {
    this.command = command;
  }

  async spawn(spec: SpawnSpec): Promise<string> {
    if (!spec.argv[0]) throw new Error("No program configured for the hc terminal.");
    const args = [
      "run", "--bg", "--json", "--no-parent", "--outlive-parent", "--no-notify",
      "--cwd", spec.cwd,
    ];
    for (const [k, v] of Object.entries(spec.labels)) args.push("--label", `${k}=${v}`);
    // A separate env executable avoids shells (including hc's single-string
    // command form) and passes launch environment to the terminal, not the CLI.
    const env = Object.entries(spec.env ?? {}).map(([k, v]) => `${k}=${v}`);
    const run = async (name?: string) => {
      const named = name ? ["--name", sanitizeTerminalName(name)] : [];
      const { stdout } = await exec(this.command, [...args, ...named, "--", "env", ...env, ...spec.argv],
        { timeout: COMMAND_TIMEOUT_MS });
      const parsed = JSON.parse(stdout);
      if (typeof parsed?.address !== "string" || !parsed.address.trim()) throw new Error();
      return parsed.address as string;
    };
    try {
      try {
        return await run(spec.name);
      } catch (error) {
        const { kind, stdout } = hcError(error);
        // A failed run can still have started the program. Only a confirmed
        // name collision permits another launch.
        if (!spec.name || kind !== "name_taken" || stdout?.trim()) throw error;
        return await run();
      }
    } catch {
      throw new Error("Could not confirm the hc terminal launch.");
    }
  }

  async get(address: string, signal?: AbortSignal): Promise<HcTerminal | null> {
    try {
      const { stdout } = await exec(this.command, ["get", "--json", "--", address],
        { signal, timeout: COMMAND_TIMEOUT_MS });
      const terminal: unknown = JSON.parse(stdout);
      if (!isTerminalRow(terminal)) throw new Error();
      return normalizeTerminal(terminal);
    } catch (error) {
      if (missing(hcError(error))) return null;
      if (signal?.aborted) throw new DOMException("hc terminal check cancelled.", "AbortError");
      throw new Error("Could not check the hc terminal.");
    }
  }

  async send(address: string, text: string, signal: AbortSignal, beforeSend?: (term: HcTerminal) => void): Promise<void> {
    const term = await this.waitForInput(address, signal);
    // Never replay a send: aborts, timeouts, and invalid responses can all
    // occur after the terminal has received the text.
    if (signal.aborted) throw new DOMException("hc send cancelled before delivery.", "AbortError");
    beforeSend?.(term);
    try {
      const { stdout } = await exec(this.command, ["send", "--json", "--", address, text],
        { signal, timeout: 90_000 });
      const result = JSON.parse(stdout);
      if (!Number.isSafeInteger(result?.turn) || result.turn < 0) throw new Error();
    } catch (error) {
      const detail = hcError(error);
      if (missing(detail) || finished(detail)) throw new Error(NO_TERMINAL);
      if (detail.code === 9 || detail.kind === "blocked") throw new Error(BLOCKED_TERMINAL);
      throw new Error("Could not confirm hc delivery. Check the terminal before retrying.");
    }
  }

  private async waitForInput(address: string, signal: AbortSignal): Promise<HcTerminal> {
    const terminal = await this.get(address, signal);
    if (!terminal || terminal.state !== "live") throw new Error(NO_TERMINAL);
    let status = extractStatusState(terminal.status);
    if (status === "blocked") throw new Error(BLOCKED_TERMINAL);
    if (status) return terminal;
    const strict = terminal.labels?.["status-reporting"] === "1";
    const bootDeadline = Math.min(Date.now(), terminal.created_ms ?? Date.now())
      + (strict ? READY_TIMEOUT_MS : PLAIN_PROGRAM_GRACE_MS);

    // A known status (including working) doesn't need a wait. hc wait wakes
    // promptly on idle/blocked/exit; its short check-ins also surface working.
    while (!status) {
      const remaining = bootDeadline - Date.now();
      if (remaining <= 0) {
        if (strict) throw new Error("The hc terminal did not report readiness; message was not sent.");
        break;
      }
      let check;
      try {
        const timeout = String(Math.min(1, remaining / 1000));
        const { stdout } = await exec(this.command, ["wait", "--json", "--timeout", timeout, "--", address],
          { signal, timeout: COMMAND_TIMEOUT_MS });
        check = JSON.parse(stdout);
        if (check?.terminal !== terminal.address) throw new Error();
      } catch (error) {
        const detail = hcError(error);
        if (missing(detail) || finished(detail)) throw new Error(NO_TERMINAL);
        if (signal.aborted) throw new DOMException("hc send cancelled before delivery.", "AbortError");
        throw new Error("Could not check hc readiness; message was not sent.");
      }
      if (check.reason === "exit") throw new Error(NO_TERMINAL);
      status = extractStatusState(check.status);
      if (!status && check.reason !== "timeout") {
        throw new Error("hc readiness check interrupted; message was not sent.");
      }
    }
    if (status === "blocked") throw new Error(BLOCKED_TERMINAL);
    // No authorization decision made before a boot wait is still current.
    const fresh = await this.get(address, signal);
    if (fresh?.state !== "live") throw new Error(NO_TERMINAL);
    if (fresh.status?.state === "blocked") throw new Error(BLOCKED_TERMINAL);
    return fresh;
  }

  async keys(address: string, keys: string[], signal: AbortSignal): Promise<void> {
    try {
      await exec(this.command, ["keys", "--json", "--", address, ...keys], { signal, timeout: 5_000 });
    } catch {
      throw new Error("Could not confirm hc key delivery.");
    }
  }

  async label(address: string, labels: Record<string, string>): Promise<void> {
    const pairs = Object.entries(labels).map(([k, v]) => `${k}=${v}`);
    if (!pairs.length) return;
    try {
      await exec(this.command, ["label", "--json", address, ...pairs], { timeout: COMMAND_TIMEOUT_MS });
    } catch (error) {
      const detail = hcError(error);
      if (!missing(detail) && !finished(detail)) throw new Error("Could not label the hc terminal.");
    }
  }

  async isReapable(address: string): Promise<boolean> {
    const term = await this.get(address);
    return idleAndUnheld(term) && !await this.hasLiveChildren(term.address);
  }

  private hasLiveChildren(address: string): Promise<boolean> {
    // Compact ls rows aren't authoritative parent records. Ask the core for
    // a full snapshot filtered on its actual parent/child relation.
    return new Promise<boolean>((resolve, reject) => {
      const deadline = setTimeout(() => finish(), 5_000);
      const sub = this.watch(["events", "--json", "--children-of", address], (event) => {
        if (event.type === "snapshot") finish(event.terminals.some((child) => child.state === "live"));
      }, { onError: () => finish() });
      function finish(live?: boolean) {
        clearTimeout(deadline);
        Promise.resolve(sub.close()).then(() => {
          if (live !== undefined) resolve(live);
          else reject(new Error("Could not check for live hc children."));
        }, reject);
      }
    });
  }

  async killAndRemove(address: string): Promise<void> {
    try {
      await exec(this.command, ["kill", "--json", "--", address], { timeout: COMMAND_TIMEOUT_MS });
    } catch (error) {
      const detail = hcError(error);
      if (!missing(detail) && !finished(detail)) throw new Error("Could not stop the hc terminal.");
    }
    try {
      await exec(this.command, ["rm", "--json", "--", address], { timeout: COMMAND_TIMEOUT_MS });
    } catch (error) {
      if (!missing(hcError(error))) throw new Error("Could not remove the hc terminal.");
    }
  }

  async listLive(labels?: Record<string, string>, signal?: AbortSignal): Promise<HcTerminal[]> {
    const args = ["ls", "--json"];
    for (const [k, v] of Object.entries(labels ?? {})) args.push("--label", `${k}=${v}`);
    try {
      const { stdout } = await exec(this.command, args, { signal, timeout: COMMAND_TIMEOUT_MS });
      const { terminals } = JSON.parse(stdout);
      if (!Array.isArray(terminals) || !terminals.every(isTerminalRow)) throw new Error();
      return terminals.map(normalizeTerminal).filter((t) => t.state === "live");
    } catch {
      if (signal?.aborted) throw new DOMException("hc listing cancelled.", "AbortError");
      throw new Error("Could not list the hc terminals.");
    }
  }

  watchEvents(
    labels: Record<string, string> | undefined,
    onEvent: (event: HcWatchEvent) => void,
    options: HcWatchOptions = {},
  ): HcEventSubscription {
    const args = ["events", "--json"];
    for (const [k, v] of Object.entries(labels ?? {})) args.push("--label", `${k}=${v}`);
    return this.watch(args, onEvent, options);
  }

  private watch(args: string[], onEvent: (event: HcWatchEvent) => void, options: HcWatchOptions): HcEventSubscription {
    const baseBackoffMs = options.reconnectBaseMs ?? 500;
    const maxBackoffMs = options.reconnectMaxMs ?? 5_000;

    let closed = false;
    let closing: Promise<void> | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    let childClosed: Promise<void> = Promise.resolve();
    let rl: ReturnType<typeof createInterface> | undefined;
    let reconnectTimer: NodeJS.Timeout | undefined;
    let attempts = 0;

    const parseLine = (line: string, state: { snapshotSeq?: number }): boolean => {
      const trimmed = line.trim();
      if (!trimmed) return false;
      let msg: any;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return false;
      }
      if (!msg || typeof msg !== "object") return false;

      // Initial snapshot and missed-event resync carry full records. Never
      // turn a malformed snapshot into an authoritative empty set.
      const snapshot = msg.method === "missed" ? msg.params : msg;
      if (Array.isArray(snapshot?.terminals) && snapshot.terminals.every(isTerminalRow)) {
        if (typeof snapshot.seq === "number") state.snapshotSeq = snapshot.seq;
        onEvent({ type: "snapshot", terminals: snapshot.terminals.map(normalizeTerminal) });
        return true;
      }
      if (msg.method === "missed") {
        onEvent({ type: "missed" });
        return true;
      }

      if (msg.method === "event" && msg.params && typeof msg.params === "object") {
        const params = msg.params;
        if (typeof params.seq === "number" && state.snapshotSeq !== undefined && params.seq <= state.snapshotSeq) {
          return true;
        }
        const address = typeof params.terminal === "string"
          ? params.terminal
          : typeof params.data?.address === "string"
            ? params.data.address
            : undefined;
        if (!address) return true;
        switch (params.type) {
          case "status":
            onEvent({ type: "status", address, status: normalizeStatus(params.data?.status) });
            return true;
          case "created":
            if (params.data?.state === "finished") {
              onEvent({ type: "ended", address });
            } else {
              onEvent({ type: "created", terminal: normalizeTerminal({ ...params.data, address, state: "live" }) });
            }
            return true;
          case "labels":
            onEvent({ type: "labels", address, labels: normalizeLabels(params.data?.labels) ?? {} });
            return true;
          case "finished":
          case "removed":
          case "lost":
          case "restarted":
            onEvent({ type: "ended", address });
            return true;
          default:
            return true;
        }
      }

      return typeof msg.method === "string";
    };

    const spawnWatcher = () => {
      if (closed || options.signal?.aborted) return;
      const proc = spawn(this.command, args, {
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "ignore"],
      });
      child = proc;
      const streamState: { snapshotSeq?: number } = {};
      let ended = false;

      const iface = createInterface({ input: proc.stdout! });
      rl = iface;
      iface.on("line", (line) => {
        if (closed || child !== proc) return;
        if (parseLine(line, streamState)) attempts = 0;
      });

      childClosed = new Promise<void>((resolve) => {
        const finish = (reason?: string) => {
          if (ended) return;
          ended = true;
          iface.close();
          if (rl === iface) rl = undefined;
          if (child === proc) child = undefined;
          resolve();
          if (closed || options.signal?.aborted) return;
          options.onError?.(new Error(`hc events exited (${reason ?? "unknown"}).`));
          if (closed || options.signal?.aborted) return;
          onEvent({ type: "disconnected" });
          if (closed || options.signal?.aborted) return;
          const delay = Math.min(maxBackoffMs, baseBackoffMs * 2 ** Math.min(attempts, 10));
          attempts += 1;
          reconnectTimer = setTimeout(() => {
            reconnectTimer = undefined;
            spawnWatcher();
          }, delay);
          reconnectTimer.unref();
        };
        proc.once("error", () => finish("could not start"));
        proc.once("close", (code, sig) => finish(String(code ?? sig ?? "closed")));
      });
    };

    const onAbort = () => {
      void close();
    };

    const close = (): Promise<void> => {
      if (closing) return closing;
      closed = true;
      options.signal?.removeEventListener("abort", onAbort);
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      rl?.close();
      rl = undefined;
      const proc = child;
      const wait = childClosed;
      closing = (async () => {
        if (proc?.pid) {
          proc.stdout?.destroy();
          const killProc = (sig: NodeJS.Signals) => {
            try {
              if (process.platform !== "win32") process.kill(-proc.pid!, sig);
              else proc.kill(sig);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
            }
          };
          killProc("SIGTERM");
          const timer = setTimeout(() => killProc("SIGKILL"), 2_000);
          timer.unref();
          await wait;
          clearTimeout(timer);
        } else {
          await wait;
        }
      })();
      return closing;
    };

    if (options.signal) {
      if (options.signal.aborted) {
        closed = true;
        return { close };
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    spawnWatcher();
    return { close };
  }
}
