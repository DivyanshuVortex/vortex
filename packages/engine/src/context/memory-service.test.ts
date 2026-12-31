import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openDatabase } from "@vortex/db";
import { LocalEmbedder } from "@vortex/retrieval";
import { MemoryService } from "./memory-service";

test("memory writes and fallback recall are scoped to the chosen project", async t => {
  const left = mkdtempSync(join(tmpdir(), "vortex-memory-left-"));
  const right = mkdtempSync(join(tmpdir(), "vortex-memory-right-"));
  const leftDb = await openDatabase(left);
  const rightDb = await openDatabase(right);
  t.after(async () => {
    await Promise.all([leftDb.$disconnect(), rightDb.$disconnect()]);
    rmSync(left, { recursive: true, force: true });
    rmSync(right, { recursive: true, force: true });
  });

  t.mock.method(LocalEmbedder.prototype, "embedChunks", async () => []);
  const leftMemory = new MemoryService(left);
  const rightMemory = new MemoryService(right);
  await leftMemory.storeMemory("known_bug", "Left project evidence", "left", []);
  await rightMemory.storeMemory("known_bug", "Right project evidence", "right", []);

  assert.deepEqual(await leftMemory.recallRelevantMemories("project", 3), ["[known_bug] (left): Left project evidence"]);
  assert.deepEqual(await rightMemory.recallRelevantMemories("project", 3), ["[known_bug] (right): Right project evidence"]);
});
