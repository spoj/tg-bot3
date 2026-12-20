import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
  discoverResumeId,
  formatLaunchMarker,
  HarnessRegistry,
  sanitizeConvFilename,
  tomlString,
} from "../src/harnesses.ts";
import { Hc, type HcWatchEvent } from "../src/hc.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

test("tomlString escapes quotes, backslashes, newlines, and DEL as a valid TOML basic string", () => {
  assert.equal(tomlString('hello "world"\nline2\\path\t\u007f'), '"hello \\"world\\"\\nline2\\\\path\\t\\u007f"');
});

test("sanitizeConvFilename maps chat:thread keys to collision-free safe filenames", () => {
  assert.equal(sanitizeConvFilename("829096380:15996"), "829096380_15996");
  assert.equal(sanitizeConvFilename("-10012345:0"), "g10012345_0");
});

test("built-in presets build correct fresh and resume launch plans for agy, pi, claude, and codex", () => {
  const registry = new HarnessRegistry();
  assert.deepEqual(registry.names(), ["agy", "pi", "codex", "claude"]);

  const baseCtx = {
    convKey: "10:77",
    promptText: '## Telegram conversation (10:77)\nUse "$TG" to reply.',
    promptFile: "/tmp/state/prompts/10_77.md",
    agentsMdPath: "/tmp/state/AGENTS.md",
    launchId: "launch-abc",
  };

  // 1. agy fresh & resume
  const agyFresh = registry.buildLaunch("agy", baseCtx);
  assert.equal(agyFresh.env?.AGY_PROMPT_FILE, "/tmp/state/prompts/10_77.md");
  assert.equal(agyFresh.resumeId, undefined);
  assert.equal(agyFresh.discoverResumeId, true);
  assert.equal(agyFresh.argv[0], "agy");
  assert.equal(agyFresh.argv[1], "--dangerously-skip-permissions");
  assert.equal(agyFresh.argv[2], "-i");
  assert.match(agyFresh.argv[3]!, /tg-bot3-run:launch-abc/);
  assert.match(agyFresh.argv[3]!, /"\$TG" -/);
  assert.equal(agyFresh.env?.AGY_CLI_OSC7501, "on");
  assert.match(agyFresh.argv[3]!, /\/tmp\/state\/prompts\/10_77\.md/);
  assert.match(agyFresh.argv[3]!, /\/tmp\/state\/AGENTS\.md/);

  const agyResume = registry.buildLaunch("agy", { ...baseCtx, resumeId: "conv-123" });
  assert.equal(agyResume.resumeId, "conv-123");
  assert.equal(agyResume.discoverResumeId, false);
  assert.deepEqual(agyResume.argv.slice(0, 4), ["agy", "--dangerously-skip-permissions", "--conversation", "conv-123"]);
  assert.equal(agyResume.argv[4], "-i");
  assert.equal(agyResume.env?.AGY_PROMPT_FILE, "/tmp/state/prompts/10_77.md");

  // 2. pi fresh & resume
  const piFresh = registry.buildLaunch("pi", baseCtx);
  assert.ok(piFresh.resumeId && UUID_RE.test(piFresh.resumeId));
  assert.equal(piFresh.discoverResumeId, false);
  assert.equal(piFresh.env, undefined);
  assert.deepEqual(piFresh.argv, [
    "pi",
    "--session-id", piFresh.resumeId,
    "--name", "tg 10:77",
    "--append-system-prompt", baseCtx.promptText,
  ]);

  const piResume = registry.buildLaunch("pi", { ...baseCtx, resumeId: piFresh.resumeId });
  assert.equal(piResume.resumeId, piFresh.resumeId);
  assert.deepEqual(piResume.argv, piFresh.argv);

  // 3. claude fresh & resume
  const claudeFresh = registry.buildLaunch("claude", baseCtx);
  assert.ok(claudeFresh.resumeId && UUID_RE.test(claudeFresh.resumeId));
  assert.equal(claudeFresh.discoverResumeId, false);
  assert.deepEqual(claudeFresh.argv, [
    "claude",
    "--dangerously-skip-permissions",
    "--append-system-prompt", baseCtx.promptText,
    "--session-id", claudeFresh.resumeId,
  ]);

  const claudeResume = registry.buildLaunch("claude", { ...baseCtx, resumeId: claudeFresh.resumeId });
  assert.equal(claudeResume.resumeId, claudeFresh.resumeId);
  assert.deepEqual(claudeResume.argv, [
    "claude",
    "--dangerously-skip-permissions",
    "--append-system-prompt", baseCtx.promptText,
    "--resume", claudeFresh.resumeId,
  ]);

  // 4. codex fresh & resume
  const codexFresh = registry.buildLaunch("codex", baseCtx);
  for (const arg of ["--remote=ws://localhost:5001", "--cloud"]) {
    const remote = new HarnessRegistry({ harnesses: { codex: { args: [arg] } } });
    assert.equal(remote.localCodexBin("codex"), undefined);
    assert.ok(!remote.buildLaunch("codex", baseCtx).argv.some(a => a.includes("tui.terminal_title")));
  }
  assert.equal(codexFresh.resumeId, undefined);
  assert.equal(codexFresh.discoverResumeId, true);
  assert.deepEqual(codexFresh.argv, [
    "codex",
    "--no-daemon",
    "--dangerously-bypass-approvals-and-sandbox",
    "--dangerously-bypass-hook-trust",
    "-c", "check_for_update_on_startup=false",
    "-c", 'tui.terminal_title=["thread-title"]',
    "-c", `developer_instructions=${tomlString(baseCtx.promptText)}`,
  ]);

  const codexResume = registry.buildLaunch("codex", { ...baseCtx, resumeId: "01a1e824-d3dc-7281-9964-da9d356a08ac" });
  assert.equal(codexResume.resumeId, "01a1e824-d3dc-7281-9964-da9d356a08ac");
  assert.equal(codexResume.discoverResumeId, false);
  assert.deepEqual(codexResume.argv, [
    "codex",
    "resume",
    "--no-daemon",
    "--dangerously-bypass-approvals-and-sandbox",
    "--dangerously-bypass-hook-trust",
    "-c", "check_for_update_on_startup=false",
    "-c", `developer_instructions=${tomlString(baseCtx.promptText)}`,
    "01a1e824-d3dc-7281-9964-da9d356a08ac",
  ]);
});

