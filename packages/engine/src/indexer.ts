import { isGitRepo, getGitRoot, listTrackedFiles } from "@vortex/git";
import {
  chunkFile,
  LocalEmbedder,
  VectorStore,
  BM25Index,
  scanFiles,
  HybridRetriever,
  classifyFile,
  loadIgnoreRules,
  Chunk,
  RetrievalResult,
  ScannedFile,
  hasCurrentEmbedding,
  dbChunkToChunk,
  GraphRetriever,
  CrossEncoderReranker,
  QueryPlanner,
  plannedHybridSearch,
} from "@vortex/retrieval";
import { IntelligenceAgent } from "./context/intelligence";
import { createQueryChunk, SUPPORTED_EXTENSIONS } from "@vortex/shared";
import * as path from "path";
import * as fs from "fs";
import { openDatabase, findProjectRoot, getIndexGeneration, setIndexGeneration, type PrismaClient } from "@vortex/db";

import { applyWorkspaceFile, readIndexMarker, writeIndexMarker } from "./tools/file-index-sync";
import { WorkspaceAccess } from "./tools/workspace-access";

// ─────────────────────────────────────────────
// Batching constants
// ─────────────────────────────────────────────

const FILE_BATCH_SIZE = 20;
const EMBED_BATCH_SIZE = 50;

export interface IndexerOptions {
  onProgress?: (progress: { processed: number; total: number; elapsed: number; estimatedRemaining: number }) => void;
}

export class Indexer {
  private embedder?: LocalEmbedder;
  private store: VectorStore;
  private bm25Index: BM25Index;
  private readonly reranker = new CrossEncoderReranker();

  private root: string;
  private db!: PrismaClient;
  private workspaceSync?: Promise<string>;

  constructor(rootDir = process.cwd()) {
    this.root = this.resolveRoot(rootDir);
    this.store = new VectorStore();
    this.bm25Index = new BM25Index();
  }

  get workspaceRoot(): string {
    return this.root;
  }

  private getEmbedder(): LocalEmbedder {
    return this.embedder ??= new LocalEmbedder();
  }

