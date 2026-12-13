import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { conflictingGroup, Hc, startHcTerminal, type SpawnSpec } from "../src/hc.ts";

test("current group metadata wins over stale hc-lmk launch arguments", () => {
  const opts = `v1:${Buffer.from(JSON.stringify({ join: ["old"] })).toString("base64url")}`;
  const term = { address: "t1", state: "live" as const, argv: ["/bin/hc-lmk-exec", opts] };
  assert.equal(conflictingGroup("current", "current", term), undefined);
  assert.equal(conflictingGroup("current", undefined, { ...term, labels: { group: "current" } }), undefined);
  assert.equal(conflictingGroup("current", "current", { ...term, labels: { group: "other" } }), "other");
  assert.equal(conflictingGroup("current", "other", { ...term, labels: { group: "current" } }), "other");
  for (const argv of [term.argv, ["hc-lmk", "_exec", opts], ["node", "C:\\bin\\hc-lmk", "_exec", opts]]) {
    assert.equal(conflictingGroup("current", undefined, { ...term, argv }), "old");
  }
  assert.equal(conflictingGroup("current", undefined, { ...term, argv: ["other", opts] }), undefined);
});

test("hc retries a confirmed name collision only, never an ambiguous spawn", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "tg-hc-names-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, "calls");
  const fake = path.join(dir, "fake-hc-lmk");
  writeFileSync(fake, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
const i = process.argv.indexOf("--name");
const name = i === -1 ? "unnamed" : process.argv[i + 1];
appendFileSync(${JSON.stringify(log)}, name + "\\n");
if (name === "unnamed") console.log('{"address":"t1"}');
else if (name === "bad-json") console.log('invalid');
else if (name === "no-address") console.log('{}');
else {
  console.error(JSON.stringify({ error: { kind: name === "collision" ? "name_taken" : "registry_save_failed" } }));
  process.exitCode = 1;
}
`, { mode: 0o700 });
  const hc = new Hc("hc", fake);
  const spec = { cwd: dir, labels: {}, join: "group", readyFile: path.join(dir, "ready"), argv: ["pi"] };
  for (const name of ["bad-json", "no-address", "unknown"]) {
    await assert.rejects(hc.spawn({ ...spec, name }));
  }
  assert.equal(await hc.spawn({ ...spec, name: "collision" }), "t1");
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["bad-json", "no-address", "unknown", "collision", "unnamed"]);
});

test("uncertain readiness or failed cleanup never starts a second terminal", async (t) => {
  const stateDir = mkdtempSync(path.join(tmpdir(), "tg-hc-ready-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const spec = { cwd: stateDir, labels: { harness: "pi" }, join: "group", argv: ["pi"], session: "dev/route" };
  for (const [receipt, error] of [
    [undefined, /Timed out/],
    [{ fp: spec.session, groups: "group" }, /did not join group/],
    [{ fp: spec.session, error: "check failed" }, /check failed/],
    [{ error: "session expired" }, /cleanup failed/],
  ] as const) {
    const hc = new Hc();
    const launches: SpawnSpec[] = [];
    const killed: string[] = [];
    hc.spawn = async launch => {
      launches.push(launch);
      if (receipt) writeFileSync(launch.readyFile, JSON.stringify(receipt));
      return "t1";
    };
    hc.killAndRemove = async addr => {
      killed.push(addr);
      if (receipt && !("fp" in receipt)) throw new Error("cleanup failed");
    };
    await assert.rejects(startHcTerminal(hc, spec, {
      stateDir, signal: new AbortController().signal, readyTimeoutMs: receipt ? 500 : 0,
    }), error);
    assert.equal(launches.length, 1);
    assert.deepEqual(killed, ["t1"]);
    assert.equal(existsSync(launches[0].readyFile), false);
  }
});