test("HarnessRegistry supports legacy agy override, per-harness bin/args, custom aliases, and generic custom harnesses", () => {
  const legacy = new HarnessRegistry({ legacyAgy: "/opt/bin/agy-legacy" });
  const planLegacy = legacy.buildLaunch("agy", {
    convKey: "1:0",
    promptText: "hi",
    promptFile: "/tmp/p.md",
    launchId: "l1",
  });
  assert.equal(planLegacy.argv[0], "/opt/bin/agy-legacy");

  const registry = new HarnessRegistry({
    legacyAgy: "/opt/bin/agy-legacy",
    harnesses: {
      agy: { bin: "/custom/agy", args: ["--effort", "high"] },
      "codex-mini": { preset: "codex", args: ["-m", "o3-mini"] },
      custom: { bin: "/usr/local/bin/my-agent", args: ["--mode", "tg"] },
    },
  });
  assert.deepEqual(registry.names(), ["agy", "pi", "codex", "claude", "codex-mini", "custom"]);
  assert.equal(registry.resolveName("CODEX-MINI"), "codex-mini");
  assert.equal(registry.resolveName("nonexistent"), undefined);
  assert.equal(registry.basePreset("codex-mini"), "codex");

  const agyPlan = registry.buildLaunch("agy", {
    convKey: "1:0",
    promptText: "hi",
    promptFile: "/tmp/p.md",
    launchId: "l2",
  });
  assert.deepEqual(agyPlan.argv.slice(0, 4), ["/custom/agy", "--dangerously-skip-permissions", "--effort", "high"]);

  const miniResume = registry.buildLaunch("codex-mini", {
    convKey: "1:0",
    promptText: "hi",
    promptFile: "/tmp/p.md",
    launchId: "l3",
    resumeId: "01a1e824-d3dc-7281-9964-da9d356a08ac",
  });
  assert.deepEqual(miniResume.argv.slice(-3), ["-m", "o3-mini", "01a1e824-d3dc-7281-9964-da9d356a08ac"]);

  const customPlan = registry.buildLaunch("custom", {
    convKey: "1:0",
    promptText: "hi",
    promptFile: "/tmp/p.md",
    launchId: "l4",
  });
  assert.deepEqual(customPlan.argv, ["/usr/local/bin/my-agent", "--mode", "tg"]);
  assert.equal(customPlan.env?.TG_PROMPT_FILE, "/tmp/p.md");
});

