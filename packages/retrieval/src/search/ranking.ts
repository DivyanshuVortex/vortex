import type { Chunk, ChunkKind } from "../types";
import { RetrievalResult, ScoredChunk } from "../types";

export type FusionSource = "vector" | "bm25" | "graph";

export interface RankingOptions {
  rrfK?: number;
  sourceWeights?: Partial<Record<FusionSource, number>>;
  exactSymbolBoost?: number;
}

export interface ResolvedRankingOptions {
  rrfK: number;
  sourceWeights: Record<FusionSource, number>;
  exactSymbolBoost: number;
}

const FUSION_SOURCES: readonly FusionSource[] = ["vector", "bm25", "graph"];

const DEFAULT_RRF_K = 60;
const DEFAULT_SOURCE_WEIGHT = 1;
const DEFAULT_EXACT_SYMBOL_BOOST = 0.5;

const DEFINITION_CHUNK_KINDS: ReadonlySet<ChunkKind> = new Set<ChunkKind>([
  "function",
  "class",
  "method",
  "interface",
  "type",
  "enum",
]);

const IDENTIFIER_OR_PATH_PATTERN =
  /(?<![\p{L}\p{N}_$])[A-Za-z_$][A-Za-z0-9_$]*(?:(?:\.|::)[A-Za-z_$][A-Za-z0-9_$]*)*(?![\p{L}\p{N}_$])/gu;

function assertFiniteNonNegative(value: number, name: string): void {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a finite non-negative number, received ${String(value)}`);
  }
}

/**
 * Validate and normalize ranking options with defaults.
 */
export function validateRankingOptions(
  options?: RankingOptions,
): ResolvedRankingOptions {
  const rrfK = options?.rrfK ?? DEFAULT_RRF_K;
  assertFiniteNonNegative(rrfK, "rrfK");

  const exactSymbolBoost =
    options?.exactSymbolBoost ?? DEFAULT_EXACT_SYMBOL_BOOST;
  assertFiniteNonNegative(exactSymbolBoost, "exactSymbolBoost");

  const sourceWeights: Record<FusionSource, number> = {
    vector: DEFAULT_SOURCE_WEIGHT,
    bm25: DEFAULT_SOURCE_WEIGHT,
    graph: DEFAULT_SOURCE_WEIGHT,
  };

  if (options?.sourceWeights) {
    for (const [source, weight] of Object.entries(options.sourceWeights)) {
      if (weight === undefined) {
        continue;
      }
      if (!FUSION_SOURCES.includes(source as FusionSource)) {
        throw new Error(`Unknown fusion source weight key: ${source}`);
      }
      assertFiniteNonNegative(weight, `sourceWeights.${source}`);
      sourceWeights[source as FusionSource] = weight;
    }
  }

  return {
    rrfK,
    sourceWeights,
    exactSymbolBoost,
  };
}

/**
 * Extract complete case-sensitive identifiers and qualified paths (`.` or `::`)
 * from a query string, stripping surrounding punctuation.
 */
function extractQuerySymbols(query: string): Set<string> {
  const matches = query.match(IDENTIFIER_OR_PATH_PATTERN);
  return new Set(matches ?? []);
}

/**
 * Fuse ranked candidate lists from multiple retrieval sources using weighted
 * Reciprocal Rank Fusion (RRF) and exact-symbol boosting for definition chunks.
 */
export function fuseRankedResults(
  lists: Record<FusionSource, readonly ScoredChunk[]>,
  query: string,
  limit: number,
  options?: RankingOptions,
): RetrievalResult[] {
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0) {
    throw new Error(`limit must be a finite non-negative integer, received ${String(limit)}`);
  }

  const resolved = validateRankingOptions(options);

  if (limit === 0) {
    return [];
  }

  const fusedById = new Map<string, { chunk: Chunk; score: number }>();

  for (const source of FUSION_SOURCES) {
    const weight = resolved.sourceWeights[source];
    if (weight === 0) {
      continue;
    }

    const seenInSource = new Set<string>();
    let rank = 0;

    for (const item of lists[source]) {
      const chunkId = item.chunk.id;
      if (seenInSource.has(chunkId)) {
        continue;
      }
      seenInSource.add(chunkId);
      rank += 1;

      const contribution = weight / (resolved.rrfK + rank);
      const existing = fusedById.get(chunkId);
      if (existing) {
        existing.score += contribution;
      } else {
        fusedById.set(chunkId, {
          chunk: item.chunk,
          score: contribution,
        });
      }
    }
  }

  const querySymbols =
    resolved.exactSymbolBoost > 0 ? extractQuerySymbols(query) : new Set<string>();

  const candidates = Array.from(fusedById.values()).map(({ chunk, score }) => {
    const shouldBoost =
      querySymbols.size > 0 &&
      DEFINITION_CHUNK_KINDS.has(chunk.kind) &&
      (querySymbols.has(chunk.name) || querySymbols.has(chunk.symbolPath));

    return {
      chunk,
      score: shouldBoost ? score * (1 + resolved.exactSymbolBoost) : score,
    };
  });

  candidates.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    return a.chunk.id < b.chunk.id ? -1 : a.chunk.id > b.chunk.id ? 1 : 0;
  });

  return candidates.slice(0, limit).map((item, index) => ({
    chunk: item.chunk,
    score: item.score,
    source: "hybrid",
    rank: index + 1,
  }));
}
