# `@vortex/retrieval`

Hybrid code retrieval and offline evaluation package for Vortex.

## Source layout

- [Chunking](src/chunking) discovers, classifies, and parses files into [chunk records](src/types.ts). Both Git-tracked and directory scans apply `.gitignore`, `.vortexignore`, and built-in exclusions, and `classifyFile` marks lockfiles as metadata-only (`shouldEmbed: false`) so they remain keyword-searchable without generating embeddings.
- [Indexing](src/indexing) generates embeddings and maintains the SQLite, BM25, and optional HNSW indexes. Cross-batch `ChunkDependency` edges are refreshed after all chunk writes and stale-file cleanups finish.
- [Search](src/search) retrieves, expands, fuses, and reranks candidates from those indexes. `CrossEncoderReranker` tokenizes query and chunk as a pair and falls back to fused ranking if unavailable.

The engine's [Indexer](../engine/src/indexer.ts) coordinates repository indexing, incremental file sync, and search. The engine keeps [context assembly](../engine/src/context), [model calls](../engine/src/llm), [tools](../engine/src/tools), and the [agent loop](../engine/src/agents) in separate folders.

## Evaluation Harness Overview

The retrieval evaluation harness provides reproducible offline measurement of ranking and fusion behavior:

- [`evaluateRetriever`](src/search/evaluator.ts) runs labeled queries and computes per-query and aggregate Recall@K and Mean Reciprocal Rank.
- [`fuseRankedResults`](src/search/ranking.ts) combines vector, BM25, and graph candidates using weighted Reciprocal Rank Fusion and exact-symbol boosting.
- [`HybridRetriever`](src/search/hybrid-retriever.ts) coordinates parallel candidate retrieval, graph expansion, fusion, reranking, and context selection.

## Benchmark Results

Measured with `pnpm --filter @vortex/retrieval benchmark` on the offline benchmark fixture (`src/benchmarks/fixtures.ts`).

### Baseline Comparison

| Retriever | Recall@1 | Recall@5 | Recall@10 | MRR |
| --- | ---: | ---: | ---: | ---: |
| BM25 | 0.5357 | 0.8214 | 0.8929 | 0.8102 |
| Vector (synthetic) | 0.3929 | 0.9286 | 1.0000 | 0.7143 |
| Hybrid (Legacy RRF) | 0.4643 | 0.8929 | 0.9286 | 0.7857 |
| Hybrid (Boosted RRF) | 0.6071 | 0.8929 | 0.9286 | 0.8690 |

### RRF Tuning Grid

Fixed parameters: `sourceWeights.vector = 1`, `exactSymbolBoost = 0.5`, `useGraph = false`, `useReranker = false`.

| Configuration | Recall@1 | Recall@5 | Recall@10 | MRR |
| --- | ---: | ---: | ---: | ---: |
| `rrfK=10, bm25=1` | 0.6071 | 0.9286 | 0.9286 | 0.8690 |
| `rrfK=10, bm25=2` | 0.6071 | 0.8929 | 0.9286 | 0.8571 |
| `rrfK=60, bm25=1` | 0.6071 | 0.8929 | 0.9286 | 0.8690 |
| `rrfK=60, bm25=2` | 0.6071 | 0.8929 | 0.9286 | 0.8571 |

### Synthetic Reranker Candidate Pool Sweep

Measured with an injected deterministic synthetic reranker (`useGraph = false`, `useReranker = true`, `rrfK = 60`, `sourceWeights = { vector: 1, bm25: 1 }`, `exactSymbolBoost = 0.5`).

| Pool Size | Candidate Coverage | Recall@1 | Recall@5 | Recall@10 | MRR |
| --- | ---: | ---: | ---: | ---: | ---: |
| `rerankCandidates=10` | 1.0000 | 0.5714 | 0.8929 | 0.8929 | 0.8452 |
| `rerankCandidates=20` | 1.0000 | 0.5714 | 0.8929 | 0.8929 | 0.8452 |
| `rerankCandidates=50` | 1.0000 | 0.5714 | 0.8929 | 0.8929 | 0.8452 |

In this 36-chunk corpus, all relevant chunks are already present in the top-10 RRF candidate pool (`Candidate Coverage = 1.0000`), so expanding `rerankCandidates` from `10` to `20` or `50` does not change downstream recall or MRR.

## Benchmark Configuration

- **Corpus size**: 36 TypeScript chunks across 6 synthetic modules (`rate-limiter.ts`, `jwt-verifier.ts`, `lru-cache.ts`, `wal-writer.ts`, `query-parser.ts`, `retry-policy.ts`), including caller/comment distractors.
- **Query count**: 14 labeled queries (`BENCHMARK_QUERIES`) spanning conceptual natural-language queries, exact-symbol definitions, qualified method paths, and multi-relevance interface/implementation pairs.
- **Evaluation cutoffs (`ks`)**: `[1, 5, 10]` with `retrievalLimit: 10` (`topK: 10` passed to retrievers).
- **Effective retrieval profile defaults (`DEFAULT_RETRIEVAL_PROFILE`)**: `vectorCandidates: 50`, `bm25Candidates: 50`, `graphCandidates: 25` (inactive when `useGraph: false`), `rerankCandidates: 50` (overridden to `10`, `20`, `50` in the pool sweep), `finalChunks: 20` (effectively capped at `topK: 10`), `maxChunksPerFile: 3`, `contextTokenBudget: 12000`.
- **Hybrid (Legacy RRF)**: `useGraph: false`, `useReranker: false`, `rrfK: 60`, `sourceWeights: { vector: 1, bm25: 1 }`, `exactSymbolBoost: 0`.
- **Hybrid (Boosted RRF)**: `useGraph: false`, `useReranker: false`, `rrfK: 60`, `sourceWeights: { vector: 1, bm25: 1 }`, `exactSymbolBoost: 0.5`.

## Limitations

- The benchmark uses a small synthetic corpus (36 chunks, 14 queries) and a deterministic token/concept-hashed vector baseline (`embedTextDeterministic` + `cosineSimilarity`) rather than production neural embeddings or a production cross-encoder model.
- The synthetic reranker scores candidates using deterministic text/concept overlap and exact-symbol matching (without access to relevance labels) solely to exercise `HybridRetriever` reranker wiring and candidate-pool sizing.
- Results measure evaluation harness behavior, RRF fusion mechanics, and exact-symbol boosting - not real-world model retrieval quality on large repositories.

## Running Tests and Benchmarks

```bash
# Run all unit and benchmark tests
pnpm --filter @vortex/retrieval test

# Run the benchmark summary table
pnpm --filter @vortex/retrieval benchmark

# Run the benchmark and emit JSON
pnpm --filter @vortex/retrieval benchmark -- --json
```