test("discoverResumeId uniquely matches agy and codex sessions and refuses ambiguous matches", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "tg-bot3-discover-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const now = Date.now();
  const agyDir = path.join(dir, "brain");
  const uuid1 = "11111111-1111-4111-8111-111111111111";
  const uuid2 = "22222222-2222-4222-8222-222222222222";
  mkdirSync(path.join(agyDir, uuid1, ".system_generated", "logs"), { recursive: true });
  mkdirSync(path.join(agyDir, uuid2, ".system_generated", "logs"), { recursive: true });
  writeFileSync(
    path.join(agyDir, uuid1, ".system_generated", "logs", "transcript.jsonl"),
    JSON.stringify({ content: `Session started (${formatLaunchMarker("run-agy-1")})` }) + "\n",
  );
  writeFileSync(
    path.join(agyDir, uuid2, ".system_generated", "logs", "transcript.jsonl"),
    JSON.stringify({ content: "unrelated manual session" }) + "\n",
  );

  assert.equal(
    discoverResumeId({ preset: "agy", launchId: "run-agy-1", launchedAtMs: now, agyBrainDir: agyDir, nowMs: now }),
    uuid1,
  );
  assert.equal(
    discoverResumeId({ preset: "agy", launchId: "run-missing", launchedAtMs: now, agyBrainDir: agyDir, nowMs: now }),
    undefined,
  );

  // Ambiguous match (>1 transcripts containing same marker) -> returns undefined safely.
  writeFileSync(
    path.join(agyDir, uuid2, ".system_generated", "logs", "transcript.jsonl"),
    JSON.stringify({ content: `duplicate (${formatLaunchMarker("run-agy-1")})` }) + "\n",
  );
  assert.equal(
    discoverResumeId({ preset: "agy", launchId: "run-agy-1", launchedAtMs: now, agyBrainDir: agyDir, nowMs: now }),
    undefined,
  );

  // Codex discovery
  const codexDir = path.join(dir, "codex-sessions");
  const d = new Date(now);
  const pad = (n: number) => String(n).padStart(2, "0");
  const dayDir = path.join(codexDir, String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
  mkdirSync(dayDir, { recursive: true });
  const codexUuid = "33333333-3333-4333-8333-333333333333";
  const otherUuid = "44444444-4444-4444-8444-444444444444";
  writeFileSync(
    path.join(dayDir, `rollout-2026-11-24T16-00-00-${codexUuid}.jsonl`),
    JSON.stringify({ type: "session_meta", payload: { id: codexUuid, cwd: "/home/spoj" } }) + "\n"
      + JSON.stringify({ type: "response_item", payload: { role: "developer", content: [{ text: `<!-- ${formatLaunchMarker("run-codex-1")} -->` }] } }) + "\n",
  );
  writeFileSync(
    path.join(dayDir, `rollout-2026-11-24T16-00-01-${otherUuid}.jsonl`),
    JSON.stringify({ type: "session_meta", payload: { id: otherUuid, source: { subagent: { thread_spawn: { parent_thread_id: codexUuid } } } } }) + "\n"
      + JSON.stringify({ type: "response_item", payload: { role: "developer", content: [{ text: formatLaunchMarker("run-codex-1") }] } }) + "\n",
  );

  assert.equal(
    discoverResumeId({ preset: "codex", launchId: "run-codex-1", launchedAtMs: now, codexSessionsDir: codexDir, nowMs: now }),
    codexUuid,
  );
  assert.equal(
    discoverResumeId({ preset: "codex", launchId: "run-codex-missing", launchedAtMs: now, codexSessionsDir: codexDir, nowMs: now }),
    undefined,
  );
});

