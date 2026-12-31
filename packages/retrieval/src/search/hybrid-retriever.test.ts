import { AutoModelForSequenceClassification, AutoTokenizer } from "@xenova/transformers";
import { CrossEncoderReranker } from "./reranker";
import { plannedHybridSearch, QueryPlanner } from "./query-planner";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Chunk } from "../types";
import type { BM25Index, BM25SearchResult } from "../indexing/bm25";
import { HybridRetriever } from "./hybrid-retriever";
import type {
  ChunkLoader,
  ChunkReranker,
  NeighborGraphRetriever,
  QueryEmbedder,
  VectorSearchStore,
} from "./retriever-dependencies";
import type { RetrievalResult, ScoredChunk } from "../types";

function makeChunk(overrides: Partial<Chunk> & { id: string }): Chunk {
  return {
    file: "src/default.ts",
    language: "typescript",
    name: overrides.id,
    symbolPath: overrides.id,
    kind: "function",
    isExported: true,
    isAsync: false,
    dependencies: [],
    startLine: 1,
    endLine: 10,
    hash: `hash-${overrides.id}`,
    content: `export function ${overrides.id}() { return 1; }`,
    ...overrides,
  };
}

function makeBM25(
  searchImpl: (query: string, limit?: number) => BM25SearchResult[]
): BM25Index {
  return { search: searchImpl } as unknown as BM25Index;
}

