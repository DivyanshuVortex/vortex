import { BM25Index } from "../indexing/bm25";
import type { Chunk, ChunkKind } from "../types";
import {
  adaptRetrievalResultsRetriever,
  createBM25EvaluationRetriever,
  createHybridEvaluationRetriever,
  evaluateRetriever,
  type EvaluationReport,
  type EvaluationRetriever,
} from "../search/evaluator";
import { HybridRetriever } from "../search/hybrid-retriever";
import type {
  ChunkLoader,
  ChunkReranker,
  QueryEmbedder,
  VectorSearchStore,
} from "../search/retriever-dependencies";
import type { RetrievalResult, ScoredChunk } from "../types";
import {
  BENCHMARK_CORPUS,
  BENCHMARK_QUERIES,
  cosineSimilarity,
  createInMemoryChunkLoader,
  embedTextDeterministic,
} from "./fixtures";

export const BENCHMARK_KS: readonly number[] = [1, 5, 10];
export const BENCHMARK_RETRIEVAL_LIMIT = 10;

const TUNING_RRF_KS: readonly number[] = [10, 60];
const TUNING_BM25_WEIGHTS: readonly number[] = [1, 2];
const RERANK_CANDIDATE_POOLS: readonly number[] = [10, 20, 50];

const DEFINITION_KINDS: ReadonlySet<ChunkKind> = new Set<ChunkKind>([
  "function",
  "class",
  "method",
  "interface",
  "type",
  "enum",
]);

const IDENTIFIER_PATTERN =
  /(?<![\p{L}\p{N}_$])[A-Za-z_$][A-Za-z0-9_$]*(?:(?:\.|::)[A-Za-z_$][A-Za-z0-9_$]*)*(?![\p{L}\p{N}_$])/gu;

export interface BenchmarkConfigMetadata {
  corpusSize: number;
  queryCount: number;
  ks: number[];
  retrievalLimit: number;
}

export interface TuningGridEntry {
  rrfK: number;
  bm25Weight: number;
  vectorWeight: number;
  exactSymbolBoost: number;
  report: EvaluationReport;
}

export interface SyntheticRerankPoolEntry {
  rerankCandidates: number;
  synthetic: true;
  candidateRecallCoverage: number;
  report: EvaluationReport;
}

export interface RetrievalBenchmarkResult {
  metadata: BenchmarkConfigMetadata;
  reports: {
    bm25: EvaluationReport;
    vector: EvaluationReport;
    hybridLegacy: EvaluationReport;
    hybridBoosted: EvaluationReport;
  };
  tuningGrid: TuningGridEntry[];
  syntheticRerankPools: SyntheticRerankPoolEntry[];
}

function formatChunkForEmbedding(chunk: Chunk): string {
  return [chunk.file, chunk.symbolPath, chunk.signature ?? "", chunk.content]
    .filter((part) => part.length > 0)
    .join("\n");
}

function tokenizeLower(text: string): string[] {
  const matches = text.match(/[A-Za-z0-9]+/g);
  if (!matches) {
    return [];
  }
  const tokens: string[] = [];
  for (const raw of matches) {
    const lower = raw.toLowerCase();
    tokens.push(lower);
    const subParts = raw
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .toLowerCase()
      .split(/\s+/);
    if (subParts.length > 1) {
      for (const part of subParts) {
        if (part.length > 0 && part !== lower) {
          tokens.push(part);
        }
      }
    }
  }
  return tokens;
}

function extractQueryIdentifiers(query: string): Set<string> {
  return new Set(query.match(IDENTIFIER_PATTERN) ?? []);
}

function createDeterministicVectorStore(chunks: readonly Chunk[]): VectorSearchStore {
  const indexed = chunks.map((chunk) => ({
    chunk,
    embedding: embedTextDeterministic(formatChunkForEmbedding(chunk)),
  }));

  return {
    async search(embedding: number[], limit: number): Promise<RetrievalResult[]> {
      if (limit <= 0) {
        return [];
      }
      const scored = indexed.map((entry) => ({
        chunk: entry.chunk,
        score: cosineSimilarity(embedding, entry.embedding),
      }));
      scored.sort((a, b) => {
        if (b.score !== a.score) {
          return b.score - a.score;
        }
        return a.chunk.id.localeCompare(b.chunk.id);
      });
      return scored.slice(0, limit).map((entry, idx) => ({
        chunk: entry.chunk,
        score: entry.score,
        source: "vector",
        rank: idx + 1,
      }));
    },
  };
}

function createDeterministicEmbedder(): QueryEmbedder {
  return {
    async embedChunks(chunks: Chunk[]): Promise<number[][]> {
      return chunks.map((chunk) => embedTextDeterministic(chunk.content));
    },
  };
}

/**
 * Deterministic synthetic reranker for benchmark harness evaluation.
 * Scores candidates solely from query/chunk text overlap, deterministic
 * concept embeddings, and exact-symbol definition matches (never labels).
 */
