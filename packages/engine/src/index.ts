import { isGitRepo, getGitRoot, listTrackedFiles } from "@vortex/git";
import {
  chunkFile,
  LocalEmbedder,
  VectorStore,
  BM25Index,
  scanFiles,
  HybridRetriever,
  classifyFile,
  Chunk,
  RetrievalResult,
  ScannedFile,
  hasCurrentEmbedding,
  dbChunkToChunk,
  GraphRetriever,
  CrossEncoderReranker,
  DEFAULT_RETRIEVAL_PROFILE,
} from "@vortex/retrieval";
import { IntelligenceAgent } from "./intelligence";
import { createQueryChunk, SUPPORTED_EXTENSIONS } from "@vortex/shared";
import * as path from "path";
import * as fs from "fs";
import { openDatabase, findProjectRoot, getIndexGeneration, setIndexGeneration, type PrismaClient } from "@vortex/db";

// ─────────────────────────────────────────────
// Batching constants
// ─────────────────────────────────────────────

const FILE_BATCH_SIZE = 20;
const EMBED_BATCH_SIZE = 50;
const DB_BATCH_SIZE = 100;

export interface IndexerOptions {
  onProgress?: (progress: { processed: number; total: number; elapsed: number; estimatedRemaining: number }) => void;
}

export class Indexer {
  private embedder?: LocalEmbedder;
  private store: VectorStore;
  private bm25Index: BM25Index;

  private root: string;
  private db!: PrismaClient;

