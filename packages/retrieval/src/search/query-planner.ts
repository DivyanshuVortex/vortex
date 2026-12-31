import { HybridRetriever } from "./hybrid-retriever";
import { HybridRetrieverConfig, RetrievalResult } from "../types";

export type QueryExpansion = (query: string) => Promise<string[]>;

export class QueryPlanner {
  constructor(private readonly expand?: QueryExpansion) {}

  async plan(query: string): Promise<string[]> {
    const original = query.trim();
    if (!original || !this.expand) return original ? [original] : [];

    try {
      const expanded = await this.expand(original);
      return Array.from(new Set([original, ...expanded.map(item => item.trim()).filter(Boolean)]));
    } catch {
      return [original];
    }
  }
}

export async function plannedHybridSearch(
  query: string,
  retriever: HybridRetriever,
  planner: QueryPlanner,
  config?: HybridRetrieverConfig,
): Promise<RetrievalResult[]> {
  const queries = await planner.plan(query);
  const results = await Promise.all(queries.map(item => retriever.search(item, config)));
  const merged = new Map<string, RetrievalResult>();

  for (const result of results.flat()) {
    const previous = merged.get(result.chunk.id);
    if (!previous || result.score > previous.score) merged.set(result.chunk.id, result);
  }

  return Array.from(merged.values())
    .sort((left, right) => right.score - left.score)
    .slice(0, config?.topK ?? 20)
    .map((result, index) => ({ ...result, rank: index + 1 }));
}
