import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { groundReviewFindings } from "./grounding";

test("grounding preserves findings and flags missing files and paths outside the root", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vortex-grounding-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, "repo");
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "valid.ts"), "export {};");
  fs.writeFileSync(path.join(dir, "outside.ts"), "export {};");
  fs.symlinkSync(path.join(dir, "outside.ts"), path.join(root, "link.ts"));
  const findings = ["valid.ts", "./valid.ts", "missing.ts", "../outside.ts", path.join(dir, "outside.ts"), "link.ts", "N/A"]
    .map((file) => ({ file, description: "Finding" }));
  const result = groundReviewFindings(findings, root);
  assert.equal(result.findings.length, findings.length);
  assert.equal(result.groundedCount, 2);
  assert.equal(result.ungroundedCount, 4);
  assert.equal(result.ungroundedFiles.length, 4);
  assert.equal(result.findings[0]!.description, "Finding");
  assert.equal(result.findings[2]!.ungrounded, true);
  assert.match(result.findings[2]!.description, /^\[UNVERIFIED FILE\]/);
  assert.equal(findings[2]!.description, "Finding");
  assert.equal(groundReviewFindings([{ description: "General finding" }], root).ungroundedCount, 0);
});