function createSyntheticReranker(
  onCandidates?: (query: string, candidateIds: string[]) => void
): ChunkReranker {
  return {
    async rerank(query: string, chunks: Chunk[], topK: number): Promise<ScoredChunk[]> {
      onCandidates?.(
        query,
        chunks.map((c) => c.id)
      );

      const queryEmbedding = embedTextDeterministic(query);
      const queryTokens = new Set(tokenizeLower(query));
      const queryIdentifiers = extractQueryIdentifiers(query);

      const scored: ScoredChunk[] = chunks.map((chunk) => {
        const chunkText = formatChunkForEmbedding(chunk);
        const semanticScore = cosineSimilarity(
          queryEmbedding,
          embedTextDeterministic(chunkText)
        );

        const chunkTokens = new Set(tokenizeLower(chunkText));
        let overlapCount = 0;
        for (const token of queryTokens) {
          if (chunkTokens.has(token)) {
            overlapCount++;
          }
        }
        const tokenCoverage =
          queryTokens.size > 0 ? overlapCount / queryTokens.size : 0;

        const isExactDefinition =
          DEFINITION_KINDS.has(chunk.kind) &&
          (queryIdentifiers.has(chunk.name) ||
            queryIdentifiers.has(chunk.symbolPath));

        const score =
          semanticScore * 0.6 +
          tokenCoverage * 0.4 +
          (isExactDefinition ? 0.5 : 0);

        return {
          chunk,
          score,
          source: "reranker",
        };
      });

      scored.sort((a, b) => {
        if (b.score !== a.score) {
          return b.score - a.score;
        }
        return a.chunk.id.localeCompare(b.chunk.id);
      });

      return scored.slice(0, topK);
    },
  };
}

/**
 * Executes the deterministic offline retrieval benchmark suite across BM25,
 * deterministic vector, legacy/boosted HybridRetriever, tuning grid, and
 * synthetic reranker candidate-pool experiments.
 */
export async function runRetrievalBenchmark(): Promise<RetrievalBenchmarkResult> {
  const corpus = [...BENCHMARK_CORPUS];
  const chunkLoaderHelper = createInMemoryChunkLoader(corpus);
  const loadChunks: ChunkLoader = async (ids) => chunkLoaderHelper.getMany(ids);

  const bm25Index = new BM25Index();
  bm25Index.addDocuments(corpus);

  const vectorStore = createDeterministicVectorStore(corpus);
  const embedder = createDeterministicEmbedder();

  const hybridRetriever = new HybridRetriever(vectorStore, bm25Index, embedder, {
    loadChunks,
  });

  const evalOptions = {
    ks: [...BENCHMARK_KS],
    retrievalLimit: BENCHMARK_RETRIEVAL_LIMIT,
  };

  const bm25Retriever: EvaluationRetriever = createBM25EvaluationRetriever(bm25Index);
  const vectorRetriever: EvaluationRetriever = adaptRetrievalResultsRetriever(
    async (query, limit) => vectorStore.search(embedTextDeterministic(query), limit)
  );
  const hybridLegacyRetriever: EvaluationRetriever = createHybridEvaluationRetriever(
    hybridRetriever,
    {
      useGraph: false,
      useReranker: false,
      rrfK: 60,
      sourceWeights: { vector: 1, bm25: 1 },
      exactSymbolBoost: 0,
    }
  );
  const hybridBoostedRetriever: EvaluationRetriever = createHybridEvaluationRetriever(
    hybridRetriever,
    {
      useGraph: false,
      useReranker: false,
      rrfK: 60,
      sourceWeights: { vector: 1, bm25: 1 },
      exactSymbolBoost: 0.5,
    }
  );

  const [bm25, vector, hybridLegacy, hybridBoosted] = await Promise.all([
    evaluateRetriever(bm25Retriever, BENCHMARK_QUERIES, evalOptions),
    evaluateRetriever(vectorRetriever, BENCHMARK_QUERIES, evalOptions),
    evaluateRetriever(hybridLegacyRetriever, BENCHMARK_QUERIES, evalOptions),
    evaluateRetriever(hybridBoostedRetriever, BENCHMARK_QUERIES, evalOptions),
  ]);

  const tuningGrid: TuningGridEntry[] = [];
  for (const rrfK of TUNING_RRF_KS) {
    for (const bm25Weight of TUNING_BM25_WEIGHTS) {
      const retriever = createHybridEvaluationRetriever(hybridRetriever, {
        useGraph: false,
        useReranker: false,
        rrfK,
        sourceWeights: { vector: 1, bm25: bm25Weight },
        exactSymbolBoost: 0.5,
      });
      const report = await evaluateRetriever(retriever, BENCHMARK_QUERIES, evalOptions);
      tuningGrid.push({
        rrfK,
        bm25Weight,
        vectorWeight: 1,
        exactSymbolBoost: 0.5,
        report,
      });
    }
  }

  const syntheticRerankPools: SyntheticRerankPoolEntry[] = [];
  for (const rerankCandidates of RERANK_CANDIDATE_POOLS) {
    const candidatesByQuery = new Map<string, string[]>();
    const syntheticReranker = createSyntheticReranker((query, candidateIds) => {
      candidatesByQuery.set(query, candidateIds);
    });
    const rerankHybrid = new HybridRetriever(vectorStore, bm25Index, embedder, {
      loadChunks,
      reranker: syntheticReranker,
    });
    const retriever = createHybridEvaluationRetriever(rerankHybrid, {
      useGraph: false,
      useReranker: true,
      rrfK: 60,
      sourceWeights: { vector: 1, bm25: 1 },
      exactSymbolBoost: 0.5,
      profile: { rerankCandidates },
    });

    const report = await evaluateRetriever(retriever, BENCHMARK_QUERIES, evalOptions);

    let recallSum = 0;
    for (const query of BENCHMARK_QUERIES) {
      const candidateSet = new Set(candidatesByQuery.get(query.query) ?? []);
      const relevantSet = new Set(query.relevantIds);
      let hits = 0;
      for (const relId of relevantSet) {
        if (candidateSet.has(relId)) {
          hits++;
        }
      }
      recallSum += hits / relevantSet.size;
    }

    syntheticRerankPools.push({
      rerankCandidates,
      synthetic: true,
      candidateRecallCoverage: recallSum / BENCHMARK_QUERIES.length,
      report,
    });
  }

  return {
    metadata: {
      corpusSize: corpus.length,
      queryCount: BENCHMARK_QUERIES.length,
      ks: [...BENCHMARK_KS],
      retrievalLimit: BENCHMARK_RETRIEVAL_LIMIT,
    },
    reports: {
      bm25,
      vector,
      hybridLegacy,
      hybridBoosted,
    },
    tuningGrid,
    syntheticRerankPools,
  };
}

