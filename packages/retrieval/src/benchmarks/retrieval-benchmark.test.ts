import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runRetrievalBenchmark } from "./retrieval-benchmark";
import type { EvaluationReport } from "../search/evaluator";

const FLOAT_TOLERANCE = 1e-9;

function assertClose(actual: number, expected: number, label: string): void {
  assert.ok(
    Math.abs(actual - expected) <= FLOAT_TOLERANCE,
    `${label}: expected ${expected} (+/- ${FLOAT_TOLERANCE}), got ${actual}`
  );
}

function assertPinnedReport(
  report: EvaluationReport,
  expected: {
    recallAt1: number;
    recallAt5: number;
    recallAt10: number;
    mrr: number;
  },
  name: string
): void {
  assert.equal(report.queryCount, 14, `${name} queryCount`);
  assert.deepEqual(report.ks, [1, 5, 10], `${name} ks`);
  assert.equal(report.retrievalLimit, 10, `${name} retrievalLimit`);
  assert.equal(report.perQuery.length, 14, `${name} perQuery length`);

  assertClose(report.recallAtK[1] ?? NaN, expected.recallAt1, `${name} Recall@1`);
  assertClose(report.recallAtK[5] ?? NaN, expected.recallAt5, `${name} Recall@5`);
  assertClose(report.recallAtK[10] ?? NaN, expected.recallAt10, `${name} Recall@10`);
  assertClose(report.mrr, expected.mrr, `${name} MRR`);
}

describe("runRetrievalBenchmark", () => {
  it("reports expected metadata and pinned baseline metrics", async () => {
    const result = await runRetrievalBenchmark();

    assert.deepEqual(result.metadata, {
      corpusSize: 36,
      queryCount: 14,
      ks: [1, 5, 10],
      retrievalLimit: 10,
    });

    assertPinnedReport(
      result.reports.bm25,
      {
        recallAt1: 0.5357142857142857,
        recallAt5: 0.8214285714285714,
        recallAt10: 0.8928571428571429,
        mrr: 0.810204081632653,
      },
      "bm25"
    );

    assertPinnedReport(
      result.reports.vector,
      {
        recallAt1: 0.39285714285714285,
        recallAt5: 0.9285714285714286,
        recallAt10: 1,
        mrr: 0.7142857142857143,
      },
      "vector"
    );

    assertPinnedReport(
      result.reports.hybridLegacy,
      {
        recallAt1: 0.4642857142857143,
        recallAt5: 0.8928571428571429,
        recallAt10: 0.9285714285714286,
        mrr: 0.7857142857142857,
      },
      "hybridLegacy"
    );

    assertPinnedReport(
      result.reports.hybridBoosted,
      {
        recallAt1: 0.6071428571428571,
        recallAt5: 0.8928571428571429,
        recallAt10: 0.9285714285714286,
        mrr: 0.869047619047619,
      },
      "hybridBoosted"
    );
  });

  it("is deterministic across repeated runs", async () => {
    const first = await runRetrievalBenchmark();
    const second = await runRetrievalBenchmark();

    assert.deepEqual(first, second);
  });

  it("evaluates tuning grid and synthetic rerank pool experiments", async () => {
    const result = await runRetrievalBenchmark();

    assert.equal(result.tuningGrid.length, 4);
    const expectedGridConfigs = [
      { rrfK: 10, bm25Weight: 1 },
      { rrfK: 10, bm25Weight: 2 },
      { rrfK: 60, bm25Weight: 1 },
      { rrfK: 60, bm25Weight: 2 },
    ];
    assert.deepEqual(
      result.tuningGrid.map((entry) => ({
        rrfK: entry.rrfK,
        bm25Weight: entry.bm25Weight,
      })),
      expectedGridConfigs
    );

    for (const entry of result.tuningGrid) {
      assert.equal(entry.vectorWeight, 1);
      assert.equal(entry.exactSymbolBoost, 0.5);
      assert.equal(entry.report.queryCount, 14);
      assert.deepEqual(entry.report.ks, [1, 5, 10]);
      assert.ok(entry.report.mrr > 0 && entry.report.mrr <= 1);
      for (const k of [1, 5, 10]) {
        const recall = entry.report.recallAtK[k] ?? -1;
        assert.ok(recall >= 0 && recall <= 1);
      }
    }

    assert.equal(result.syntheticRerankPools.length, 3);
    assert.deepEqual(
      result.syntheticRerankPools.map((entry) => entry.rerankCandidates),
      [10, 20, 50]
    );

    for (const entry of result.syntheticRerankPools) {
      assert.equal(entry.synthetic, true);
      assert.ok(
        entry.candidateRecallCoverage >= 0 && entry.candidateRecallCoverage <= 1,
        `candidateRecallCoverage out of bounds: ${entry.candidateRecallCoverage}`
      );
      assertClose(entry.candidateRecallCoverage, 1, `pool=${entry.rerankCandidates} coverage`);
      assert.equal(entry.report.queryCount, 14);
      assert.deepEqual(entry.report.ks, [1, 5, 10]);
      assert.ok(entry.report.mrr > 0 && entry.report.mrr <= 1);
    }
  });
});