  /**
   * Indexes all tracked files in the git repository.
   * Builds both the vector store (for semantic search) and the BM25 index (for keyword search).
   *
   * Uses bounded batching for chunk processing, embedding generation, and DB writes.
   */
  async indexRepository(cwd: string, options?: IndexerOptions): Promise<{ filesProcessed: number; chunksIndexed: number; chunksEmbedded: number; chunksReused: number; bm25Documents: number }> {
    const root = this.resolveRoot(cwd);
    const startTime = Date.now();
    let filesProcessedCount = 0;
    await this.workspaceSync;
    await this.initialize(root);
    fs.rmSync(path.join(root, ".vortex-index-generation.json"), { force: true });
    this.bm25Index = new BM25Index();

    // Initialize HNSW index
    await this.store.rebuildHnswFromDB();

    // ── Discover files ──
    const scannedFiles: ScannedFile[] = [];

    let trackedFiles: string[] | undefined;
    if (isGitRepo(cwd)) {
      try {
        trackedFiles = listTrackedFiles(root);
      } catch (e) {
        console.warn("Failed to list git-tracked files:", e);
      }
    }

    if (trackedFiles) {
      const ignoreRules = loadIgnoreRules(root, { includeGitignore: false });
      for (const file of trackedFiles) {
        if (ignoreRules.ignores(path.relative(root, file))) continue;
        const classification = classifyFile(file, root);
        if (classification.shouldIndex) scannedFiles.push({ path: file, classification });
      }
    } else {
      for await (const scanned of scanFiles(root)) {
        scannedFiles.push(scanned);
      }
    }

    // Track which files we're processing for stale cleanup
    const processedFiles = new Set<string>();
    let totalChunks = 0;
    let chunksEmbedded = 0;
    let chunksReused = 0;

    // ── Process files in batches ──
    for (let i = 0; i < scannedFiles.length; i += FILE_BATCH_SIZE) {
      const batch = scannedFiles.slice(i, i + FILE_BATCH_SIZE);
      const allBatchChunks: Chunk[] = [];
      const metadataChunks: Chunk[] = [];
      const batchFilePaths: string[] = [];

      // Parse all files in batch (CPU-bound, sequential is fine)
      for (const scanned of batch) {
        try {
          processedFiles.add(scanned.path);
          batchFilePaths.push(scanned.path);

          const chunks = chunkFile(scanned.path, scanned.classification);
          if (chunks.length === 0) {
            continue;
          }

          allBatchChunks.push(...chunks);
          if (!scanned.classification.shouldEmbed) metadataChunks.push(...chunks);
        } catch (err) {
          console.warn(`Failed to parse ${scanned.path}:`, err);
        }
      }

      // ── Handle stale chunks for files in this batch ──
      for (const filePath of batchFilePaths) {
        try {
          const existingIds = await this.store.getIdsByFile(filePath);
          const newIdsForFile = new Set(
            allBatchChunks.filter(c => c.file === filePath).map(c => c.id)
          );
          const orphanedIds = existingIds.filter(id => !newIdsForFile.has(id));

          if (orphanedIds.length > 0) {
            await this.store.deleteByIds(orphanedIds);
            this.bm25Index.removeDocuments(orphanedIds);
          }

          // If file produced no chunks, clean up all existing
          if (newIdsForFile.size === 0 && existingIds.length > 0) {
            await this.store.deleteByFile(filePath);
            this.bm25Index.removeDocuments(existingIds);
          }
        } catch (err) {
          console.warn(`Failed to clean stale chunks for ${filePath}:`, err);
        }
      }

      if (allBatchChunks.length === 0) {
        filesProcessedCount += batch.length;
        if (options?.onProgress) {
          const elapsed = Date.now() - startTime;
          const timePerFile = elapsed / filesProcessedCount;
          const estimatedRemaining = timePerFile * (scannedFiles.length - filesProcessedCount);
          options.onProgress({ processed: filesProcessedCount, total: scannedFiles.length, elapsed, estimatedRemaining });
        }
        continue;
      }

      // Chunk IDs include their content hash. Reuse embeddings already stored for
      // unchanged chunks instead of running local inference on every index.
      const existingChunks = await this.db.chunk.findMany({
        where: { id: { in: allBatchChunks.map(c => c.id) } },
        select: { id: true, hash: true, embedding: true },
      });
      const existingById = new Map(existingChunks.map(chunk => [chunk.id, chunk]));
      const metadataIds = new Set(metadataChunks.map(chunk => chunk.id));
      const embeddableChunks = allBatchChunks.filter(chunk => !metadataIds.has(chunk.id));
      const chunksToEmbed = embeddableChunks.filter(chunk => {
        const existing = existingById.get(chunk.id);
        return !existing || existing.hash !== chunk.hash || !hasCurrentEmbedding(existing.embedding);
      });
      chunksReused += embeddableChunks.length - chunksToEmbed.length;

      const metadataToWrite = metadataChunks.filter(chunk => {
        const existing = existingById.get(chunk.id);
        return !existing || existing.hash !== chunk.hash || existing.embedding !== null;
      });
      if (metadataToWrite.length > 0) {
        await this.store.upsert(metadataToWrite, metadataToWrite.map(() => null), {
          refreshDependencies: false,
        });
      }

      // ── Embed changed chunks in sub-batches ──
      for (let j = 0; j < chunksToEmbed.length; j += EMBED_BATCH_SIZE) {
        const embedBatch = chunksToEmbed.slice(j, j + EMBED_BATCH_SIZE);

        const embeddings = await this.getEmbedder().embedChunks(embedBatch);
        await this.store.upsert(embedBatch, embeddings, { refreshDependencies: false });
        chunksEmbedded += embedBatch.length;
      }

      // BM25 update for entire batch
      this.bm25Index.addDocuments(allBatchChunks);
      totalChunks += allBatchChunks.length;

      filesProcessedCount += batch.length;
      if (options?.onProgress) {
        const elapsed = Date.now() - startTime;
        const timePerFile = elapsed / filesProcessedCount;
        const estimatedRemaining = timePerFile * (scannedFiles.length - filesProcessedCount);
        options.onProgress({ processed: filesProcessedCount, total: scannedFiles.length, elapsed, estimatedRemaining });
      }
    }

    // ── Clean up chunks from files that are no longer tracked ──
    try {
      const allDbFiles = await this.db.chunk.findMany({
        select: { file: true },
        distinct: ["file"],
      });
      for (const { file: dbFile } of allDbFiles) {
        if (!processedFiles.has(dbFile)) {
          const staleIds = await this.store.getIdsByFile(dbFile);
          if (staleIds.length > 0) {
            await this.store.deleteByFile(dbFile);
            this.bm25Index.removeDocuments(staleIds);
          }
        }
      }
    } catch (err) {
      console.warn("Failed to clean up stale file chunks:", err);
    }

    await this.store.rebuildDependencyEdges();

    await this.persistSearchIndexes((await getIndexGeneration(this.db)) + 1, true);

    return {
      filesProcessed: scannedFiles.length,
      chunksIndexed: totalChunks,
      chunksEmbedded,
      chunksReused,
      bm25Documents: this.bm25Index.documentCount,
    };
  }