function formatMetric(value: number): string {
  return value.toFixed(4);
}

function padRight(value: string, width: number): string {
  return value.padEnd(width, " ");
}

function formatReportRow(label: string, report: EvaluationReport): string {
  return [
    padRight(label, 28),
    padRight(formatMetric(report.recallAtK[1] ?? 0), 10),
    padRight(formatMetric(report.recallAtK[5] ?? 0), 10),
    padRight(formatMetric(report.recallAtK[10] ?? 0), 10),
    padRight(formatMetric(report.mrr), 10),
  ].join(" ");
}

function formatSummaryTable(result: RetrievalBenchmarkResult): string {
  const lines: string[] = [];
  lines.push(
    `Retrieval Benchmark (corpus=${result.metadata.corpusSize} chunks, queries=${result.metadata.queryCount}, limit=${result.metadata.retrievalLimit})`
  );
  lines.push("");
  lines.push(
    [
      padRight("Retriever", 28),
      padRight("Recall@1", 10),
      padRight("Recall@5", 10),
      padRight("Recall@10", 10),
      padRight("MRR", 10),
    ].join(" ")
  );
  lines.push("-".repeat(72));
  lines.push(formatReportRow("BM25", result.reports.bm25));
  lines.push(formatReportRow("Vector (synthetic)", result.reports.vector));
  lines.push(formatReportRow("Hybrid (Legacy RRF)", result.reports.hybridLegacy));
  lines.push(formatReportRow("Hybrid (Boosted RRF)", result.reports.hybridBoosted));

  lines.push("");
  lines.push("Tuning Grid (vector=1, exactSymbolBoost=0.5, useGraph=false, useReranker=false):");
  lines.push(
    [
      padRight("Config", 28),
      padRight("Recall@1", 10),
      padRight("Recall@5", 10),
      padRight("Recall@10", 10),
      padRight("MRR", 10),
    ].join(" ")
  );
  lines.push("-".repeat(72));
  for (const entry of result.tuningGrid) {
    lines.push(
      formatReportRow(`rrfK=${entry.rrfK}, bm25=${entry.bm25Weight}`, entry.report)
    );
  }

  lines.push("");
  lines.push("Synthetic Reranker Pool Sweep (synthetic reranker, NOT production cross-encoder):");
  lines.push(
    [
      padRight("Pool Size", 28),
      padRight("CandCov", 10),
      padRight("Recall@1", 10),
      padRight("Recall@5", 10),
      padRight("Recall@10", 10),
      padRight("MRR", 10),
    ].join(" ")
  );
  lines.push("-".repeat(82));
  for (const entry of result.syntheticRerankPools) {
    lines.push(
      [
        padRight(`rerankCandidates=${entry.rerankCandidates}`, 28),
        padRight(formatMetric(entry.candidateRecallCoverage), 10),
        padRight(formatMetric(entry.report.recallAtK[1] ?? 0), 10),
        padRight(formatMetric(entry.report.recallAtK[5] ?? 0), 10),
        padRight(formatMetric(entry.report.recallAtK[10] ?? 0), 10),
        padRight(formatMetric(entry.report.mrr), 10),
      ].join(" ")
    );
  }

  return lines.join("\n");
}

async function main(): Promise<void> {
  const result = await runRetrievalBenchmark();
  const isJson = process.argv.includes("--json");
  if (isJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(formatSummaryTable(result));
  }
}

if (typeof require !== "undefined" && require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
