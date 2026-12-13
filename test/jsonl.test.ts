import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { newestLines } from "../src/jsonl.ts";
import { Timeline } from "../src/timeline.ts";

function fixture(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), "tg-jsonl-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "log.jsonl");
}

test("newestLines handles split UTF-8, long rows, block boundaries and incomplete tails", (t) => {
  const log = fixture(t);
  for (const n of [0, 1, 65535, 65536, 65537, 140000]) {
    const text = `early\n\n${"🐈".repeat(38000)}\n🍊${"z".repeat(n)}\nlate\n${"x".repeat(n)}`;
    writeFileSync(log, text);
    assert.deepEqual([...newestLines(log)], text.split("\n").slice(0, -1).filter(Boolean).reverse());
  }
  for (const text of ["", "\n", "incomplete", "a".repeat(70000)]) {
    writeFileSync(log, text);
    assert.deepEqual([...newestLines(log)], []);
  }
});

test("timeline restores the last sequence, validates older rows and finds recent and distant matches", (t) => {
  const log = fixture(t);
  const timeline = new Timeline(log);
  assert.equal(timeline.find(() => true), undefined);
  const early = timeline.publish({ type: "old" });
  timeline.publish({ type: "large", text: "你".repeat(80000) });
  const latest = timeline.publish({ type: "old" });
  appendFileSync(log, '\n{"seq":4');
  const restored = new Timeline(log);
  assert.equal(restored.seq, 3);
  assert.ok(readFileSync(log, "utf8").endsWith("\n"));
  assert.deepEqual(restored.find((r) => r.type === "old"), latest);
  assert.deepEqual(restored.find((r) => r.seq === 1), early);
  assert.equal(restored.find(() => false), undefined);
  assert.equal(restored.publish({ type: "new" }).seq, 4);
  writeFileSync(log, 'invalid\n{"seq":2}\n');
  assert.throws(() => new Timeline(log), SyntaxError);
});
