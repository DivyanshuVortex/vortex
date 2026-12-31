import { dbChunkToChunk } from "../indexing/chunk-mapper";
import type { Chunk } from "../types";
import { BM25Index } from "../indexing/bm25";
import { createQueryChunk } from "@vortex/shared";
import { fuseRankedResults, validateRankingOptions, type RankingOptions } from "./ranking";
import type {
  ChunkLoader,
  ChunkReranker,
  HybridRetrieverDependencies,
  NeighborGraphRetriever,
  QueryEmbedder,
  VectorSearchStore,
} from "./retriever-dependencies";
import {
  RetrievalResult,
  RetrievalSource,
  ScoredChunk,
  HybridRetrieverConfig,
  DEFAULT_RETRIEVAL_PROFILE,
  RetrievalProfile,
} from "../types";

const PROFILE_NUMERIC_FIELDS: readonly (keyof RetrievalProfile)[] = [
  "vectorCandidates",
  "bm25Candidates",
  "graphCandidates",
  "rerankCandidates",
  "finalChunks",
  "maxChunksPerFile",
  "maxRerankChunksPerFile",
  "contextTokenBudget",
];

function assertFiniteNonNegativeNumber(value: unknown, name: string): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a finite non-negative number, received ${String(value)}`);
  }
}

function assertFiniteNonNegativeInteger(value: unknown, name: string): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a finite non-negative integer, received ${String(value)}`);
  }
}

function validateConfig(config?: HybridRetrieverConfig): void {
  validateRankingOptions(config);

  if (!config) {
    return;
  }

  if (config.candidatesPerMethod !== undefined) {
    assertFiniteNonNegativeInteger(config.candidatesPerMethod, "candidatesPerMethod");
  }

  if (config.topK !== undefined) {
    assertFiniteNonNegativeInteger(config.topK, "topK");
  }

  if (config.profile) {
    for (const field of PROFILE_NUMERIC_FIELDS) {
      const value = config.profile[field];
      if (value !== undefined) {
        assertFiniteNonNegativeNumber(value, `profile.${field}`);
      }
    }
  }
}

/**
 * HybridRetriever — Multi-Stage Retrieval Pipeline
 *
 * Combines multiple retrieval strategies for maximum precision:
 *
 * ┌──────────────┐    ┌──────────────┐
 * │  Vector DB   │    │  BM25 Index  │
 * │ (Semantic)   │    │ (Keyword)    │
 * └──────┬───────┘    └──────┬───────┘
 *        │                   │
 *        └───────┬───────────┘
 *                │
 *     ┌──────────▼──────────┐
 *     │  Reciprocal Rank    │
 *     │  Fusion (RRF)       │
 *     └──────────┬──────────┘
 *                │
 *     ┌──────────▼──────────┐
 *     │  Graph Expansion    │
 *     └──────────┬──────────┘
 *                │
 *     ┌──────────▼──────────┐
 *     │  Cross-Encoder      │
 *     │  Reranker           │
 *     └──────────┬──────────┘
 *                │
 *          Top-K Results
 */
export class HybridRetriever {
  private vectorStore: VectorSearchStore;
  private bm25Index: BM25Index;
  private embedder: QueryEmbedder;
  private loadChunksFn?: ChunkLoader;
  private reranker?: ChunkReranker;
  private graphRetriever?: NeighborGraphRetriever;

  constructor(
    vectorStore: VectorSearchStore,
    bm25Index: BM25Index,
    embedder: QueryEmbedder,
    dependencies: HybridRetrieverDependencies = {}
  ) {
    this.vectorStore = vectorStore;
    this.bm25Index = bm25Index;
    this.embedder = embedder;
    this.loadChunksFn = dependencies.loadChunks;
    this.reranker = dependencies.reranker;
    this.graphRetriever = dependencies.graphRetriever;
  }

