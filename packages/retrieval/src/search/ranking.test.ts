import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Chunk, ChunkKind } from "../types";
import {
  fuseRankedResults,
  validateRankingOptions,
  type FusionSource,
} from "./ranking";
import type { ScoredChunk } from "../types";

function makeChunk(
  id: string,
  overrides: Partial<Chunk> = {},
): Chunk {
  return {
    id,
    file: `/repo/${id}.ts`,
    language: "typescript",
    name: id,
    symbolPath: id,
    kind: "function",
    isExported: true,
    isAsync: false,
    dependencies: [],
    startLine: 1,
    endLine: 10,
    hash: "hash",
    content: `export function ${id}() {}`,
    ...overrides,
  };
}

function makeScored(
  id: string,
  source: FusionSource,
  score = 1,
  overrides: Partial<Chunk> = {},
): ScoredChunk {
  return {
    chunk: makeChunk(id, overrides),
    score,
    source,
  };
}

function emptyLists(): Record<FusionSource, ScoredChunk[]> {
  return {
    vector: [],
    bm25: [],
    graph: [],
  };
}

describe("validateRankingOptions", () => {
  it("applies default values when options are omitted", () => {
    assert.deepEqual(validateRankingOptions(), {
      rrfK: 60,
      sourceWeights: {
        vector: 1,
        bm25: 1,
        graph: 1,
      },
      exactSymbolBoost: 0.5,
    });
  });

  it("rejects negative, NaN, and Infinity values for rrfK, weights, and exactSymbolBoost", () => {
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.throws(() => validateRankingOptions({ rrfK: bad }), /rrfK/);
      assert.throws(
        () => validateRankingOptions({ exactSymbolBoost: bad }),
        /exactSymbolBoost/,
      );
      assert.throws(
        () => validateRankingOptions({ sourceWeights: { vector: bad } }),
        /sourceWeights\.vector/,
      );
      assert.throws(
        () => validateRankingOptions({ sourceWeights: { bm25: bad } }),
        /sourceWeights\.bm25/,
      );
      assert.throws(
        () => validateRankingOptions({ sourceWeights: { graph: bad } }),
        /sourceWeights\.graph/,
      );
    }
  });
});

