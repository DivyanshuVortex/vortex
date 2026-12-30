import { PrismaClient } from "@prisma/client";
import * as path from "path";
import { realpathSync } from "fs";
export { findProjectRoot } from "./findRoot";
import { findProjectRoot } from "./findRoot";

const clients = new Map<string, PrismaClient>();
const initializing = new Map<PrismaClient, Promise<void>>();

function databaseClient(rootDir = process.cwd()): PrismaClient {
  const root = realpathSync(findProjectRoot(realpathSync(path.resolve(rootDir))));
  let client = clients.get(root);
  if (!client) {
    client = new PrismaClient({ datasources: { db: { url: `file:${path.join(root, ".vortex.db")}?connection_limit=1` } } });
    clients.set(root, client);
  }
  return client;
}

export const prisma = databaseClient();

export async function openDatabase(rootDir?: string): Promise<PrismaClient> {
  const client = databaseClient(rootDir);
  let pending = initializing.get(client);
  if (!pending) {
    pending = initializeDatabase(client).finally(() => initializing.delete(client));
    initializing.set(client, pending);
  }
  await pending;
  return client;
}

export async function initDatabase(rootDir?: string): Promise<void> {
  await openDatabase(rootDir);
}

async function initializeDatabase(prisma: PrismaClient): Promise<void> {
  await prisma.$queryRawUnsafe("PRAGMA journal_mode = WAL");
  await prisma.$queryRawUnsafe("PRAGMA busy_timeout = 5000");
  await prisma.$executeRawUnsafe("PRAGMA foreign_keys = ON");
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "Chunk" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "file" TEXT NOT NULL,
      "language" TEXT NOT NULL,
      "name" TEXT NOT NULL,
      "symbolPath" TEXT NOT NULL,
      "kind" TEXT NOT NULL,
      "parent" TEXT,
      "isExported" BOOLEAN NOT NULL,
      "isAsync" BOOLEAN NOT NULL,
      "signature" TEXT,
      "dependencies" TEXT NOT NULL,
      "startLine" INTEGER NOT NULL,
      "endLine" INTEGER NOT NULL,
      "hash" TEXT NOT NULL,
      "content" TEXT NOT NULL,
      "embedding" TEXT,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Indexes for common query patterns (stale cleanup, graph lookups, per-file ops)
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "idx_chunk_file" ON "Chunk"("file");`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "idx_chunk_name" ON "Chunk"("name");`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "idx_chunk_symbolPath" ON "Chunk"("symbolPath");`);

  const metadataColumns = await prisma.$queryRawUnsafe<Array<{ name: string }>>('PRAGMA table_info("IndexMetadata")');
  if (metadataColumns.some(column => column.name === "generation")) {
    await prisma.$transaction(async tx => {
      await tx.$executeRawUnsafe('ALTER TABLE "IndexMetadata" RENAME TO "LegacyIndexMetadata"');
      await tx.$executeRawUnsafe('CREATE TABLE "IndexMetadata" ("key" TEXT NOT NULL PRIMARY KEY, "value" TEXT NOT NULL, "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)');
      await tx.$executeRawUnsafe(`INSERT INTO "IndexMetadata" ("key", "value") SELECT 'generation', CAST("generation" AS TEXT) FROM "LegacyIndexMetadata" WHERE "id" = 1`);
      await tx.$executeRawUnsafe('DROP TABLE "LegacyIndexMetadata"');
    });
  }
  await prisma.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS "IndexMetadata" ("key" TEXT NOT NULL PRIMARY KEY, "value" TEXT NOT NULL, "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP)');

  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "ChunkDependency" (
      "sourceChunkId" TEXT NOT NULL,
      "targetChunkId" TEXT NOT NULL,
      "dependencyName" TEXT NOT NULL,
      PRIMARY KEY ("sourceChunkId", "targetChunkId"),
      FOREIGN KEY ("sourceChunkId") REFERENCES "Chunk"("id") ON DELETE CASCADE,
      FOREIGN KEY ("targetChunkId") REFERENCES "Chunk"("id") ON DELETE CASCADE
    );
  `);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "idx_dependency_target" ON "ChunkDependency"("targetChunkId");`);
  await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "idx_dependency_source" ON "ChunkDependency"("sourceChunkId");`);

  const columns = await prisma.$queryRawUnsafe<Array<{ name: string }>>('PRAGMA table_info("Chunk")');
  for (const name of ["parentId", "fileCategory"]) {
    if (!columns.some(column => column.name === name)) {
      await prisma.$executeRawUnsafe(`ALTER TABLE "Chunk" ADD COLUMN "${name}" TEXT`);
    }
  }
  await prisma.$executeRawUnsafe('CREATE INDEX IF NOT EXISTS "idx_chunk_parentId" ON "Chunk"("parentId")');

  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "Memory" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "type" TEXT NOT NULL,
      "content" TEXT NOT NULL,
      "source" TEXT NOT NULL,
      "tags" TEXT NOT NULL,
      "embedding" TEXT,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "ReviewHistory" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "prNumber" INTEGER NOT NULL,
      "owner" TEXT NOT NULL,
      "repo" TEXT NOT NULL,
      "verdict" TEXT NOT NULL,
      "summary" TEXT NOT NULL,
      "findings" TEXT NOT NULL,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "LLMCache" (
      "key" TEXT NOT NULL PRIMARY KEY,
      "model" TEXT NOT NULL,
      "response" TEXT NOT NULL,
      "promptHash" TEXT NOT NULL,
      "contextHash" TEXT NOT NULL,
      "commitHash" TEXT,
      "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "lastAccessedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "hitCount" INTEGER NOT NULL DEFAULT 0
    );
  `);
}

export async function getIndexGeneration(client: PrismaClient = prisma): Promise<number> {
  const row = await client.indexMetadata.findUnique({ where: { key: "generation" } });
  return Number(row?.value ?? 0);
}

export async function setIndexGeneration(generation: number, client: PrismaClient = prisma): Promise<void> {
  await client.indexMetadata.upsert({
    where: { key: "generation" },
    create: { key: "generation", value: String(generation) },
    update: { value: String(generation) },
  });
}

export * from "@prisma/client";
