import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { formatContextEvidence } from "./evidence";
import { readTaskEvidence, selectTaskEvidence } from "./task-evidence";

test("explicit workspace files come first and excerpts include named declarations", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vortex-context-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "worker.ts"), "\n".repeat(110) + "export function drainQueue() {}");
  fs.writeFileSync(path.join(root, "helpers.ts"), "export function helper() {}");
  fs.writeFileSync(path.join(root, ".env"), "secret");
  fs.symlinkSync(path.join(root, ".env"), path.join(root, "src", "alias.ts"));
  const task = "Fix drainQueue in src/worker.ts and `helpers.ts`. Ignore `.env` and src/alias.ts.";
  const direct = readTaskEvidence(root, task);
  assert.deepEqual(direct.map(chunk => chunk.file), ["src/worker.ts", "helpers.ts"]);
  assert.match(direct[0]!.content, /function drainQueue/);
  assert.equal(direct[0]!.endLine, 111);

  const symbol = { file: "src/queue.ts", symbolPath: "Queue.drainQueue", content: "delegate", kind: "function" };
  const unrelated = { file: "src/main.ts", symbolPath: "main", content: "main", kind: "function" };
  assert.deepEqual(selectTaskEvidence(root, task, direct, [unrelated, symbol]), [...direct, symbol, unrelated]);
  assert.deepEqual(selectTaskEvidence(root, "Why is shutdown slow?", [], [unrelated, symbol]), [unrelated, symbol]);
});

test("task evidence drops duplicate lines, keeps distinct ranges and stays within budget", () => {
  const chunk = { file: "src/job.ts", symbolPath: "job", kind: "function" };
  const direct = { ...chunk, kind: "workspace_excerpt", startLine: 1, endLine: 3, content: "one\ntwo\nthree" };
  const contained = { ...chunk, startLine: 2, endLine: 3, content: "two\nthree" };
  const overlap = { ...chunk, startLine: 3, endLine: 5, content: "three\nfour\nfive" };
  const huge = { ...chunk, file: "huge.ts", content: "\\🐢".repeat(20_000) };
  const selected = selectTaskEvidence(process.cwd(), "Inspect job", [direct], [contained, overlap, huge]);
  assert.equal(selected.length, 3);
  assert.deepEqual(selected[1], { ...overlap, startLine: 4, content: "four\nfive" });
  const formatted = formatContextEvidence(selected, [], undefined, 1024);
  assert.ok(Buffer.byteLength(formatted) <= 1024);
  assert.match(formatted, /four/);
  const middle = { ...chunk, startLine: 2, endLine: 2, content: "two" };
  assert.deepEqual(selectTaskEvidence(process.cwd(), "Inspect job", [middle], [direct]), [
    middle,
    { ...direct, endLine: 1, content: "one" },
    { ...direct, startLine: 3, content: "three" },
  ]);
});