describe("fuseRankedResults", () => {
  it("computes exact weighted RRF scores across sources", () => {
    const lists = emptyLists();
    lists.vector = [
      makeScored("a", "vector", 0.9),
      makeScored("b", "vector", 0.8),
    ];
    lists.bm25 = [
      makeScored("b", "bm25", 10),
      makeScored("c", "bm25", 5),
    ];
    lists.graph = [makeScored("a", "graph", 0.5)];

    const results = fuseRankedResults(lists, "unrelated query", 10, {
      rrfK: 60,
      sourceWeights: { vector: 2, bm25: 1, graph: 0.5 },
      exactSymbolBoost: 0,
    });

    assert.equal(results.length, 3);
    assert.deepEqual(
      results.map((r) => ({ id: r.chunk.id, source: r.source, rank: r.rank })),
      [
        { id: "b", source: "hybrid", rank: 1 },
        { id: "a", source: "hybrid", rank: 2 },
        { id: "c", source: "hybrid", rank: 3 },
      ],
    );

    const expectedB = 2 / (60 + 2) + 1 / (60 + 1);
    const expectedA = 2 / (60 + 1) + 0.5 / (60 + 1);
    const expectedC = 1 / (60 + 2);

    assert.ok(Math.abs(results[0]!.score - expectedB) < 1e-12);
    assert.ok(Math.abs(results[1]!.score - expectedA) < 1e-12);
    assert.ok(Math.abs(results[2]!.score - expectedC) < 1e-12);
  });

  it("reverses ranking between vector and bm25 when source weights change", () => {
    const lists = emptyLists();
    lists.vector = [makeScored("vecTop", "vector"), makeScored("bmTop", "vector")];
    lists.bm25 = [makeScored("bmTop", "bm25"), makeScored("vecTop", "bm25")];

    const vectorFavored = fuseRankedResults(lists, "query", 2, {
      sourceWeights: { vector: 3, bm25: 1 },
    });
    assert.deepEqual(
      vectorFavored.map((r) => r.chunk.id),
      ["vecTop", "bmTop"],
    );

    const bm25Favored = fuseRankedResults(lists, "query", 2, {
      sourceWeights: { vector: 1, bm25: 3 },
    });
    assert.deepEqual(
      bm25Favored.map((r) => r.chunk.id),
      ["bmTop", "vecTop"],
    );
  });

  it("excludes zero-weight sources completely", () => {
    const lists = emptyLists();
    lists.vector = [makeScored("onlyVector", "vector")];
    lists.bm25 = [makeScored("fromBm25", "bm25")];
    lists.graph = [makeScored("onlyGraph", "graph")];

    const results = fuseRankedResults(lists, "query", 10, {
      sourceWeights: { vector: 0, bm25: 1, graph: 0 },
    });

    assert.deepEqual(
      results.map((r) => r.chunk.id),
      ["fromBm25"],
    );
  });

  it("deduplicates duplicate chunk IDs within a single source list preserving first occurrence", () => {
    const lists = emptyLists();
    lists.vector = [
      makeScored("dup", "vector", 0.9),
      makeScored("dup", "vector", 0.8),
      makeScored("second", "vector", 0.7),
    ];

    const results = fuseRankedResults(lists, "query", 10, {
      rrfK: 60,
      exactSymbolBoost: 0,
    });

    assert.equal(results.length, 2);
    assert.equal(results[0]!.chunk.id, "dup");
    assert.equal(results[1]!.chunk.id, "second");
    // "second" should get rank 2 (1/(60+2)), not rank 3
    assert.ok(Math.abs(results[0]!.score - 1 / 61) < 1e-12);
    assert.ok(Math.abs(results[1]!.score - 1 / 62) < 1e-12);
  });

  it("breaks score ties deterministically by ordinal chunk.id", () => {
    const lists = emptyLists();
    lists.vector = [makeScored("b-id", "vector")];
    lists.bm25 = [makeScored("a-id", "bm25")];
    lists.graph = [makeScored("A-id", "graph")];

    const results = fuseRankedResults(lists, "query", 10);

    // Ordinal UTF-16 order: "A-id" < "a-id" < "b-id"
    assert.deepEqual(
      results.map((r) => r.chunk.id),
      ["A-id", "a-id", "b-id"],
    );
  });

  it("boosts definition chunk kinds and does not boost non-definition kinds", () => {
    const definitionKinds: ChunkKind[] = [
      "function",
      "class",
      "method",
      "interface",
      "type",
      "enum",
    ];
    const nonDefinitionKinds: ChunkKind[] = [
      "variable",
      "block",
      "module",
      "import",
    ];

    for (const kind of definitionKinds) {
      const lists = emptyLists();
      lists.vector = [
        makeScored("target", "vector", 1, {
          name: "TargetSymbol",
          symbolPath: "TargetSymbol",
          kind,
        }),
      ];

      const [res] = fuseRankedResults(lists, "TargetSymbol", 1, {
        rrfK: 60,
        exactSymbolBoost: 0.5,
      });
      assert.ok(
        Math.abs(res!.score - (1 / 61) * 1.5) < 1e-12,
        `expected boost for definition kind ${kind}`,
      );
    }

    for (const kind of nonDefinitionKinds) {
      const lists = emptyLists();
      lists.vector = [
        makeScored("target", "vector", 1, {
          name: "TargetSymbol",
          symbolPath: "TargetSymbol",
          kind,
        }),
      ];

      const [res] = fuseRankedResults(lists, "TargetSymbol", 1, {
        rrfK: 60,
        exactSymbolBoost: 0.5,
      });
      assert.ok(
        Math.abs(res!.score - 1 / 61) < 1e-12,
        `expected no boost for non-definition kind ${kind}`,
      );
    }
  });

  it("disables exact-symbol boost when exactSymbolBoost is 0", () => {
    const lists = emptyLists();
    lists.vector = [
      makeScored("fn", "vector", 1, {
        name: "myFunc",
        symbolPath: "myFunc",
        kind: "function",
      }),
    ];

    const [res] = fuseRankedResults(lists, "myFunc", 1, {
      rrfK: 60,
      exactSymbolBoost: 0,
    });
    assert.ok(Math.abs(res!.score - 1 / 61) < 1e-12);
  });

  it("matches qualified symbols (Class.method, ns::fn) and strips surrounding punctuation", () => {
    const lists = emptyLists();
    lists.vector = [
      makeScored("m", "vector", 1, {
        name: "method",
        symbolPath: "Class.method",
        kind: "method",
      }),
      makeScored("ns", "vector", 0.9, {
        name: "fn",
        symbolPath: "ns::fn",
        kind: "function",
      }),
      makeScored("calc", "vector", 0.8, {
        name: "calculateMaxOffset",
        symbolPath: "calculateMaxOffset",
        kind: "function",
      }),
    ];

    const results = fuseRankedResults(
      lists,
      'Call Class.method, ns::fn; and "calculateMaxOffset()"!',
      10,
      { rrfK: 60, exactSymbolBoost: 0.5 },
    );

    assert.ok(Math.abs(results[0]!.score - (1 / 61) * 1.5) < 1e-12);
    assert.ok(Math.abs(results[1]!.score - (1 / 62) * 1.5) < 1e-12);
    assert.ok(Math.abs(results[2]!.score - (1 / 63) * 1.5) < 1e-12);
  });

  it("does not boost on substring or case-mismatched symbols", () => {
    const lists = emptyLists();
    lists.vector = [
      makeScored("sub", "vector", 1, {
        name: "calculateMaxOffsetHelper",
        symbolPath: "calculateMaxOffsetHelper",
        kind: "function",
      }),
      makeScored("case", "vector", 0.9, {
        name: "calculatemaxoffset",
        symbolPath: "calculatemaxoffset",
        kind: "function",
      }),
    ];

    const results = fuseRankedResults(lists, "calculateMaxOffset", 10, {
      rrfK: 60,
      exactSymbolBoost: 0.5,
    });

    assert.ok(Math.abs(results[0]!.score - 1 / 61) < 1e-12);
    assert.ok(Math.abs(results[1]!.score - 1 / 62) < 1e-12);
  });

  it("does not boost when query identifier lacks token boundaries (e.g. 123targetFn, étargetFn)", () => {
    for (const query of ["123targetFn", "étargetFn"]) {
      const lists = emptyLists();
      lists.vector = [
        makeScored("target", "vector", 1, {
          name: "targetFn",
          symbolPath: "targetFn",
          kind: "function",
        }),
      ];

      const [res] = fuseRankedResults(lists, query, 10, {
        rrfK: 60,
        exactSymbolBoost: 0.5,
      });

      assert.ok(
        Math.abs(res!.score - 1 / 61) < 1e-12,
        `expected no boost for query ${query}`,
      );
    }
  });

  it("applies exact-symbol boost before limit truncation", () => {
    const lists = emptyLists();
    // With rrfK=0: rank 1 -> 1/1 = 1.0, rank 2 -> 1/2 = 0.5, rank 3 -> 1/3 * 2.5 = 0.8333...
    // Rank 3 is boosted above rank 2 and enters top 2.
    lists.vector = [
      makeScored("first", "vector", 1, { name: "otherOne", symbolPath: "otherOne" }),
      makeScored("second", "vector", 0.9, { name: "otherTwo", symbolPath: "otherTwo" }),
      makeScored("third", "vector", 0.8, {
        name: "targetFn",
        symbolPath: "targetFn",
        kind: "function",
      }),
    ];

    const results = fuseRankedResults(lists, "targetFn", 2, {
      rrfK: 0,
      exactSymbolBoost: 1.5,
    });

    assert.deepEqual(
      results.map((r) => r.chunk.id),
      ["first", "third"],
    );
    assert.deepEqual(
      results.map((r) => r.rank),
      [1, 2],
    );
  });

  it("validates options and limit, and returns [] when limit === 0", () => {
    const lists = emptyLists();
    lists.vector = [makeScored("a", "vector")];

    assert.deepEqual(fuseRankedResults(lists, "a", 0), []);

    assert.throws(
      () => fuseRankedResults(lists, "a", 0, { rrfK: -1 }),
      /rrfK/,
    );
    assert.throws(
      () => fuseRankedResults(lists, "a", -1),
      /limit/,
    );
    assert.throws(
      () => fuseRankedResults(lists, "a", 1.5),
      /limit/,
    );
    assert.throws(
      () => fuseRankedResults(lists, "a", Number.NaN),
      /limit/,
    );
    assert.throws(
      () => fuseRankedResults(lists, "a", Number.POSITIVE_INFINITY),
      /limit/,
    );
  });

  it("applies pathBoost when query tokens or UI entry aliases match chunk file paths", () => {
    const lists = emptyLists();
    lists.vector = [
      makeScored("css", "vector", 0.95, { file: "Client/src/index.css", symbolPath: "index.css:w0" }),
      makeScored("signin", "vector", 0.92, { file: "Client/src/pages/Signin.tsx", symbolPath: "Signin" }),
      makeScored("home", "vector", 0.88, { file: "Client/src/pages/Home.tsx", symbolPath: "Home" }),
    ];

    const results = fuseRankedResults(lists, "Convert the front_page in hindi", 10, {
      pathBoost: 0.4,
    });

    assert.equal(results[0]!.chunk.id, "home");
  });
});