  /**
   * Semantically searches the indexed codebase (vector-only, backward compatible).
   */
  async search(query: string, limit: number = 5): Promise<RetrievalResult[]> {
    if (process.env.DEBUG) console.log(`Generating embedding for query: "${query}"...`);
    await this.initialize();
    const queryEmbedding = await this.getEmbedder().embedChunks([
      createQueryChunk(query),
    ]);

    if (queryEmbedding.length === 0) {
      return [];
    }

    if (process.env.DEBUG) console.log(`Searching vector store...`);
    const embedding = queryEmbedding[0];
    if (!embedding) {
      return [];
    }
    return this.store.search(embedding, limit);
  }

  /**
   * Performs hybrid search using the multi-stage retrieval pipeline.
   * Combines vector search + BM25 keyword search + graph expansion + cross-encoder reranking.
   *
   * If BM25 index is empty, attempts to recover from persisted file or rebuild from DB.
   */
  async hybridSearch(query: string, limit: number = 10, signal?: AbortSignal): Promise<RetrievalResult[]> {
    signal?.throwIfAborted();
    if (!query.trim()) return [];
    const retriever = await this.prepareHybridRetriever();
    signal?.throwIfAborted();
    return retriever.search(query, { topK: limit });
  }

  async plannedHybridSearch(query: string, limit: number = 20, expand = false): Promise<RetrievalResult[]> {
    if (!query.trim()) return [];
    const retriever = await this.prepareHybridRetriever();
    const planner = new QueryPlanner(expand ? query => new IntelligenceAgent(undefined, this.root).expandQuery(query) : undefined);
    return plannedHybridSearch(query, retriever, planner, { topK: limit, profile: { finalChunks: limit } });
  }

  syncWorkspaceFiles(files: readonly string[], previousGeneration?: number): Promise<string> {
    const pending = Promise.resolve(this.workspaceSync).then(async () => {
      await this.initialize();
      await this.updateWorkspaceFiles(files, previousGeneration);
      return " (Successfully synced to Project Memory/RAG)";
    }).catch(error => ` (Warning: Failed to sync to RAG: ${(error as Error).message})`);
    this.workspaceSync = pending;
    void pending.then(() => {
      if (this.workspaceSync === pending) this.workspaceSync = undefined;
    });
    return pending;
  }

  private async updateWorkspaceFiles(files: readonly string[], previousGeneration?: number): Promise<void> {
    const generation = await getIndexGeneration(this.db);
    const marker = readIndexMarker(this.root);
    const pendingFiles = marker?.pendingFiles ?? [];
    const scope = new WorkspaceAccess(this.root);
    const changedFiles = new Set([...pendingFiles, ...files].map(file => scope.resolveWrite(file)));
    if (changedFiles.size === 0) return;

    const canUpdate = generation === previousGeneration && marker?.generation === generation && pendingFiles.length > 0;
    const persistedBM25 = canUpdate ? await this.readBM25Snapshot() : undefined;
    if (persistedBM25) {
      this.bm25Index = persistedBM25;
      await this.store.initHnswIndex(this.root);
    }
    for (const file of changedFiles) {
      await applyWorkspaceFile(file, this.store, {
        embedChunks: chunks => this.getEmbedder().embedChunks(chunks),
      }, persistedBM25, this.root, false);
    }
    await this.store.rebuildDependencyEdges();

    if (generation !== await getIndexGeneration(this.db) ||
        JSON.stringify(marker) !== JSON.stringify(readIndexMarker(this.root))) {
      throw new Error("The project index changed during file synchronization.");
    }
    if (!persistedBM25) await this.rebuildSearchIndexes();
    await this.persistSearchIndexes(generation + 1, true, { marker });
  }

