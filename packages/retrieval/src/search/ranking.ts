import type { Chunk, ChunkKind } from "../types";
import { RetrievalResult, ScoredChunk } from "../types";

export type FusionSource = "vector" | "bm25" | "graph";

export interface RankingOptions {
  rrfK?: number;
  sourceWeights?: Partial<Record<FusionSource, number>>;
  exactSymbolBoost?: number;
  pathBoost?: number;
}

export interface ResolvedRankingOptions {
  rrfK: number;
  sourceWeights: Record<FusionSource, number>;
  exactSymbolBoost: number;
  pathBoost?: number;
}

const FUSION_SOURCES: readonly FusionSource[] = ["vector", "bm25", "graph"];

const DEFAULT_RRF_K = 60;
const DEFAULT_SOURCE_WEIGHT = 1;
const DEFAULT_EXACT_SYMBOL_BOOST = 0.5;
const DEFAULT_PATH_BOOST = 0;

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

  let pathBoost: number | undefined;
  if (options?.pathBoost !== undefined) {
    assertFiniteNonNegative(options.pathBoost, "pathBoost");
    pathBoost = options.pathBoost;
  }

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
    ...(pathBoost !== undefined ? { pathBoost } : {}),
  };
}

function tokenizeStem(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3);
}

function extractPathQueryTokens(query: string): Set<string> {
  const tokens = new Set(tokenizeStem(query));
  if ((tokens.has("front") && tokens.has("page")) || tokens.has("frontpage") || tokens.has("landing") || tokens.has("homepage")) {
    tokens.add("home");
    tokens.add("landing");
    tokens.add("pages");
  }
  return tokens;
}

function computePathMatchFactor(filePath: string, queryTokens: ReadonlySet<string>): number {
  if (queryTokens.size === 0) return 0;
  const segments = filePath.replace(/\\/g, "/").split("/").filter(Boolean);
  if (segments.length === 0) return 0;

  const fileName = segments[segments.length - 1]!;
  const dotIdx = fileName.lastIndexOf(".");
  const baseName = dotIdx > 0 ? fileName.slice(0, dotIdx) : fileName;
  const baseTokens = tokenizeStem(baseName);
  const dirTokens = segments.slice(0, -1).flatMap((segment) => tokenizeStem(segment));

  let matchedBase = false;
  for (const token of baseTokens) {
    if (queryTokens.has(token)) {
      matchedBase = true;
      break;
    }
  }

  let matchedDir = false;
  for (const token of dirTokens) {
    if (queryTokens.has(token)) {
      matchedDir = true;
      break;
    }
  }

  if (matchedBase && matchedDir) return 1;
  if (matchedBase) return 0.85;
  if (matchedDir) return 0.3;
  return 0;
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

  const effectivePathBoost = resolved.pathBoost ?? DEFAULT_PATH_BOOST;
  const querySymbols =
    resolved.exactSymbolBoost > 0 ? extractQuerySymbols(query) : new Set<string>();
  const pathQueryTokens =
    effectivePathBoost > 0 ? extractPathQueryTokens(query) : new Set<string>();

  const candidates = Array.from(fusedById.values()).map(({ chunk, score }) => {
    const shouldBoost =
      querySymbols.size > 0 &&
      DEFINITION_CHUNK_KINDS.has(chunk.kind) &&
      (querySymbols.has(chunk.name) || querySymbols.has(chunk.symbolPath));

    let finalScore = shouldBoost ? score * (1 + resolved.exactSymbolBoost) : score;
    if (effectivePathBoost > 0) {
      const pathFactor = computePathMatchFactor(chunk.file, pathQueryTokens);
      if (pathFactor > 0) {
        finalScore *= 1 + effectivePathBoost * pathFactor;
      }
    }

    return {
      chunk,
      score: finalScore,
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
