import type { BM25Index, BM25SearchResult } from "../indexing/bm25";
import type { HybridRetriever } from "./hybrid-retriever";
import type { HybridRetrieverConfig, RetrievalResult } from "../types";

export interface EvaluationQuery {
  id: string;
  query: string;
  relevantIds: readonly string[];
}

export interface EvaluationRetriever {
  retrieve(query: string, limit: number): Promise<readonly string[]>;
}

export interface EvaluationOptions {
  ks?: readonly number[];
  retrievalLimit?: number;
}

export interface QueryEvaluation {
  queryId: string;
  retrievedIds: string[];
  relevantCount: number;
  recallAtK: Record<number, number>;
  reciprocalRank: number;
}

export interface EvaluationReport {
  queryCount: number;
  ks: number[];
  retrievalLimit: number;
  recallAtK: Record<number, number>;
  mrr: number;
  perQuery: QueryEvaluation[];
}

const DEFAULT_KS: readonly number[] = [1, 5, 10];

function normalizeKs(ks: readonly number[] | undefined): number[] {
  const rawKs = ks ?? DEFAULT_KS;
  if (rawKs.length === 0) {
    throw new Error("EvaluationOptions.ks must be a non-empty array of positive integers.");
  }

  for (const k of rawKs) {
    if (!Number.isInteger(k) || k <= 0) {
      throw new Error(`Invalid K value in EvaluationOptions.ks: ${String(k)}. Expected a positive integer.`);
    }
  }

  return Array.from(new Set(rawKs)).sort((a, b) => a - b);
}

function normalizeRetrievalLimit(retrievalLimit: number | undefined, maxK: number): number {
  const limit = retrievalLimit ?? maxK;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new Error(`Invalid retrievalLimit: ${String(limit)}. Expected a positive integer.`);
  }
  if (limit < maxK) {
    throw new Error(`Invalid retrievalLimit (${limit}): must be >= max(ks) (${maxK}).`);
  }
  return limit;
}

function dedupePreserveOrder(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id);
      deduped.push(id);
    }
  }
  return deduped;
}

function validateQueries(queries: readonly EvaluationQuery[]): Map<string, Set<string>> {
  const seenQueryIds = new Set<string>();
  const relevantByQueryId = new Map<string, Set<string>>();

  for (const query of queries) {
    if (seenQueryIds.has(query.id)) {
      throw new Error(`Duplicate evaluation query id: "${query.id}".`);
    }
    seenQueryIds.add(query.id);

    const relevantSet = new Set(query.relevantIds);
    if (relevantSet.size === 0) {
      throw new Error(`Evaluation query "${query.id}" must have at least one relevant ID.`);
    }
    relevantByQueryId.set(query.id, relevantSet);
  }

  return relevantByQueryId;
}

function createZeroRecallAtK(ks: readonly number[]): Record<number, number> {
  const recallAtK: Record<number, number> = {};
  for (const k of ks) {
    recallAtK[k] = 0;
  }
  return recallAtK;
}

/**
 * Evaluates a retriever against a set of labeled queries using Recall@K and MRR.
 */
export async function evaluateRetriever(
  retriever: EvaluationRetriever,
  queries: readonly EvaluationQuery[],
  options?: EvaluationOptions
): Promise<EvaluationReport> {
  const ks = normalizeKs(options?.ks);
  const maxK = ks[ks.length - 1]!;
  const retrievalLimit = normalizeRetrievalLimit(options?.retrievalLimit, maxK);
  const relevantByQueryId = validateQueries(queries);

  if (queries.length === 0) {
    return {
      queryCount: 0,
      ks,
      retrievalLimit,
      recallAtK: createZeroRecallAtK(ks),
      mrr: 0,
      perQuery: [],
    };
  }

  const perQuery: QueryEvaluation[] = [];
  const recallSums = createZeroRecallAtK(ks);
  let reciprocalRankSum = 0;

  for (const query of queries) {
    let rawRetrievedIds: readonly string[];
    try {
      rawRetrievedIds = await retriever.retrieve(query.query, retrievalLimit);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Retrieval failed for query "${query.id}" ("${query.query}"): ${message}`, {
        cause: error,
      });
    }

    const retrievedIds = dedupePreserveOrder(rawRetrievedIds).slice(0, retrievalLimit);
    const relevantSet = relevantByQueryId.get(query.id)!;
    const relevantCount = relevantSet.size;

    const recallAtK: Record<number, number> = {};
    for (const k of ks) {
      let hitsAtK = 0;
      const sliceEnd = Math.min(k, retrievedIds.length);
      for (let i = 0; i < sliceEnd; i++) {
        if (relevantSet.has(retrievedIds[i]!)) {
          hitsAtK++;
        }
      }
      const recall = hitsAtK / relevantCount;
      recallAtK[k] = recall;
      recallSums[k] = (recallSums[k] ?? 0) + recall;
    }

    const firstRelevantIndex = retrievedIds.findIndex((id) => relevantSet.has(id));
    const reciprocalRank = firstRelevantIndex === -1 ? 0 : 1 / (firstRelevantIndex + 1);
    reciprocalRankSum += reciprocalRank;

    perQuery.push({
      queryId: query.id,
      retrievedIds,
      relevantCount,
      recallAtK,
      reciprocalRank,
    });
  }

  const queryCount = queries.length;
  const aggregateRecallAtK: Record<number, number> = {};
  for (const k of ks) {
    aggregateRecallAtK[k] = (recallSums[k] ?? 0) / queryCount;
  }

  return {
    queryCount,
    ks,
    retrievalLimit,
    recallAtK: aggregateRecallAtK,
    mrr: reciprocalRankSum / queryCount,
    perQuery,
  };
}

/**
 * Adapts any search function returning RetrievalResult[] into an EvaluationRetriever.
 */
export function adaptRetrievalResultsRetriever(
  search: (query: string, limit: number) => Promise<readonly RetrievalResult[]> | readonly RetrievalResult[]
): EvaluationRetriever {
  return {
    async retrieve(query: string, limit: number): Promise<readonly string[]> {
      const results = await search(query, limit);
      return results.map((result) => result.chunk.id);
    },
  };
}

/**
 * Adapts a BM25Index instance into an EvaluationRetriever.
 */
export function createBM25EvaluationRetriever(
  index: Pick<BM25Index, "search">
): EvaluationRetriever {
  return {
    async retrieve(query: string, limit: number): Promise<readonly string[]> {
      const results: readonly BM25SearchResult[] = index.search(query, limit);
      return results.map((result) => result.id);
    },
  };
}

/**
 * Adapts a HybridRetriever instance into an EvaluationRetriever.
 */
export function createHybridEvaluationRetriever(
  retriever: Pick<HybridRetriever, "search">,
  baseConfig?: Omit<HybridRetrieverConfig, "topK">
): EvaluationRetriever {
  return adaptRetrievalResultsRetriever((query, limit) =>
    retriever.search(query, {
      ...baseConfig,
      topK: limit,
    })
  );
}
