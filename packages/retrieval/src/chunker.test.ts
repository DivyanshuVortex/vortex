import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chunkFile } from "./chunker";
import { classifyFile } from "./classifier";

test("chunkFile returns a single metadata chunk for metadata-only files", () => {
  const root = mkdtempSync(join(tmpdir(), "vortex-chunker-"));
  try {
    const lockfile = join(root, "pnpm-lock.yaml");
    const largeContent = "lockfileVersion: '9.0'\n" + "packages:\n".repeat(500);
    writeFileSync(lockfile, largeContent, "utf8");

    const classification = classifyFile(lockfile, root);
    assert.equal(classification.indexStrategy, "metadata-only");

    const chunks = chunkFile(lockfile, classification);
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0]?.name, "pnpm-lock.yaml");
    assert.equal(chunks[0]?.kind, "module");
    assert.match(chunks[0]?.content ?? "", /Metadata-only file: pnpm-lock\.yaml/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