  /**
   * Performs hybrid search combining vector search, BM25, graph expansion,
   * and cross-encoder reranking.
   *
   * @param query - The user's search query
   * @param config - Optional configuration for the retrieval pipeline
   * @returns Array of RetrievalResult sorted by final relevance score
   */
  public async search(
    query: string,
    config?: HybridRetrieverConfig
  ): Promise<RetrievalResult[]> {
    return this.searchQueries(query, [query], config);
  }

  public async searchQueries(
    original: string,
    queries: readonly string[],
    config?: HybridRetrieverConfig,
  ): Promise<RetrievalResult[]> {
    validateConfig(config);
    const query = original.trim();
    const profile: RetrievalProfile = { ...DEFAULT_RETRIEVAL_PROFILE, ...config?.profile };
    const finalLimit = Math.min(config?.topK ?? profile.finalChunks, profile.finalChunks);
    if (!query || finalLimit === 0) return [];

    const perQuery = await Promise.all(
      queries.map(item => this.retrieveCandidates(item.trim(), profile, config))
    );
    const merged = new Map<string, RetrievalResult>();
    for (const results of perQuery) {
      for (const result of results) {
        const previous = merged.get(result.chunk.id);
        if (!previous || result.score > previous.score) merged.set(result.chunk.id, result);
      }
    }

    const sortedMerged = Array.from(merged.values()).sort((left, right) => right.score - left.score);
    const maxPerFileBeforeRerank = profile.maxRerankChunksPerFile ?? 6;
    const fused: RetrievalResult[] = [];
    if (profile.rerankCandidates > 0 && maxPerFileBeforeRerank > 0) {
      const rerankFileCounts = new Map<string, number>();
      for (const candidate of sortedMerged) {
        if (fused.length >= profile.rerankCandidates) break;
        const count = rerankFileCounts.get(candidate.chunk.file) ?? 0;
        if (count >= maxPerFileBeforeRerank) continue;
        rerankFileCounts.set(candidate.chunk.file, count + 1);
        fused.push(candidate);
      }
    }
    let ranked = fused;
    if ((config?.useReranker ?? true) && fused.length > 0) {
      try {
        const reranker = await this.getReranker();
        const reranked = await reranker.rerank(query, fused.map(result => result.chunk), fused.length);
        const remainingIds = new Set(fused.map(result => result.chunk.id));
        if (reranked.length === fused.length &&
            reranked.every(result => Number.isFinite(result.score) && remainingIds.delete(result.chunk.id))) {
          ranked = reranked.map(({ chunk, score }) => ({ chunk, score, source: "hybrid" }));
        }
      } catch (error) {
        if (process.env.DEBUG) console.warn("[HybridRetriever] Reranking failed:", error);
      }
    }
    return this.applyFinalSelection(ranked, profile, finalLimit);
  }

  private async retrieveCandidates(
    query: string,
    profile: RetrievalProfile,
    config?: HybridRetrieverConfig,
  ): Promise<RetrievalResult[]> {
    const vectorCandidates = config?.candidatesPerMethod ?? profile.vectorCandidates;
    const bm25Candidates = config?.candidatesPerMethod ?? profile.bm25Candidates;
    const graphCandidates = config?.candidatesPerMethod ?? profile.graphCandidates;
    const useGraph = config?.useGraph ?? true;

    const rankingOptions: RankingOptions = {
      rrfK: config?.rrfK,
      sourceWeights: config?.sourceWeights,
      exactSymbolBoost: config?.exactSymbolBoost,
      pathBoost: config?.pathBoost ?? 0.25,
    };

    // Stage 1: Parallel vector + BM25 search
    const [vectorResults, bm25Results] = await Promise.all([
      vectorCandidates > 0 ? this.vectorSearch(query, vectorCandidates) : Promise.resolve([]),
      bm25Candidates > 0 ? this.bm25Search(query, bm25Candidates) : Promise.resolve([]),
    ]);

    // Stage 2: Initial RRF fusion to find focal chunks for graph expansion
    let graphResults: ScoredChunk[] = [];
    if (useGraph && graphCandidates > 0) {
      const initialFused = fuseRankedResults(
        { vector: vectorResults, bm25: bm25Results, graph: [] },
        query,
        Math.min(10, graphCandidates),
        rankingOptions
      );
      const focalChunks = initialFused.map((r) => r.chunk);
      if (focalChunks.length > 0) {
        const graphRetriever = await this.getGraphRetriever();
        graphResults = await graphRetriever.getNeighbors(focalChunks, graphCandidates);
      }
    }

    // Stage 3: Full RRF fusion with graph results
    return fuseRankedResults(
      { vector: vectorResults, bm25: bm25Results, graph: graphResults },
      query,
      profile.rerankCandidates,
      rankingOptions
    );
  }