  constructor(rootDir = process.cwd()) {
    this.root = this.resolveRoot(rootDir);
    this.store = new VectorStore();
    this.bm25Index = new BM25Index();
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
    await this.initialize(root);
    fs.rmSync(path.join(root, ".vortex-index-generation.json"), { force: true });
    this.bm25Index = new BM25Index();

    // Initialize HNSW index
    await this.store.rebuildHnswFromDB();

    // ── Discover files ──
    const scannedFiles: ScannedFile[] = [];

    if (isGitRepo(cwd)) {
      try {
        const tracked = listTrackedFiles(root);
        for (const file of tracked) {
          const classification = classifyFile(file, root);
          if (classification.shouldIndex) {
            scannedFiles.push({ path: file, classification });
          }
        }
      } catch (e) {
        console.warn("Failed to list git-tracked files:", e);
      }
    }

    if (scannedFiles.length === 0) {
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
      const existingEmbeddings = new Map(
        existingChunks.filter(c => hasCurrentEmbedding(c.embedding)).map(c => [c.id, c.hash])
      );
      const chunksToEmbed = allBatchChunks.filter(
        c => existingEmbeddings.get(c.id) !== c.hash
      );
      chunksReused += allBatchChunks.length - chunksToEmbed.length;

      // ── Embed changed chunks in sub-batches ──
      for (let j = 0; j < chunksToEmbed.length; j += EMBED_BATCH_SIZE) {
        const embedBatch = chunksToEmbed.slice(j, j + EMBED_BATCH_SIZE);

        const embeddings = await this.getEmbedder().embedChunks(embedBatch);
        // DB upsert in sub-batches
        await this.store.upsertBatch(embedBatch, embeddings, DB_BATCH_SIZE);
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

    // ── Persist indices ──
    // Save BM25
    const bm25Path = path.join(root, ".vortex-bm25.json");
    const indexData = this.bm25Index.exportIndex();
    const bm25TempPath = `${bm25Path}.tmp`;
    fs.writeFileSync(bm25TempPath, JSON.stringify(indexData));
    fs.renameSync(bm25TempPath, bm25Path);

    // Save HNSW
    this.store.saveHnswIndex(root);

    const nextGeneration = (await getIndexGeneration(this.db)) + 1;
    const generationPath = path.join(root, ".vortex-index-generation.json");
    const generationTempPath = `${generationPath}.tmp`;
    fs.writeFileSync(generationTempPath, JSON.stringify({ generation: nextGeneration }));
    fs.renameSync(generationTempPath, generationPath);
    await setIndexGeneration(nextGeneration, this.db);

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
  async hybridSearch(query: string, limit: number = 10): Promise<RetrievalResult[]> {
    await this.initialize();

    await this.ensureIndexConsistency();

    // ── BM25 Recovery ──
    if (this.bm25Index.documentCount === 0) {
      const recovered = await this.recoverBM25Index();
      if (!recovered) {
        console.warn("[Indexer] BM25 index could not be recovered. Hybrid search will use vector-only.");
      }
    }

    // ── Initialize HNSW if needed ──
    try {
      await this.store.initHnswIndex(this.root);
    } catch {
      // HNSW not available, will use brute-force
    }

    const retriever = new HybridRetriever(
      this.store,
      this.bm25Index,
      this.getEmbedder(),
      this.retrievalDependencies()
    );

    if (process.env.DEBUG) console.log(`Running hybrid search for: "${query}"...`);
    return retriever.search(query, { topK: limit });
  }

  async plannedHybridSearch(query: string, limit: number = 20, expand = false): Promise<RetrievalResult[]> {
    await this.initialize();
    await this.ensureIndexConsistency();

    if (this.bm25Index.documentCount === 0) {
      await this.recoverBM25Index();
    }

    await this.store.initHnswIndex(this.root);
    const retriever = new HybridRetriever(this.store, this.bm25Index, this.getEmbedder(), this.retrievalDependencies());
    const queries = [query];
    if (expand) {
      try {
        queries.push(...await new IntelligenceAgent().expandQuery(query));
      } catch {}
    }

    const uniqueQueries = Array.from(new Set(queries));
    const perQueryResults = await Promise.all(
      uniqueQueries.map((plannedQuery) =>
        retriever.search(plannedQuery, {
          topK: Math.max(limit, DEFAULT_RETRIEVAL_PROFILE.rerankCandidates),
          useReranker: false,
        })
      )
    );

    const merged = new Map<string, RetrievalResult>();
    for (const results of perQueryResults) {
      for (const result of results) {
        const previous = merged.get(result.chunk.id);
        if (!previous || result.score > previous.score) merged.set(result.chunk.id, result);
      }
    }

    const candidates = Array.from(merged.values())
      .sort((left, right) => right.score - left.score)
      .slice(0, Math.max(limit, DEFAULT_RETRIEVAL_PROFILE.rerankCandidates));

    if (candidates.length === 0 || limit <= 0) {
      return [];
    }

    let rankedCandidates: RetrievalResult[] = candidates;
    try {
      const reranker = new CrossEncoderReranker();
      const reranked = await reranker.rerank(
        query,
        candidates.map((c) => c.chunk),
        candidates.length
      );
      rankedCandidates = reranked.map((scored) => ({
        chunk: scored.chunk,
        score: scored.score,
        source: "hybrid" as const,
      }));
    } catch {
      rankedCandidates = candidates;
    }

    const selected: RetrievalResult[] = [];
    const fileCounts = new Map<string, number>();
    let estimatedTokens = 0;

    for (const result of rankedCandidates) {
      if (selected.length >= limit) break;

      const fileCount = fileCounts.get(result.chunk.file) ?? 0;
      if (fileCount >= DEFAULT_RETRIEVAL_PROFILE.maxChunksPerFile) continue;

      const estimatedChunkTokens = Math.ceil(result.chunk.content.length / 4);
      if (
        estimatedTokens + estimatedChunkTokens > DEFAULT_RETRIEVAL_PROFILE.contextTokenBudget &&
        selected.length > 0
      ) {
        continue;
      }

      selected.push({ ...result, rank: selected.length + 1 });
      fileCounts.set(result.chunk.file, fileCount + 1);
      estimatedTokens += estimatedChunkTokens;
    }

    return selected;
  }

  private async ensureIndexConsistency(): Promise<void> {
    const generation = await getIndexGeneration(this.db);
    const generationPath = path.join(this.root, ".vortex-index-generation.json");
    let storedGeneration: number | null = null;

    try {
      if (fs.existsSync(generationPath)) {
        storedGeneration = JSON.parse(fs.readFileSync(generationPath, "utf8")).generation ?? null;
      }
    } catch {
      storedGeneration = null;
    }

    if (storedGeneration === generation && !(await this.needsRecovery())) return;

    const allChunks = await this.store.loadAllChunks();
    this.bm25Index.rebuild(allChunks);
    await this.store.rebuildHnswFromDB();
    this.store.saveHnswIndex(this.root);

    const bm25Path = path.join(this.root, ".vortex-bm25.json");
    const bm25TempPath = `${bm25Path}.tmp`;
    fs.writeFileSync(bm25TempPath, JSON.stringify(this.bm25Index.exportIndex()));
    fs.renameSync(bm25TempPath, bm25Path);

    const generationTempPath = `${generationPath}.tmp`;
    fs.writeFileSync(generationTempPath, JSON.stringify({ generation }));
    fs.renameSync(generationTempPath, generationPath);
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
    await this.initialize(this.resolveRoot(cwd));
    if (await this.store.getChunkCount() === 0) return true;
    try {
      const marker = JSON.parse(fs.readFileSync(path.join(this.root, ".vortex-index-generation.json"), "utf8"));
      if (marker.generation !== await getIndexGeneration(this.db)) return true;
      const index = new BM25Index();
      index.importIndex(JSON.parse(fs.readFileSync(path.join(this.root, ".vortex-bm25.json"), "utf8")));
      return index.documentCount !== await this.store.getChunkCount();
    } catch {
      return true;
    }
  }

  private retrievalDependencies() {
    return {
      loadChunks: async (ids: readonly string[]) => (await this.db.chunk.findMany({ where: { id: { in: [...ids] } } })).map(dbChunkToChunk),
      graphRetriever: new GraphRetriever(this.db),
    };
  }

  /**
   * Attempts to recover the BM25 index from persisted file or database.
   * Returns true if recovery was successful.
   */
  private async recoverBM25Index(): Promise<boolean> {
    // Try loading from persisted file first
    const bm25Path = path.join(this.root, ".vortex-bm25.json");
    if (fs.existsSync(bm25Path)) {
      try {
        const data = JSON.parse(fs.readFileSync(bm25Path, "utf-8"));
        this.bm25Index.importIndex(data);
        if (this.bm25Index.documentCount > 0) {
          if (process.env.DEBUG) console.log(`Loaded BM25 index (${this.bm25Index.documentCount} documents)`);
          return true;
        }
      } catch (err) {
        console.warn("[Indexer] BM25 index file corrupt, rebuilding from database...");
      }
    }

    // Rebuild from database
    try {
      const allChunks = await this.store.loadAllChunks();
      if (allChunks.length > 0) {
        this.bm25Index.rebuild(allChunks);
        if (process.env.DEBUG) console.log(`Rebuilt BM25 index from database (${this.bm25Index.documentCount} documents)`);

        // Persist the recovered index
        try {
          const tempPath = `${bm25Path}.tmp`;
          fs.writeFileSync(tempPath, JSON.stringify(this.bm25Index.exportIndex()));
          fs.renameSync(tempPath, bm25Path);
        } catch {}

        return true;
      }
    } catch (err) {
      console.warn("[Indexer] Failed to rebuild BM25 from database:", err);
    }

    return false;
  }
}

export * from "./intelligence";
export * from "./llm-usage";
export * from "./llm";
export * from "./agents/types";
export * from "./agents/base-agent";
export * from "./agents/synthesizer-agent";
export * from "./agents/orchestrator";
export * from "./agents/autonomous-agent";
export * from "./memory/memory-service";
export * from "./tools/tool-types";
export * from "./tools/grep-tool";
export * from "./tools/file-read-tool";
export * from "./tools/file-write-tool";
export * from "./tools/file-edit-tool";
export * from "./tools/shell-execute-tool";
export * from "./tools/rag-search-tool";
export * from "./tools/web-search-tool";
export * from "./cache";
export * from "./repo-conventions";
export * from "./agents/grounding";