describe("HybridRetriever", () => {
  it("runs offline with injected dependencies and skips disabled stage spies", async () => {
    const c1 = makeChunk({ id: "c1", file: "src/a.ts" });
    const c2 = makeChunk({ id: "c2", file: "src/b.ts" });

    const embedder: QueryEmbedder = {
      embedChunks: async () => [[0.1, 0.2]],
    };
    const vectorStore: VectorSearchStore = {
      search: async (): Promise<RetrievalResult[]> => [
        { chunk: c1, score: 0.9, source: "vector" },
      ],
    };
    const bm25 = makeBM25(() => [{ id: "c2", score: 4.2, match: {} }]);
    const loadChunks: ChunkLoader = async (ids) => {
      assert.deepEqual(ids, ["c2"]);
      return [c2];
    };
    const failingGraph: NeighborGraphRetriever = {
      getNeighbors: async () => {
        throw new Error("graph should not be called when disabled");
      },
    };
    const failingReranker: ChunkReranker = {
      rerank: async () => {
        throw new Error("reranker should not be called when disabled");
      },
    };

    const retriever = new HybridRetriever(vectorStore, bm25, embedder, {
      loadChunks,
      graphRetriever: failingGraph,
      reranker: failingReranker,
    });

    const results = await retriever.search("find helper", {
      useGraph: false,
      useReranker: false,
    });

    assert.equal(results.length, 2);
    assert.deepEqual(
      results.map((r) => r.rank),
      [1, 2]
    );
    assert.deepEqual(
      new Set(results.map((r) => r.chunk.id)),
      new Set(["c1", "c2"])
    );
  });

  it("applies profile candidate limits and candidatesPerMethod override precedence", async () => {
    const c1 = makeChunk({ id: "c1", file: "src/a.ts" });
    const vectorLimits: number[] = [];
    const bm25Limits: number[] = [];
    const graphLimits: number[] = [];

    const embedder: QueryEmbedder = {
      embedChunks: async () => [[1, 0]],
    };
    const vectorStore: VectorSearchStore = {
      search: async (_emb, limit) => {
        vectorLimits.push(limit);
        return [{ chunk: c1, score: 0.8, source: "vector" }];
      },
    };
    const bm25 = makeBM25((_q, limit = 20) => {
      bm25Limits.push(limit);
      return [{ id: "c1", score: 2.0, match: {} }];
    });
    const loadChunks: ChunkLoader = async () => [c1];
    const graphRetriever: NeighborGraphRetriever = {
      getNeighbors: async (_chunks, limit): Promise<ScoredChunk[]> => {
        graphLimits.push(limit);
        return [];
      },
    };

    const retriever = new HybridRetriever(vectorStore, bm25, embedder, {
      loadChunks,
      graphRetriever,
    });

    await retriever.search("q", {
      useReranker: false,
      profile: {
        vectorCandidates: 11,
        bm25Candidates: 17,
        graphCandidates: 7,
      },
    });

    await retriever.search("q", {
      useReranker: false,
      candidatesPerMethod: 5,
      profile: {
        vectorCandidates: 11,
        bm25Candidates: 17,
        graphCandidates: 7,
      },
    });

    await retriever.search("q", {
      useReranker: false,
      candidatesPerMethod: 0,
    });

    assert.deepEqual(vectorLimits, [11, 5]);
    assert.deepEqual(bm25Limits, [17, 5]);
    assert.deepEqual(graphLimits, [7, 5]);
  });

  it("bounds reranker pool by rerankCandidates and passes full pool for diversity backfill", async () => {
    // 4 chunks from same file (a.ts) followed by 2 chunks from distinct files (b.ts, c.ts)
    const chunks = [
      makeChunk({ id: "a1", file: "src/a.ts" }),
      makeChunk({ id: "a2", file: "src/a.ts" }),
      makeChunk({ id: "a3", file: "src/a.ts" }),
      makeChunk({ id: "b1", file: "src/b.ts" }),
      makeChunk({ id: "c1", file: "src/c.ts" }),
      makeChunk({ id: "d1", file: "src/d.ts" }),
    ];

    const vectorStore: VectorSearchStore = {
      search: async () =>
        chunks.map((chunk, i) => ({
          chunk,
          score: 1 - i * 0.1,
          source: "vector",
        })),
    };
    const bm25 = makeBM25(() => []);
    const embedder: QueryEmbedder = {
      embedChunks: async () => [[0.5]],
    };

    let receivedChunkCount = -1;
    let receivedTopK = -1;
    const reranker: ChunkReranker = {
      rerank: async (_query, pool, topK) => {
        receivedChunkCount = pool.length;
        receivedTopK = topK;
        return pool.map((chunk, idx) => ({
          chunk,
          score: 100 - idx,
          source: "reranker",
        }));
      },
    };

    const retriever = new HybridRetriever(vectorStore, bm25, embedder, {
      reranker,
    });

    const results = await retriever.search("test", {
      useGraph: false,
      topK: 3,
      profile: {
        rerankCandidates: 5,
        finalChunks: 10,
        maxChunksPerFile: 1,
      },
    });

    // Pool bounded to rerankCandidates (5), not topK (3) or total (6)
    assert.equal(receivedChunkCount, 5);
    assert.equal(receivedTopK, 5);

    // Backfilled from b1 and c1 after a2 and a3 were filtered by maxChunksPerFile=1
    assert.deepEqual(
      results.map((r) => r.chunk.id),
      ["a1", "b1", "c1"]
    );
    assert.deepEqual(
      results.map((r) => r.rank),
      [1, 2, 3]
    );
    assert.ok(results.every((r) => r.source === "hybrid"));
  });

  it("keeps candidatesPerMethod independent from profile.rerankCandidates", async () => {
    const chunks = [
      makeChunk({ id: "v1", file: "src/v1.ts" }),
      makeChunk({ id: "v2", file: "src/v2.ts" }),
      makeChunk({ id: "v3", file: "src/v3.ts" }),
      makeChunk({ id: "v4", file: "src/v4.ts" }),
    ];
    let vectorLimit = -1;
    let bm25Limit = -1;
    let rerankPoolSize = -1;

    const retriever = new HybridRetriever(
      {
        search: async (_emb, limit) => {
          vectorLimit = limit;
          return chunks.slice(0, limit).map((chunk, i) => ({
            chunk,
            score: 1 - i * 0.1,
            source: "vector",
          }));
        },
      },
      makeBM25((_q, limit) => {
        bm25Limit = limit ?? -1;
        return [];
      }),
      { embedChunks: async () => [[0.5]] },
      {
        loadChunks: async () => [],
        reranker: {
          rerank: async (_q, pool) => {
            rerankPoolSize = pool.length;
            return pool.map((chunk, idx) => ({
              chunk,
              score: 10 - idx,
              source: "reranker",
            }));
          },
        },
      }
    );

    const results = await retriever.search("test", {
      useGraph: false,
      candidatesPerMethod: 4,
      topK: 2,
      profile: {
        rerankCandidates: 3,
        finalChunks: 10,
      },
    });

    assert.equal(vectorLimit, 4);
    assert.equal(bm25Limit, 4);
    assert.equal(rerankPoolSize, 3);
    assert.equal(results.length, 2);
  });

  it("enforces contextTokenBudget while preserving first-chunk exception", async () => {
    const bigChunk = makeChunk({
      id: "big",
      file: "src/big.ts",
      content: "x".repeat(400), // 100 estimated tokens
    });
    const smallChunk = makeChunk({
      id: "small",
      file: "src/small.ts",
      content: "y".repeat(40), // 10 estimated tokens
    });

    const retriever = new HybridRetriever(
      {
        search: async () => [
          { chunk: bigChunk, score: 0.9, source: "vector" },
          { chunk: smallChunk, score: 0.8, source: "vector" },
        ],
      },
      makeBM25(() => []),
      { embedChunks: async () => [[1]] },
      {}
    );

    const results = await retriever.search("q", {
      useGraph: false,
      useReranker: false,
      profile: {
        contextTokenBudget: 20,
      },
    });

    assert.deepEqual(
      results.map((r) => r.chunk.id),
      ["big"]
    );
    assert.equal(results[0]?.rank, 1);
  });

  it("applies exact-symbol boost and sourceWeights to graph focal selection", async () => {
    const vectorChunk = makeChunk({
      id: "v1",
      file: "src/v.ts",
      name: "otherHelper",
      symbolPath: "otherHelper",
      kind: "function",
    });
    const bm25Chunk = makeChunk({
      id: "b1",
      file: "src/b.ts",
      name: "targetSymbol",
      symbolPath: "targetSymbol",
      kind: "function",
    });

    let focalIds: string[] = [];
    const graphRetriever: NeighborGraphRetriever = {
      getNeighbors: async (focalChunks) => {
        focalIds = focalChunks.map((c) => c.id);
        return [];
      },
    };

    const retriever = new HybridRetriever(
      {
        search: async () => [{ chunk: vectorChunk, score: 0.95, source: "vector" }],
      },
      makeBM25(() => [{ id: "b1", score: 1.0, match: {} }]),
      { embedChunks: async () => [[1]] },
      {
        loadChunks: async () => [bm25Chunk],
        graphRetriever,
      }
    );

    await retriever.search("targetSymbol", {
      useReranker: false,
      sourceWeights: { vector: 0.5, bm25: 2.0 },
      exactSymbolBoost: 1.0,
    });

    assert.deepEqual(focalIds, ["b1", "v1"]);
  });

  it("restores BM25 order after hydration and skips missing IDs", async () => {
    const c1 = makeChunk({ id: "c1", file: "src/1.ts" });
    const c3 = makeChunk({ id: "c3", file: "src/3.ts" });

    const retriever = new HybridRetriever(
      { search: async () => [] },
      makeBM25(() => [
        { id: "c1", score: 10, match: {} },
        { id: "missing", score: 8, match: {} },
        { id: "c3", score: 5, match: {} },
      ]),
      { embedChunks: async () => [[1]] },
      {
        // Intentionally return in reverse order and omit "missing"
        loadChunks: async () => [c3, c1],
      }
    );

    const results = await retriever.search("query", {
      useGraph: false,
      useReranker: false,
    });

    assert.deepEqual(
      results.map((r) => r.chunk.id),
      ["c1", "c3"]
    );
    assert.deepEqual(
      results.map((r) => r.rank),
      [1, 2]
    );
  });

  it("handles empty sources and topK: 0 without invoking reranker", async () => {
    const failingReranker: ChunkReranker = {
      rerank: async () => {
        throw new Error("reranker should not run when topK is 0 or fused results are empty");
      },
    };
    const retriever = new HybridRetriever(
      { search: async () => [] },
      makeBM25(() => []),
      { embedChunks: async () => [[1]] },
      {
        loadChunks: async () => [],
        reranker: failingReranker,
      }
    );

    assert.deepEqual(await retriever.search("empty"), []);
    assert.deepEqual(await retriever.search("zero", { topK: 0 }), []);

    const nonEmptyRetriever = new HybridRetriever(
      {
        search: async () => [
          { chunk: makeChunk({ id: "nonempty-1" }), score: 0.9, source: "vector" },
        ],
      },
      makeBM25(() => []),
      { embedChunks: async () => [[1]] },
      {
        loadChunks: async () => [],
        reranker: failingReranker,
      }
    );
    assert.deepEqual(
      await nonEmptyRetriever.search("zero-nonempty", { useGraph: false, topK: 0 }),
      []
    );
  });

  it("validates config before calling any retrieval source", async () => {
    let vectorCalled = false;
    let bm25Called = false;

    const retriever = new HybridRetriever(
      {
        search: async () => {
          vectorCalled = true;
          return [];
        },
      },
      makeBM25(() => {
        bm25Called = true;
        return [];
      }),
      {
        embedChunks: async () => {
          vectorCalled = true;
          return [[1]];
        },
      },
      {}
    );

    await assert.rejects(() => retriever.search("q", { rrfK: -1 }), /rrfK/);
    await assert.rejects(() => retriever.search("q", { topK: 1.5 }), /topK/);
    await assert.rejects(
      () => retriever.search("q", { candidatesPerMethod: -2 }),
      /candidatesPerMethod/
    );
    await assert.rejects(
      () => retriever.search("q", { profile: { contextTokenBudget: Number.NaN } }),
      /profile\.contextTokenBudget/
    );

    assert.equal(vectorCalled, false);
    assert.equal(bm25Called, false);
  });
});

