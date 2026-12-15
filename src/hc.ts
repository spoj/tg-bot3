import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, watch } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const exec = promisify(execFile);

export type DeliverMode = "always" | "idle";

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
  join: string;
  readyFile: string;
  session?: string;
  lmkHome?: string;
  deliver?: DeliverMode;
  env?: Record<string, string>;
  argv: string[];
};

export interface HcClient {
  spawn(spec: SpawnSpec): Promise<string>;
  get(address: string): Promise<HcTerminal | null>;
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
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function normalizeTerminal(raw: any): HcTerminal {
  const labels = normalizeLabels(raw?.labels);
  return {
    address: String(raw?.address ?? ""),
    state: raw?.state === "live" ? "live" : "finished",
    name: typeof raw?.name === "string" ? raw.name : null,
    title: typeof raw?.title === "string" ? raw.title : undefined,
    turn: typeof raw?.turn === "number" ? raw.turn : undefined,
    where: typeof raw?.where === "string" ? raw.where : labels?.where,
    parent: raw?.parent ?? null,
    status: normalizeStatus(raw?.status),
    labels,
    argv: Array.isArray(raw?.argv) ? raw.argv.map(String) : undefined,
    pid: typeof raw?.pid === "number" ? raw.pid : undefined,
    created_ms: typeof raw?.created_ms === "number" ? raw.created_ms : undefined,
  };
}

export function sanitizeTerminalName(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return (cleaned || "tg").slice(0, 32);
}

// Only pre-label launches need this migration hint. A handover can change
// the room behind a live terminal while leaving the launch arguments intact.
function legacyRequestedGroups(argv?: string[]): string[] {
  if (!argv) return [];
  const wrapper = argv.slice(0, 2).findIndex(arg => /(?:^|[\\/])hc-lmk(?:-exec)?(?:\.cmd)?$/i.test(arg));
  if (wrapper < 0) return [];
  const encoded = argv[wrapper + (argv[wrapper + 1] === "_exec" ? 2 : 1)];
  if (!encoded?.startsWith("v1:")) return [];
  try {
    const { join } = JSON.parse(Buffer.from(encoded.slice(3), "base64url").toString("utf8"));
    return Array.isArray(join) ? join.filter(g => typeof g === "string" && g.length > 0) : [];
  } catch {
    return [];
  }
}

export function conflictingGroup(expected: string, bound?: string, terminal?: HcTerminal | null): string | undefined {
  const known = [bound, terminal?.labels?.group].filter(Boolean);
  if (known.length) return known.find(group => group !== expected);
  const requested = legacyRequestedGroups(terminal?.argv);
  return requested.includes(expected) ? undefined : requested[0];
}

// hc-lmk atomically renames its receipt. Keep the polling interval as a
// fallback on filesystems that drop notifications or cannot be watched.
function waitForReceiptTick(file: string, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    let watcher: ReturnType<typeof watch> | undefined;
    const timer = setTimeout(finish, 100);
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      watcher?.close();
      if (signal.aborted) reject(signal.reason);
      else resolve();
    }
    signal.addEventListener("abort", finish, { once: true });
    try {
      watcher = watch(path.dirname(file), (_, name) => {
        if ((!name || name === path.basename(file)) && existsSync(file)) finish();
      });
      watcher.on("error", () => watcher?.close());
    } catch {
      // The timer remains active.
    }
    if (existsSync(file)) finish(); // It may have arrived before watch() returned.
  });
}

type StartupOptions = { stateDir: string; signal: AbortSignal; readyTimeoutMs?: number };
type StartupReceipt = { fp?: string; groups?: string[]; warnings?: string[]; error?: string };

async function readReceipt(
  hc: HcClient, addr: string, spec: SpawnSpec, { signal, readyTimeoutMs = 90_000 }: StartupOptions,
): Promise<StartupReceipt> {
  const file = spec.readyFile;
  const deadline = Date.now() + readyTimeoutMs;
  let checks = 0;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
    if (++checks % 10 === 0) {
      const term = await hc.get(addr);
      if (!term || term.state !== "live") throw new Error(`hc terminal ${addr} exited before letmeknow became ready`);
    }
    await waitForReceiptTick(file, signal);
  }
  throw new Error(`Timed out waiting for ${spec.labels.harness} ${addr} to join letmeknow group ${spec.join}`);
}