  private async prepareHybridRetriever(): Promise<HybridRetriever> {
    await this.workspaceSync;
    await this.initialize();
    const rebuilt = await this.ensureIndexConsistency();
    if (!rebuilt) {
      try {
        await this.store.initHnswIndex(this.root);
      } catch (error) {
        this.store = new VectorStore(undefined, this.db);
        if (process.env.DEBUG) console.warn("[Indexer] Using exact vector search:", error);
      }
    }

    const db = this.db;
    return new HybridRetriever(this.store, this.bm25Index, {
      embedChunks: chunks => this.getEmbedder().embedChunks(chunks),
    }, {
      loadChunks: async ids => (await db.chunk.findMany({ where: { id: { in: [...ids] } } })).map(dbChunkToChunk),
      graphRetriever: new GraphRetriever(db),
      reranker: this.reranker,
    });
  }

  private async ensureIndexConsistency(): Promise<boolean> {
    const marker = readIndexMarker(this.root);
    const pendingFiles = marker?.pendingFiles;
    if (pendingFiles?.length) {
      await this.updateWorkspaceFiles(pendingFiles);
      return true;
    }
    const generation = await getIndexGeneration(this.db);
    const persistedBM25 = await this.readPersistedBM25(generation);
    if (persistedBM25) {
      this.bm25Index = persistedBM25;
      return false;
    }

    await this.rebuildSearchIndexes();
    await this.persistSearchIndexes(generation, false, { marker });
    return true;
  }

  private async rebuildSearchIndexes(): Promise<void> {
    this.bm25Index.rebuild(await this.store.loadAllChunks());
    try {
      await this.store.rebuildHnswFromDB();
    } catch (error) {
      this.store = new VectorStore(undefined, this.db);
      if (process.env.DEBUG) console.warn("[Indexer] Using exact vector search:", error);
    }
  }

  private async persistSearchIndexes(
    generation: number,
    advance: boolean,
    expected?: { marker: ReturnType<typeof readIndexMarker> },
  ): Promise<void> {
    const assertMarker = () => {
      if (expected && JSON.stringify(expected.marker) !== JSON.stringify(readIndexMarker(this.root))) {
        throw new Error("The project index changed before publication.");
      }
    };
    assertMarker();
    const bm25Path = path.join(this.root, ".vortex-bm25.json");
    const bm25TempPath = `${bm25Path}.tmp`;
    fs.writeFileSync(bm25TempPath, JSON.stringify(this.bm25Index.exportIndex()));
    fs.renameSync(bm25TempPath, bm25Path);
    this.store.saveHnswIndex(this.root);
    if (advance) await setIndexGeneration(generation, this.db);
    assertMarker();
    writeIndexMarker(this.root, { generation });
  }

  private resolveRoot(cwd: string): string {
    return fs.realpathSync(isGitRepo(cwd) ? getGitRoot(cwd) : findProjectRoot(path.resolve(cwd)));
  }

  private async initialize(root = this.root): Promise<void> {
    if (this.db && this.root === root) return;
    this.root = root;
    this.db = await openDatabase(root);
    this.store = new VectorStore(undefined, this.db);
    this.bm25Index = new BM25Index();
  }

  async needsRecovery(cwd = this.root): Promise<boolean> {
    await this.workspaceSync;
    await this.initialize(this.resolveRoot(cwd));
    const pending = readIndexMarker(this.root)?.pendingFiles;
    if (pending?.length) await this.updateWorkspaceFiles(pending);
    if (await this.store.getChunkCount() === 0) return true;
    return !(await this.readPersistedBM25(await getIndexGeneration(this.db)));
  }

  private async readPersistedBM25(generation: number): Promise<BM25Index | undefined> {
    const marker = readIndexMarker(this.root);
    if (marker?.generation !== generation || marker.pendingFiles?.length) return;
    return this.readBM25Snapshot();
  }

  private async readBM25Snapshot(): Promise<BM25Index | undefined> {
    try {
      const index = new BM25Index();
      index.importIndex(JSON.parse(fs.readFileSync(path.join(this.root, ".vortex-bm25.json"), "utf8")));
      if (index.documentCount === await this.store.getChunkCount()) return index;
    } catch {
      return;
    }
  }
}
