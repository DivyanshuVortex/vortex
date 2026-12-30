import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyFile, loadIgnoreRules } from "./classifier";

test("classifyFile matches TEST_DIRS and GENERATED_DIRS relative to rootDir", () => {
  const rootDir = "/tmp/test/build/repo";
  const sourceFile = "/tmp/test/build/repo/src/index.ts";
  const classification = classifyFile(sourceFile, rootDir);

  assert.equal(classification.category, "source");
  assert.equal(classification.shouldIndex, true);
  assert.equal(classification.indexStrategy, "ast");

  const testFile = "/tmp/test/build/repo/tests/index.ts";
  const testClassification = classifyFile(testFile, rootDir);
  assert.equal(testClassification.category, "test");

  const generatedFile = "/tmp/test/build/repo/dist/index.js";
  const generatedClassification = classifyFile(generatedFile, rootDir);
  assert.equal(generatedClassification.category, "generated");
  assert.equal(generatedClassification.shouldIndex, false);
});

test("loadIgnoreRules allows configured dotfiles while excluding sensitive dotfiles", () => {
  const root = mkdtempSync(join(tmpdir(), "vortex-ignore-"));
  try {
    writeFileSync(join(root, ".gitignore"), "");
    const ign = loadIgnoreRules(root);

    assert.equal(ign.ignores(".eslintrc.json"), false);
    assert.equal(ign.ignores(".prettierrc"), false);
    assert.equal(ign.ignores(".github/workflows/ci.yml"), false);
    assert.equal(ign.ignores(".env.example"), false);

    assert.equal(ign.ignores(".git/config"), true);
    assert.equal(ign.ignores(".env"), true);
    assert.equal(ign.ignores(".env.local"), true);
    assert.equal(ign.ignores(".vortex-bm25.json"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
