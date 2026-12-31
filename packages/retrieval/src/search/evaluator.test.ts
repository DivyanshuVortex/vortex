import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  adaptRetrievalResultsRetriever,
  createBM25EvaluationRetriever,
  createHybridEvaluationRetriever,
  evaluateRetriever,
  type EvaluationQuery,
  type EvaluationRetriever,
} from "./evaluator";
import type { Chunk } from "../types";
import type { RetrievalResult } from "../types";

function makeRetriever(resultsByQuery: Record<string, readonly string[]>): EvaluationRetriever {
  return {
    async retrieve(query: string): Promise<readonly string[]> {
      return resultsByQuery[query] ?? [];
    },
  };
}

function makeChunk(id: string): Chunk {
  return {
    id,
    file: "src/example.ts",
    name: id,
    symbolPath: id,
    kind: "function",
    startLine: 1,
    endLine: 5,
    content: `function ${id}() {}`,
    language: "typescript",
    isExported: true,
    isAsync: false,
    dependencies: [],
    hash: `hash-${id}`,
  };
}

describe("evaluateRetriever", () => {
  it("computes multi-relevance Recall@K and MRR accurately", async () => {
    const retriever = makeRetriever({
      "q-multi": ["r1", "x1", "x2", "r2", "x3", "r3"],
      "q-two": ["x1", "r4", "x2"],
    });

    const queries: EvaluationQuery[] = [
      { id: "q1", query: "q-multi", relevantIds: ["r1", "r2", "r3"] },
      { id: "q2", query: "q-two", relevantIds: ["r4", "r5"] },
    ];

    const report = await evaluateRetriever(retriever, queries, {
      ks: [5, 1, 5],
      retrievalLimit: 5,
    });

    assert.deepEqual(report.ks, [1, 5]);
    assert.equal(report.retrievalLimit, 5);
    assert.equal(report.queryCount, 2);

    // q1: retrieved truncated to 5 -> ["r1", "x1", "x2", "r2", "x3"]
    // Recall@1 = 1/3, Recall@5 = 2/3, RR = 1/1 = 1
    assert.equal(report.perQuery[0]?.relevantCount, 3);
    assert.equal(report.perQuery[0]?.recallAtK[1], 1 / 3);
    assert.equal(report.perQuery[0]?.recallAtK[5], 2 / 3);
    assert.equal(report.perQuery[0]?.reciprocalRank, 1);

    // q2: retrieved -> ["x1", "r4", "x2"]
    // Recall@1 = 0/2 = 0, Recall@5 = 1/2 = 0.5, RR = 1/2 = 0.5
    assert.equal(report.perQuery[1]?.relevantCount, 2);
    assert.equal(report.perQuery[1]?.recallAtK[1], 0);
    assert.equal(report.perQuery[1]?.recallAtK[5], 0.5);
    assert.equal(report.perQuery[1]?.reciprocalRank, 0.5);

    // Macro averages
    assert.equal(report.recallAtK[1], (1 / 3 + 0) / 2);
    assert.equal(report.recallAtK[5], (2 / 3 + 0.5) / 2);
    assert.equal(report.mrr, (1 + 0.5) / 2);
  });

  it("deduplicates retrieved IDs preserving first occurrence before K-slicing and RR", async () => {
    const retriever = makeRetriever({
      "dup-query": ["x1", "x1", "r1", "x1", "r2", "r2"],
    });

    const queries: EvaluationQuery[] = [
      { id: "q1", query: "dup-query", relevantIds: ["r1", "r2", "r2"] },
    ];

    const report = await evaluateRetriever(retriever, queries, {
      ks: [1, 2, 3],
      retrievalLimit: 3,
    });

    // Deduped -> ["x1", "r1", "r2"], truncated to 3 -> ["x1", "r1", "r2"]
    assert.deepEqual(report.perQuery[0]?.retrievedIds, ["x1", "r1", "r2"]);
    assert.equal(report.perQuery[0]?.relevantCount, 2);
    assert.equal(report.perQuery[0]?.recallAtK[1], 0);
    assert.equal(report.perQuery[0]?.recallAtK[2], 0.5);
    assert.equal(report.perQuery[0]?.recallAtK[3], 1);
    assert.equal(report.perQuery[0]?.reciprocalRank, 0.5);
  });

  it("handles short result lists, missing hits, and matches beyond retrievalLimit", async () => {
    const retriever = makeRetriever({
      short: ["r1"],
      miss: ["x1", "x2"],
      beyond: ["x1", "x2", "r1"],
    });

    const queries: EvaluationQuery[] = [
      { id: "q-short", query: "short", relevantIds: ["r1", "r2"] },
      { id: "q-miss", query: "miss", relevantIds: ["r1"] },
      { id: "q-beyond", query: "beyond", relevantIds: ["r1"] },
    ];

    const report = await evaluateRetriever(retriever, queries, {
      ks: [1, 2],
      retrievalLimit: 2,
    });

    assert.deepEqual(report.perQuery[0]?.retrievedIds, ["r1"]);
    assert.equal(report.perQuery[0]?.recallAtK[1], 0.5);
    assert.equal(report.perQuery[0]?.recallAtK[2], 0.5);
    assert.equal(report.perQuery[0]?.reciprocalRank, 1);

    assert.equal(report.perQuery[1]?.recallAtK[1], 0);
    assert.equal(report.perQuery[1]?.recallAtK[2], 0);
    assert.equal(report.perQuery[1]?.reciprocalRank, 0);

    // "r1" is at index 2 (beyond retrievalLimit=2), so it must not count
    assert.deepEqual(report.perQuery[2]?.retrievedIds, ["x1", "x2"]);
    assert.equal(report.perQuery[2]?.recallAtK[1], 0);
    assert.equal(report.perQuery[2]?.recallAtK[2], 0);
    assert.equal(report.perQuery[2]?.reciprocalRank, 0);
  });

  it("returns zero aggregates for an empty queries array", async () => {
    const retriever = makeRetriever({});
    const report = await evaluateRetriever(retriever, []);

    assert.equal(report.queryCount, 0);
    assert.deepEqual(report.ks, [1, 5, 10]);
    assert.equal(report.retrievalLimit, 10);
    assert.deepEqual(report.recallAtK, { 1: 0, 5: 0, 10: 0 });
    assert.equal(report.mrr, 0);
    assert.deepEqual(report.perQuery, []);
  });

  it("validates options and queries", async () => {
    const retriever = makeRetriever({});

    await assert.rejects(
      () => evaluateRetriever(retriever, [], { ks: [] }),
      /non-empty/
    );
    await assert.rejects(
      () => evaluateRetriever(retriever, [], { ks: [0, 5] }),
      /positive integer/
    );
    await assert.rejects(
      () => evaluateRetriever(retriever, [], { ks: [1.5] }),
      /positive integer/
    );
    await assert.rejects(
      () => evaluateRetriever(retriever, [], { ks: [1, 5], retrievalLimit: 4 }),
      /retrievalLimit/
    );
    await assert.rejects(
      () => evaluateRetriever(retriever, [], { ks: [1], retrievalLimit: 1.5 }),
      /retrievalLimit/
    );
    await assert.rejects(
      () =>
        evaluateRetriever(retriever, [
          { id: "q1", query: "a", relevantIds: [] },
        ]),
      /at least one relevant ID/
    );
    await assert.rejects(
      () =>
        evaluateRetriever(retriever, [
          { id: "q1", query: "a", relevantIds: ["r1"] },
          { id: "q1", query: "b", relevantIds: ["r2"] },
        ]),
      /Duplicate evaluation query id/
    );
  });

  it("propagates retriever failures with query context", async () => {
    const failingRetriever: EvaluationRetriever = {
      async retrieve(): Promise<readonly string[]> {
        throw new Error("boom");
      },
    };

    await assert.rejects(
      () =>
        evaluateRetriever(failingRetriever, [
          { id: "q-err", query: "findAuth", relevantIds: ["r1"] },
        ]),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /q-err/);
        assert.match(err.message, /findAuth/);
        assert.match(err.message, /boom/);
        return true;
      }
    );
  });
});