test("Hc.listLive normalizes string statuses and Hc.watchEvents parses snapshots, events, seq filtering, missed, reconnect, and clean close", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "tg-bot3-hc-events-"));
  const callsPath = path.join(dir, "hc-calls.jsonl");
  const counterPath = path.join(dir, "events-count.txt");
  const fakeHc = path.join(dir, "fake-hc");
  writeFileSync(
    fakeHc,
    `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args) + "\\n");

if (args[0] === "ls") {
  console.log(JSON.stringify({
    hidden_finished: 1,
    terminals: [
      { address: "t1", state: "live", status: "working", name: "tg-10-1" },
      { address: "t2", state: "live", status: "done", name: "tg-10-2" },
      { address: "t3", state: "live", status: null, name: "tg-10-3" },
    ],
  }));
  process.exit(0);
}

if (args[0] === "events") {
  const count = (existsSync(${JSON.stringify(counterPath)}) ? Number(readFileSync(${JSON.stringify(counterPath)}, "utf8")) : 0) + 1;
  writeFileSync(${JSON.stringify(counterPath)}, String(count));
  if (count === 1) {
    // Emit initial snapshot (including finished terminal), stale seq event (ignored), live status, missed, then exit unexpectedly!
    console.log(JSON.stringify({
      channel: null,
      seq: 10,
      terminals: [
        { address: "t1", state: "live", status: { app: "antigravity", state: "working" } },
        { address: "t_old", state: "finished", status: null },
      ],
    }));
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "event",
      params: { seq: 10, terminal: "t1", type: "status", data: { status: { state: "done" } } },
    }));
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "event",
      params: { seq: 11, terminal: "t2", type: "status", data: { status: { state: "working" } } },
    }));
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "missed",
      params: {},
    }));
    setTimeout(() => process.exit(1), 20);
  } else {
    // Second connection after reconnect: emit fresh snapshot, finished event, and stay open until SIGTERM.
    console.log(JSON.stringify({
      channel: null,
      seq: 20,
      terminals: [
        { address: "t2", state: "live", status: { state: "working" } },
      ],
    }));
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "event",
      params: { seq: 21, terminal: "t2", type: "finished", data: { exit_code: 0 } },
    }));
    setInterval(() => {}, 10_000);
  }
}
`,
  );
  chmodSync(fakeHc, 0o755);

  const hc = new Hc(fakeHc);
  const live = await hc.listLive({ owner: "tg-bot3", bot: "tg-bot" });
  assert.deepEqual(
    live.map((term) => ({ address: term.address, state: term.state, status: term.status })),
    [
      { address: "t1", state: "live", status: { state: "working" } },
      { address: "t2", state: "live", status: { state: "done" } },
      { address: "t3", state: "live", status: null },
    ],
  );

  const events: HcWatchEvent[] = [];
  const errors: unknown[] = [];
  const sub = hc.watchEvents(
    { owner: "tg-bot3", bot: "tg-bot" },
    (ev) => events.push(ev),
    { onError: (err) => errors.push(err), reconnectBaseMs: 30, reconnectMaxMs: 60 },
  );
  t.after(async () => {
    await sub.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Wait for initial connection + unexpected exit + reconnect snapshot + finished event.
  for (let i = 0; i < 200; i++) {
    if (events.some((e) => e.type === "ended" && e.address === "t2")) break;
    await sleep(15);
  }

  assert.equal(errors.length, 1);
  // First snapshot had t1 working & t_old finished; seq 10 stale done for t1 must be ignored!
  assert.equal(events[0]?.type, "snapshot");
  assert.deepEqual(
    events.filter((e) => e.type !== "snapshot"),
    [
      { type: "status", address: "t2", status: { state: "working" } },
      { type: "missed" },
      { type: "disconnected" },
      { type: "ended", address: "t2" },
    ],
  );
  assert.equal(events.filter((e) => e.type === "snapshot").length, 2);

  await sub.close();
  const calls = readFileSync(callsPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
  assert.deepEqual(calls[0], ["ls", "--json", "--label", "owner=tg-bot3", "--label", "bot=tg-bot"]);
  assert.deepEqual(calls[1], ["events", "--json", "--label", "owner=tg-bot3", "--label", "bot=tg-bot"]);
  assert.deepEqual(calls[2], ["events", "--json", "--label", "owner=tg-bot3", "--label", "bot=tg-bot"]);
});

test("Hc.label updates labels (ignoring finished/not_found) and Hc.watchEvents parses unfiltered created and labels events", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "tg-bot3-hc-labels-"));
  const callsPath = path.join(dir, "hc-calls.jsonl");
  const fakeHc = path.join(dir, "fake-hc");
  writeFileSync(
    fakeHc,
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(args) + "\\n");

