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
  return retriever.searchQueries(query, queries, config);
}