describe("planned retrieval", () => {
  it("reranks unique candidates once and applies file limits after expansion", async () => {
    const original = makeChunk({ id: "original", file: "src/a.ts" });
    const expanded = makeChunk({ id: "expanded", file: "src/a.ts" });
    const other = makeChunk({ id: "other", file: "src/b.ts" });
    const chunks = [original, expanded, other];
    const searches: string[] = [];
    const calls: Array<{ query: string; ids: string[] }> = [];
    const retriever = new HybridRetriever(
      { search: async () => [] },
      makeBM25(query => {
        searches.push(query);
        const matches = query === "query" ? [original, other] : [expanded, original];
        return matches.map(chunk => ({ id: chunk.id, score: 1, match: {} }));
      }),
      { embedChunks: async () => [] },
      {
        loadChunks: async ids => chunks.filter(chunk => ids.includes(chunk.id)),
        reranker: {
          rerank: async (query, candidates) => {
            calls.push({ query, ids: candidates.map(chunk => chunk.id).sort() });
            return [expanded, original, other].map((chunk, i) => ({ chunk, score: 3 - i, source: "reranker" }));
          },
        },
      },
    );

    const planner = new QueryPlanner(async () => [" query ", "variant", " variant ", ""]);
    const results = await plannedHybridSearch(" query ", retriever, planner, {
      topK: 2,
      useGraph: false,
      profile: { maxChunksPerFile: 1 },
    });
    assert.deepEqual(searches, ["query", "variant"]);
    assert.deepEqual(calls, [{ query: "query", ids: ["expanded", "original", "other"] }]);
    assert.deepEqual(results.map(result => [result.chunk.id, result.rank]), [["expanded", 1], ["other", 2]]);
  });

  it("keeps fused ranking when reranking fails or yields an invalid score", async () => {
    const chunk = makeChunk({ id: "candidate" });
    for (const invalid of [false, true]) {
      const retriever = new HybridRetriever(
        { search: async () => [{ chunk, score: 1, source: "vector" }] },
        makeBM25(() => []),
        { embedChunks: async () => [[1]] },
        {
          reranker: {
            rerank: async () => {
              if (!invalid) throw new Error("model offline");
              return [{ chunk, score: NaN, source: "reranker" }];
            },
          },
        },
      );
      const planner = new QueryPlanner(async () => { throw new Error("expansion offline"); });
      const expected = await retriever.search("original", { useGraph: false, useReranker: false });
      assert.deepEqual(await plannedHybridSearch("original", retriever, planner, { useGraph: false }), expected);
      assert.deepEqual(await retriever.search("   "), []);
    }
  });

  it("scores both sides of each query and chunk pair", async t => {
    const chunks = [makeChunk({ id: "low" }), makeChunk({ id: "high" })];
    const inputs: Array<{ queries: string[]; passages: string[] }> = [];
    t.mock.method(AutoTokenizer, "from_pretrained", async () => (
      queries: string[], options: { text_pair: string[] },
    ) => {
      inputs.push({ queries, passages: options.text_pair });
      return { input_ids: [1, 2] };
    });
    t.mock.method(AutoModelForSequenceClassification, "from_pretrained", async () => async () => ({
      logits: { tolist: () => [[-2], [3]] },
    }));

    const results = await new CrossEncoderReranker().rerank("find", chunks, 2);
    assert.deepEqual(inputs, [{
      queries: ["find", "find"],
      passages: chunks.map(chunk => `${chunk.file} :: ${chunk.symbolPath}\n${chunk.content}`),
    }]);
    assert.deepEqual(results.map(result => [result.chunk.id, result.score]), [["high", 1 / (1 + Math.exp(-3))], ["low", 1 / (1 + Math.exp(2))]]);
  });

  it("diversifies candidates per file before reranking so one file cannot crowd out rerankCandidates", async () => {
    const cssChunks = Array.from({ length: 6 }, (_, i) =>
      makeChunk({ id: `css-${i}`, file: "Client/src/index.css", symbolPath: `index.css:w${i}` })
    );
    const homeChunk = makeChunk({ id: "home", file: "Client/src/pages/Home.tsx", symbolPath: "Home" });
    const rerankedIds: string[] = [];

    const retriever = new HybridRetriever(
      {
        search: async () => [
          ...cssChunks.map((chunk, i) => ({ chunk, score: 0.99 - i * 0.01, source: "vector" as const })),
          { chunk: homeChunk, score: 0.5, source: "vector" as const },
        ],
      },
      makeBM25(() => []),
      { embedChunks: async () => [[1]] },
      {
        reranker: {
          rerank: async (_q, chunks) => {
            rerankedIds.push(...chunks.map((c) => c.id));
            return chunks.map((chunk, i) => ({ chunk, score: chunks.length - i, source: "reranker" as const }));
          },
        },
      }
    );

    const results = await retriever.search("update home styles", {
      useGraph: false,
      profile: { rerankCandidates: 4, maxRerankChunksPerFile: 2, maxChunksPerFile: 2, finalChunks: 4 },
    });

    assert.equal(rerankedIds.filter((id) => id.startsWith("css-")).length, 2);
    assert.ok(rerankedIds.includes("home"));
    assert.ok(results.some((r) => r.chunk.id === "home"));
  });

  it("boosts matching page/entry paths such as front_page -> Home.tsx", async () => {
    const signin = makeChunk({ id: "signin", file: "Client/src/pages/Signin.tsx", symbolPath: "Signin" });
    const indexCss = makeChunk({ id: "css", file: "Client/src/index.css", symbolPath: "index.css:w0" });
    const home = makeChunk({ id: "home", file: "Client/src/pages/Home.tsx", symbolPath: "Home" });

    const retriever = new HybridRetriever(
      {
        search: async () => [
          { chunk: indexCss, score: 0.95, source: "vector" as const },
          { chunk: signin, score: 0.92, source: "vector" as const },
          { chunk: home, score: 0.85, source: "vector" as const },
        ],
      },
      makeBM25(() => []),
      { embedChunks: async () => [[1]] },
    );

    const results = await retriever.search("Convert the front_page in hindi", {
      useGraph: false,
      useReranker: false,
    });

    assert.equal(results[0]!.chunk.id, "home");
  });
});
