import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@vortex/db";
import { VectorStore } from "./store";
import { dbChunkToChunk } from "./chunk-mapper";
import type { Chunk } from "./chunker";

test("stored chunks restore parent IDs and dependencies after create and update", async () => {
  const root = mkdtempSync(join(tmpdir(), "vortex-mapper-"));
  const db = await openDatabase(root);
  try {
    const store = new VectorStore(3, db);
    const chunk: Chunk = {
      id: "child", file: "a.ts", language: "typescript", name: "child",
      symbolPath: "Parent.child", kind: "function", parentId: "parent",
      isExported: true, isAsync: false, dependencies: ["helper"],
      startLine: 1, endLine: 2, hash: "hash", content: "function child() {}",
    };
    await store.upsert([chunk], [[1, 0, 0]]);
    const created = (await store.loadAllChunks())[0];
    assert.equal(created?.parentId, chunk.parentId);
    assert.deepEqual(created?.dependencies, chunk.dependencies);
    await store.upsert([{ ...chunk, parentId: "new-parent", dependencies: ["updated"] }], [[0, 1, 0]]);
    const restored = dbChunkToChunk(await db.chunk.findUniqueOrThrow({ where: { id: chunk.id } }));
    assert.equal(restored.parentId, "new-parent");
    assert.deepEqual(restored.dependencies, ["updated"]);
  } finally {
    await db.$disconnect();
    rmSync(root, { recursive: true, force: true });
  }
});
