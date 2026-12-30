import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@vortex/db";
import { VectorStore } from "./store";
import type { Chunk } from "./chunker";

function makeChunk(id: string, file: string): Chunk {
  return {
    id,
    file,
    language: "ts",
    name: id,
    symbolPath: id,
    kind: "function",
    isExported: true,
    isAsync: false,
    dependencies: [],
    startLine: 1,
    endLine: 3,
    hash: `hash-${id}`,
    content: `export function ${id}() {}`,
  };
}

test("searchHnsw aligns distances with labels when gaps exist in labelToId", async () => {
  const root = mkdtempSync(join(tmpdir(), "vortex-store-test-"));
  const db = await openDatabase(root);
  try {
    const store = new VectorStore(3, db);
    const chunkB = makeChunk("chunkB", "src/b.ts");
    const chunkC = makeChunk("chunkC", "src/c.ts");

    await store.upsert([chunkB, chunkC], [[1, 0, 0], [0, 1, 0]]);

    const labelToId = new Map<number, string>([
      [1, chunkB.id],
      [2, chunkC.id],
    ]);
    const idToLabel = new Map<string, number>([
      [chunkB.id, 1],
      [chunkC.id, 2],
    ]);

    let observedFetchLimit = 0;
    (store as any).labelToId = labelToId;
    (store as any).idToLabel = idToLabel;
    (store as any).hnswIndex = {
      searchKnn: (_query: number[], k: number) => {
        observedFetchLimit = k;
        return {
          neighbors: [0, 1, 2],
          distances: [0.05, 0.2, 0.6],
        };
      },
    };

    const results = await store.search([1, 0, 0], 5);
    assert.equal(observedFetchLimit, 2);
    assert.equal(results.length, 2);
    assert.equal(results[0]?.chunk.id, chunkB.id);
    assert.ok(Math.abs((results[0]?.score ?? 0) - 0.8) < 1e-6);
    assert.equal(results[0]?.rank, 1);
    assert.equal(results[1]?.chunk.id, chunkC.id);
    assert.ok(Math.abs((results[1]?.score ?? 0) - 0.4) < 1e-6);
    assert.equal(results[1]?.rank, 2);

    const filtered = await store.search([1, 0, 0], 1, { file: "src/c.ts" });
    assert.equal(observedFetchLimit, 2);
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0]?.chunk.id, chunkC.id);
    assert.ok(Math.abs((filtered[0]?.score ?? 0) - 0.4) < 1e-6);
    assert.equal(filtered[0]?.rank, 1);
  } finally {
    await db.$disconnect();
    rmSync(root, { recursive: true, force: true });
  }
});