  private async getReranker(): Promise<ChunkReranker> {
    if (!this.reranker) {
      const { CrossEncoderReranker } = await import("./reranker.js");
      const reranker = new CrossEncoderReranker();
      this.reranker = reranker;
      return reranker;
    }
    return this.reranker;
  }

  private async getGraphRetriever(): Promise<NeighborGraphRetriever> {
    if (!this.graphRetriever) {
      const { GraphRetriever } = await import("./graph.js");
      const graphRetriever = new GraphRetriever();
      this.graphRetriever = graphRetriever;
      return graphRetriever;
    }
    return this.graphRetriever;
  }

  private async loadChunks(ids: readonly string[]): Promise<Chunk[]> {
    if (this.loadChunksFn) {
      return this.loadChunksFn(ids);
    }

    const { prisma } = await import("@vortex/db");
    const dbChunks = await prisma.chunk.findMany({
      where: { id: { in: [...ids] } },
    });

    return dbChunks.map(dbChunkToChunk);
  }

  private applyFinalSelection(
    results: RetrievalResult[],
    profile: RetrievalProfile,
    finalLimit: number
  ): RetrievalResult[] {
    const selected: RetrievalResult[] = [];
    const fileCounts = new Map<string, number>();
    let estimatedTokens = 0;

    for (const result of results) {
      if (selected.length >= finalLimit) break;

      const fileCount = fileCounts.get(result.chunk.file) ?? 0;
      if (fileCount >= profile.maxChunksPerFile) continue;

      const estimatedChunkTokens = Math.ceil(result.chunk.content.length / 4);
      if (estimatedTokens + estimatedChunkTokens > profile.contextTokenBudget && selected.length > 0) {
        continue;
      }

      selected.push({ ...result, rank: selected.length + 1 });
      fileCounts.set(result.chunk.file, fileCount + 1);
      estimatedTokens += estimatedChunkTokens;
    }

    return selected;
  }

  /**
   * Vector search — finds semantically similar chunks using embeddings.
   */
  private async vectorSearch(
    query: string,
    limit: number
  ): Promise<ScoredChunk[]> {
    try {
      const queryEmbeddings = await this.embedder.embedChunks([
        createQueryChunk(query),
      ]);

      if (queryEmbeddings.length === 0 || !queryEmbeddings[0]) return [];

      const results = await this.vectorStore.search(queryEmbeddings[0], limit);

      return results.map((r) => ({
        chunk: r.chunk,
        score: r.score,
        source: "vector" as RetrievalSource,
      }));
    } catch (err) {
      console.warn("[HybridRetriever] Vector search failed:", err);
      return [];
    }
  }

  /**
   * BM25 search — finds exact keyword matches.
   */
  private async bm25Search(
    query: string,
    limit: number
  ): Promise<ScoredChunk[]> {
    try {
      const bm25Results = this.bm25Index.search(query, limit);

      if (bm25Results.length === 0) return [];

      const chunkIds = bm25Results.map((r) => r.id);
      const chunks = await this.loadChunks(chunkIds);
      const chunkMap = new Map(chunks.map((c) => [c.id, c]));

      const scoredChunks: ScoredChunk[] = [];

      for (const result of bm25Results) {
        const chunk = chunkMap.get(result.id);
        if (!chunk) continue;

        scoredChunks.push({
          chunk,
          score: result.score,
          source: "bm25",
        });
      }

      return scoredChunks;
    } catch (err) {
      console.warn("[HybridRetriever] BM25 search failed:", err);
      return [];
    }
  }
}