export async function startHcTerminal(
  hc: HcClient, spec: Omit<SpawnSpec, "readyFile">, options: StartupOptions,
): Promise<{ addr: string; fp: string }> {
  const dir = path.join(options.stateDir, "ready");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const harness = spec.labels.harness;
  let session = spec.session;
  while (true) {
    options.signal.throwIfAborted();
    const readyFile = path.join(dir, `${randomUUID()}.json`);
    try {
      const launch = { ...spec, session, readyFile };
      const addr = await hc.spawn(launch);
      let accepted = false;
      try {
        const receipt = await readReceipt(hc, addr, launch, options);
        if (receipt?.error) {
          // A failed resume before a route opened is safe to retry only
          // after the original terminal has been successfully removed.
          if (session && receipt.fp === undefined && typeof receipt.error === "string") {
            session = undefined;
            continue;
          }
          throw new Error(`${harness} letmeknow startup failed: ${receipt.error}`);
        }
        if (typeof receipt?.fp !== "string" || !receipt.fp.trim()) throw new Error(`${harness} readiness receipt missing fp`);
        if (!Array.isArray(receipt.groups) || !receipt.groups.includes(spec.join)) {
          const detail = Array.isArray(receipt.warnings) ? receipt.warnings.join("; ") : "";
          throw new Error(`${harness} ${receipt.fp} did not join group ${spec.join}: ${detail}`);
        }
        accepted = true;
        return { addr, fp: receipt.fp };
      } finally {
        if (!accepted) await hc.killAndRemove(addr);
      }
    } finally {
      rmSync(readyFile, { force: true });
    }
  }
}

// hc run can fail after starting a program (e.g. saving its registry).
// Only a definite name collision means no terminal started.
function nameTaken(error: unknown): boolean {
  const { stderr, stdout } = error as { stderr?: string; stdout?: string };
  if (!stderr || stdout?.trim()) return false;
  if (stderr.trim() === "name already exists") return true;
  try {
    return JSON.parse(stderr)?.error?.kind === "name_taken";
  } catch {
    return false;
  }
}

export class Hc implements HcClient {
  private readonly command: string;
  private readonly hcLmk: string;

  constructor(command = "hc", hcLmk = "hc-lmk") {
    this.command = command;
    this.hcLmk = hcLmk;
  }

  async spawn(spec: SpawnSpec): Promise<string> {
    const base = [
      "--bg",
      "--json",
      "--no-parent",
      "--outlive-parent",
      "--no-notify",
      "--cwd", spec.cwd,
      "--join", spec.join,
      "--attach", "",
      "--ready-file", spec.readyFile,
      "--deliver", spec.deliver ?? "always",
    ];
    base.push("--keep-route");
    if (spec.lmkHome) base.push("--lmk-home", spec.lmkHome);
    if (spec.session) base.push("--session", spec.session);
    if (this.command !== "hc") base.push("--hc", this.command);
    for (const [k, v] of Object.entries(spec.labels)) base.push("--label", `${k}=${v}`);
    const envPairs = Object.entries(spec.env ?? {}).map(([k, v]) => `${k}=${v}`);
    const tail = envPairs.length ? ["--", "env", ...envPairs, ...spec.argv] : ["--", ...spec.argv];
    const runWith = async (name?: string): Promise<string> => {
      const args = [...base, ...(name ? ["--name", sanitizeTerminalName(name)] : []), ...tail];
      const { stdout } = await exec(this.hcLmk, args);
      const parsed = JSON.parse(stdout) as { address?: string };
      if (typeof parsed?.address !== "string" || !parsed.address.trim()) {
        throw new Error(`${this.hcLmk} did not return an address: ${stdout.trim()}`);
      }
      return parsed.address;
    };
    try {
      return await runWith(spec.name);
    } catch (error) {
      if (!spec.name || !nameTaken(error)) throw error;
      return runWith(undefined);
    }
  }

  async get(address: string): Promise<HcTerminal | null> {
    try {
      const { stdout } = await exec(this.command, ["get", "--json", address]);
      return normalizeTerminal(JSON.parse(stdout));
    } catch (error: any) {
      if (error?.code === 3 || /not_found/.test(String(error?.stderr ?? error?.stdout ?? ""))) return null;
      throw error;
    }
  }

  async keys(address: string, keys: string[], signal: AbortSignal): Promise<void> {
    await exec(this.command, ["keys", "--json", "--", address, ...keys], { signal, timeout: 5_000 });
  }