describe("evaluation retriever adapters", () => {
  it("adapts RetrievalResult[] via adaptRetrievalResultsRetriever", async () => {
    const results: RetrievalResult[] = [
      { chunk: makeChunk("c1"), score: 0.9, source: "vector", rank: 1 },
      { chunk: makeChunk("c2"), score: 0.8, source: "bm25", rank: 2 },
    ];

    let capturedLimit = 0;
    const retriever = adaptRetrievalResultsRetriever(async (_query, limit) => {
      capturedLimit = limit;
      return results;
    });

    const ids = await retriever.retrieve("test query", 7);
    assert.equal(capturedLimit, 7);
    assert.deepEqual(ids, ["c1", "c2"]);
  });

  it("adapts BM25Index.search via createBM25EvaluationRetriever", async () => {
    let capturedQuery = "";
    let capturedLimit = 0;
    const fakeIndex = {
      search(query: string, limit: number = 20) {
        capturedQuery = query;
        capturedLimit = limit;
        return [
          { id: "b1", score: 2.5, match: {} },
          { id: "b2", score: 1.2, match: {} },
        ];
      },
    };

    const retriever = createBM25EvaluationRetriever(fakeIndex);
    const ids = await retriever.retrieve("calculateMaxOffset", 5);

    assert.equal(capturedQuery, "calculateMaxOffset");
    assert.equal(capturedLimit, 5);
    assert.deepEqual(ids, ["b1", "b2"]);
  });

  it("adapts HybridRetriever.search via createHybridEvaluationRetriever", async () => {
    let capturedTopK: number | undefined;
    let capturedUseGraph: boolean | undefined;
    const fakeHybrid = {
      async search(_query: string, config?: { topK?: number; useGraph?: boolean }): Promise<RetrievalResult[]> {
        capturedTopK = config?.topK;
        capturedUseGraph = config?.useGraph;
        return [{ chunk: makeChunk("h1"), score: 1, source: "hybrid", rank: 1 }];
      },
    };

    const retriever = createHybridEvaluationRetriever(fakeHybrid, { useGraph: false });
    const ids = await retriever.retrieve("hybrid query", 12);

    assert.equal(capturedTopK, 12);
    assert.equal(capturedUseGraph, false);
    assert.deepEqual(ids, ["h1"]);
  });
});
