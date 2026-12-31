import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openDatabase } from "@vortex/db";
import { BM25Index, chunkFile, classifyFile, VectorStore, type Chunk } from "@vortex/retrieval";
import { Indexer } from "../indexer";
import { RagSearchTool } from "../tools/rag-search-tool";
import { CrossEncoderReranker } from "@vortex/retrieval";

const vector = Array.from({ length: 384 }, (_, i) => Number(i === 0));

async function fixture(t: TestContext, { tracked = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "vortex-indexer-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root });
  if (tracked) git("init", "-q");
  const db = await openDatabase(root);
  t.after(async () => {
    await db.$disconnect();
    rmSync(root, { recursive: true, force: true });
  });

  const indexer = new Indexer(root);
  const embedded: string[] = [];
  const embedderFactory = indexer as unknown as {
    getEmbedder(): { embedChunks(chunks: Chunk[]): Promise<number[][]> };
  };
  const embedder = t.mock.method(embedderFactory, "getEmbedder", () => ({
    embedChunks: async (chunks: Chunk[]) => {
      embedded.push(...chunks.map(chunk => chunk.file));
      return chunks.map(() => vector);
    },
  }));
  return {
    root,
    db,
    indexer,
    embedded,
    embedder,
    write: (name: string, content: string) => writeFileSync(join(root, name), content),
    git,
  };
}

test("tracked discovery respects Vortex exclusions and keeps empty results", async t => {
  const project = await fixture(t);
  project.write(".vortexignore", "skip.ts\n");
  project.write("skip.ts", "export function ignored() {}");
  project.write("untracked.ts", "export function untracked() {}");
  project.git("add", "--", "skip.ts");

  const stats = await project.indexer.indexRepository(project.root);
  assert.equal(stats.filesProcessed, 0);
  assert.equal(await project.db.chunk.count(), 0);
  assert.equal(project.embedder.mock.callCount(), 0);
});

test("directory discovery respects .gitignore and indexes source without Git", async t => {
  const project = await fixture(t, { tracked: false });
  project.write(".gitignore", "skip.ts\n");
  project.write("skip.ts", "export function ignored() {}");
  project.write("main.ts", "export function included() {}");

  const stats = await project.indexer.indexRepository(project.root);
  assert.equal(stats.filesProcessed, 1);
  assert.deepEqual(project.embedded, [join(project.root, "main.ts")]);
});

test("lockfile metadata remains keyword searchable as old vectors are cleared", async t => {
  const project = await fixture(t);
  project.write("main.ts", "export function main() {}");
  project.write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  project.git("add", "--", "main.ts", "pnpm-lock.yaml");
  const lockfile = join(project.root, "pnpm-lock.yaml");
  const [metadata] = chunkFile(lockfile, classifyFile(lockfile, project.root));
  assert.ok(metadata);
  await new VectorStore(384, project.db).upsert([metadata], [vector]);

  await project.indexer.indexRepository(project.root);
  assert.deepEqual(project.embedded, [join(project.root, "main.ts")]);
  const stored = await project.db.chunk.findUniqueOrThrow({ where: { id: metadata.id } });
  assert.equal(stored.embedding, null);
  const bm25 = new BM25Index();
  bm25.importIndex(JSON.parse(readFileSync(join(project.root, ".vortex-bm25.json"), "utf8")));
  assert.ok(bm25.search("pnpm-lock").some(result => result.id === metadata.id));
  const results = await project.indexer.search("main");
  assert.ok(results.some(result => result.chunk.name === "main"));
  assert.ok(results.every(result => result.chunk.file !== lockfile));
  const exactResults = await new VectorStore(384, project.db).search(vector);
  assert.ok(exactResults.every(result => result.chunk.file !== lockfile));

  const repeated = await project.indexer.indexRepository(project.root);
  assert.equal(repeated.chunksEmbedded, 0);
  assert.ok(repeated.chunksReused > 0);
});

test("a lockfile-only project indexes without constructing an embedder", async t => {
  const project = await fixture(t);
  project.write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  project.git("add", "--", "pnpm-lock.yaml");
  const stats = await project.indexer.indexRepository(project.root);
  assert.equal(stats.chunksIndexed, 1);
  assert.equal(stats.chunksEmbedded, 0);
  assert.equal(project.embedder.mock.callCount(), 0);
});

test("dependency edges resolve across batches and track target removal", async t => {
  const project = await fixture(t);
  project.write("a-caller.ts", "export function caller() { return target(); }");
  const files = ["a-caller.ts"];
  for (let i = 0; i < 20; i++) {
    const name = `filler-${i}.ts`;
    project.write(name, "export const filler = 1;");
    files.push(name);
  }
  project.write("z-target.ts", "export function target() { return 42; }");
  project.git("add", "--", ...files, "z-target.ts");

  await project.indexer.indexRepository(project.root);
  const caller = await project.db.chunk.findFirstOrThrow({ where: { name: "caller" } });
  const target = await project.db.chunk.findFirstOrThrow({ where: { name: "target" } });
  const countEdge = () => project.db.chunkDependency.count({
    where: { sourceChunkId: caller.id, targetChunkId: target.id },
  });
  assert.equal(await countEdge(), 1);

  const repeated = await project.indexer.indexRepository(project.root);
  assert.equal(repeated.chunksEmbedded, 0);
  assert.equal(await countEdge(), 1);

  project.git("rm", "-f", "--", "z-target.ts");
  await project.indexer.indexRepository(project.root);
  assert.equal(await countEdge(), 0);
});

test("RAG search recovers a keyword-only index for the selected repository", async t => {
  const project = await fixture(t);
  const different = await fixture(t);
  project.write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  different.write("other.ts", "export function unrelated() {}");
  project.git("add", "--", "pnpm-lock.yaml");
  different.git("add", "--", "other.ts");
  await project.indexer.indexRepository(project.root);
  await different.indexer.indexRepository(different.root);
  rmSync(join(project.root, ".vortex-bm25.json"));
  t.mock.method(CrossEncoderReranker.prototype, "rerank", async () => { throw new Error("offline"); });

  project.embedder.mock.mockImplementation(() => ({ embedChunks: async () => [] }));
  different.embedder.mock.mockImplementation(() => ({ embedChunks: async () => [] }));
  const tool = new RagSearchTool({
    search: (query, config) => project.indexer.hybridSearch(query, config?.topK),
  });
  const result = await tool.executeStructured({ query: "pnpm-lock" });
  assert.equal(result.status, "ok");
  assert.match(result.output, /pnpm-lock.yaml/);
  const planned = await project.indexer.plannedHybridSearch("pnpm-lock");
  assert.deepEqual(planned.map(found => found.chunk.file), [join(project.root, "pnpm-lock.yaml")]);
  assert.deepEqual(await different.indexer.hybridSearch("pnpm-lock"), []);
});
