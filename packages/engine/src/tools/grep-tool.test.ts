import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GrepTool } from "./grep-tool";

test("grep finds Python and Markdown and leaves environment files out of results", async t => {
  const root = mkdtempSync(join(tmpdir(), "vortex-grep-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "code.py"), "# fixtureToken");
  writeFileSync(join(root, "README.md"), "fixtureToken");
  writeFileSync(join(root, ".env.local"), "fixtureToken");
  const result = await new GrepTool(root).executeStructured({ pattern: "fixtureToken" });
  assert.equal(result.status, "ok");
  assert.match(result.output, /code\.py:1/);
  assert.match(result.output, /README\.md:1/);
  assert.doesNotMatch(result.output, /\.env/);
});