if (args[0] === "label") {
  if (args[2] === "t_gone") {
    process.stderr.write(JSON.stringify({ error: { kind: "not_found", message: "missing" } }) + "\\n");
    process.exit(3);
  }
  console.log(JSON.stringify({ ok: true }));
  process.exit(0);
}

if (args[0] === "events") {
  console.log(JSON.stringify({ channel: null, seq: 5, terminals: [] }));
  console.log(JSON.stringify({
    jsonrpc: "2.0",
    method: "event",
    params: {
      seq: 6,
      terminal: "t9",
      type: "created",
      data: { address: "t9", state: "live", name: "worker", labels: { where: "rf ap" }, status: { state: "idle" } },
    },
  }));
  console.log(JSON.stringify({
    jsonrpc: "2.0",
    method: "event",
    params: {
      seq: 7,
      terminal: "t9",
      type: "labels",
      data: { labels: { where: "rf ap", run: "run999" } },
    },
  }));
  setInterval(() => {}, 10_000);
}
`,
  );
  chmodSync(fakeHc, 0o755);

  const hc = new Hc(fakeHc);
  await hc.label("t9", { where: "tg:hc labels" });
  await hc.label("t_gone", { where: "tg:gone" }); // exit 3 ignored

  const events: HcWatchEvent[] = [];
  const sub = hc.watchEvents({}, (ev) => events.push(ev));
  t.after(async () => {
    await sub.close();
    rmSync(dir, { recursive: true, force: true });
  });

  for (let i = 0; i < 100; i++) {
    if (events.some((e) => e.type === "labels")) break;
    await sleep(15);
  }
  await sub.close();

  assert.equal(events[0]?.type, "snapshot");
  assert.equal(events[1]?.type, "created");
  if (events[1]?.type === "created") {
    assert.equal(events[1].terminal.address, "t9");
    assert.equal(events[1].terminal.where, "rf ap");
    assert.equal(events[1].terminal.name, "worker");
  }
  assert.deepEqual(events[2], { type: "labels", address: "t9", labels: { where: "rf ap", run: "run999" } });

  const calls = readFileSync(callsPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
  assert.deepEqual(calls[0], ["label", "--json", "t9", "where=tg:hc labels"]);
  assert.deepEqual(calls[1], ["label", "--json", "t_gone", "where=tg:gone"]);
  assert.deepEqual(calls[2], ["events", "--json"]);
});
