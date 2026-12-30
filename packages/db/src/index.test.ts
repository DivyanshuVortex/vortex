import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrismaClient, openDatabase, getIndexGeneration } from "./index";

async function repository(run: (root: string) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "vortex-db-"));
  try {
    await run(root);
  } finally {
    await (await openDatabase(root)).$disconnect();
    rmSync(root, { recursive: true, force: true });
  }
}

const chunk = (id: string) => ({
  id, file: "a.ts", language: "typescript", name: id, symbolPath: id,
  kind: "function", isExported: true, isAsync: false, dependencies: "[]",
  startLine: 1, endLine: 2, hash: id, content: "function a() {}",
});

test("fresh databases are isolated and enable SQLite pragmas", async () => {
  await repository(async root => {
    const db = await openDatabase(root);
    await db.chunk.create({ data: { ...chunk("fresh"), parentId: "parent", fileCategory: "source" } });
    assert.equal((await db.chunk.findUniqueOrThrow({ where: { id: "fresh" } })).parentId, "parent");
    assert.equal(await getIndexGeneration(db), 0);
    assert.deepEqual(await db.$queryRawUnsafe("PRAGMA journal_mode"), [{ journal_mode: "wal" }]);
    assert.deepEqual(await db.$queryRawUnsafe("PRAGMA foreign_keys"), [{ foreign_keys: 1n }]);
    assert.deepEqual(await db.$queryRawUnsafe("PRAGMA busy_timeout"), [{ timeout: 5000n }]);
    const nested = join(root, "nested");
    mkdirSync(nested);
    assert.equal(await openDatabase(nested), db);
    await repository(async other => assert.equal(await (await openDatabase(other)).chunk.count(), 0));
  });
});

test("legacy columns and generation metadata upgrade without losing chunks", async () => {
  await repository(async root => {
    const legacy = new PrismaClient({ datasources: { db: { url: `file:${join(root, ".vortex.db")}` } } });
    await legacy.$executeRawUnsafe(`CREATE TABLE "Chunk" (
      "id" TEXT PRIMARY KEY, "file" TEXT, "language" TEXT, "name" TEXT,
      "symbolPath" TEXT, "kind" TEXT, "parent" TEXT, "isExported" BOOLEAN,
      "isAsync" BOOLEAN, "signature" TEXT, "dependencies" TEXT,
      "startLine" INTEGER, "endLine" INTEGER, "hash" TEXT, "content" TEXT,
      "embedding" TEXT, "createdAt" DATETIME DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME DEFAULT CURRENT_TIMESTAMP)`);
    await legacy.$executeRawUnsafe('CREATE TABLE "IndexMetadata" ("id" INTEGER PRIMARY KEY, "generation" INTEGER NOT NULL)');
    await legacy.$executeRawUnsafe('INSERT INTO "IndexMetadata" VALUES (1, 7)');
    await legacy.$executeRawUnsafe(`INSERT INTO "Chunk" ("id", "file", "language", "name", "symbolPath", "kind", "isExported", "isAsync", "dependencies", "startLine", "endLine", "hash", "content") VALUES ('legacy', 'a.ts', 'typescript', 'legacy', 'legacy', 'function', 1, 0, '[]', 1, 2, 'hash', 'content')`);
    await legacy.$disconnect();
    const db = await openDatabase(root);
    assert.equal((await db.chunk.findUniqueOrThrow({ where: { id: "legacy" } })).content, "content");
    await openDatabase(root);
    const columns = await db.$queryRawUnsafe<Array<{ name: string }>>('PRAGMA table_info("Chunk")');
    assert.ok(columns.some(column => column.name === "parentId"));
    assert.ok(columns.some(column => column.name === "fileCategory"));
    assert.equal(await db.chunk.count(), 1);
    assert.equal(await getIndexGeneration(db), 7);
  });
});

test("dependency edges cascade when either endpoint is deleted", async () => {
  await repository(async root => {
    const db = await openDatabase(root);
    for (const id of ["a", "b", "c"]) await db.chunk.create({ data: chunk(id) });
    await db.chunkDependency.create({ data: { sourceChunkId: "a", targetChunkId: "b", dependencyName: "b" } });
    await db.chunkDependency.create({ data: { sourceChunkId: "b", targetChunkId: "c", dependencyName: "c" } });
    await db.chunk.delete({ where: { id: "b" } });
    assert.equal(await db.chunkDependency.count(), 0);
    assert.equal(await db.chunk.count(), 2);
  });
});