  async label(address: string, labels: Record<string, string>): Promise<void> {
    const pairs = Object.entries(labels).map(([k, v]) => `${k}=${v}`);
    if (!pairs.length) return;
    try {
      await exec(this.command, ["label", "--json", address, ...pairs]);
    } catch (error: any) {
      const msg = String(error?.stderr ?? error?.stdout ?? "");
      if (error?.code === 3 || error?.code === 11 || /not_found|finished/.test(msg)) return;
      throw error;
    }
  }

  async isReapable(address: string): Promise<boolean> {
    const term = await this.get(address);
    if (!term || term.state !== "live") return false;
    const status = term.status?.state;
    if (status !== "idle" && status !== "done") return false;
    const labels = term.labels ?? {};
    if (labels.hold && labels.hold !== "0" && labels.hold !== "false") return false;
    if (Number(labels.monitors ?? 0) > 0) return false;
    const { stdout } = await exec(this.command, ["ls", "--json"]);
    const data = JSON.parse(stdout || "{}") as { terminals?: HcTerminal[] };
    for (const other of data.terminals ?? []) {
      if (other.address === address || other.state !== "live") continue;
      if (other.parent === address) return false;
    }
    return true;
  }

  async killAndRemove(address: string): Promise<void> {
    try {
      await exec(this.command, ["kill", "--json", address]);
    } catch (error: any) {
      const msg = String(error?.stderr ?? error?.stdout ?? "");
      if (error?.code !== 3 && error?.code !== 11 && !/not_found|finished/.test(msg)) throw error;
    }
    try {
      await exec(this.command, ["rm", "--json", address]);
    } catch (error: any) {
      const msg = String(error?.stderr ?? error?.stdout ?? "");
      if (error?.code !== 3 && !/not_found/.test(msg)) throw error;
    }
  }

  async listLive(labels?: Record<string, string>, signal?: AbortSignal): Promise<HcTerminal[]> {
    const args = ["ls", "--json"];
    for (const [k, v] of Object.entries(labels ?? {})) args.push("--label", `${k}=${v}`);
    const { stdout } = await exec(this.command, args, { signal });
    const data = JSON.parse(stdout || "{}") as { terminals?: unknown[] };
    return (data.terminals ?? []).map(normalizeTerminal).filter((t) => Boolean(t.address));
  }

  watchEvents(
    labels: Record<string, string> | undefined,
    onEvent: (event: HcWatchEvent) => void,
    options: HcWatchOptions = {},
  ): HcEventSubscription {
    const args = ["events", "--json"];
    for (const [k, v] of Object.entries(labels ?? {})) args.push("--label", `${k}=${v}`);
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

      // Initial snapshot line: {"channel":null,"seq":...,"terminals":[...]}
      if (Array.isArray(msg.terminals)) {
        if (typeof msg.seq === "number") state.snapshotSeq = msg.seq;
        onEvent({
          type: "snapshot",
          terminals: msg.terminals.map(normalizeTerminal).filter((t: HcTerminal) => Boolean(t.address)),
        });
        return true;
      }

      if (msg.method === "missed") {
        if (Array.isArray(msg.params?.terminals)) {
          if (typeof msg.params.seq === "number") state.snapshotSeq = msg.params.seq;
          onEvent({
            type: "snapshot",
            terminals: msg.params.terminals.map(normalizeTerminal).filter((t: HcTerminal) => Boolean(t.address)),
          });
        } else {
          onEvent({ type: "missed" });
        }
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
              onEvent({ type: "created", terminal: normalizeTerminal({ ...params.data, address }) });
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
        stdio: ["ignore", "pipe", "pipe"],
      });
      child = proc;
      const streamState: { snapshotSeq?: number } = {};
      let stderrBuf = "";
      let ended = false;

      proc.stderr?.on("data", (chunk) => {
        stderrBuf = (stderrBuf + String(chunk)).slice(-2_000);
      });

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
          const detail = stderrBuf.trim();
          options.onError?.(new Error(`hc events exited (${reason ?? "unknown"})${detail ? `: ${detail}` : ""}`));
          onEvent({ type: "disconnected" });
          const delay = Math.min(maxBackoffMs, baseBackoffMs * 2 ** Math.min(attempts, 10));
          attempts += 1;
          reconnectTimer = setTimeout(() => {
            reconnectTimer = undefined;
            spawnWatcher();
          }, delay);
          reconnectTimer.unref();
        };
        proc.once("error", (err) => finish(err.message));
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
          proc.stderr?.destroy();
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
