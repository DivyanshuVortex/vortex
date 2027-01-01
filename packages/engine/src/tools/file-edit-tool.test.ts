import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { FileEditTool } from "./file-edit-tool";

test("file editing preserves literal replacement tokens and supports deletion", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vortex-edit-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "example.txt");
  const tool = new FileEditTool(root);
  fs.writeFileSync(file, "before old after");
  assert.equal((await tool.executeStructured({ path: "example.txt", target: "old", replacement: "$& $' $$" })).status, "ok");
  assert.equal(fs.readFileSync(file, "utf8"), "before $& $' $$ after");
  assert.equal((await tool.executeStructured({ path: "example.txt", target: "before ", replacement: "" })).status, "ok");
  assert.equal(fs.readFileSync(file, "utf8"), "$& $' $$ after");
});

test("file editing rejects empty, stale and overlapping targets with recovery instructions", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vortex-edit-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "example.txt");
  const tool = new FileEditTool(root);
  fs.writeFileSync(file, "aaa");
  for (const target of ["", "wrong", "aa"]) {
    const result = await tool.executeStructured({ path: "example.txt", target, replacement: "new" });
    assert.equal(result.status, "error");
    assert.match(result.output, /read_file.*example\.txt/);
  }
  assert.equal(fs.readFileSync(file, "utf8"), "aaa");
});
