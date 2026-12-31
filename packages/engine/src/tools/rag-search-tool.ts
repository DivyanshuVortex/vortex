import { AgentTool, ToolExecutionResult } from "./tool-types";
import type { HybridRetrieverConfig, RetrievalResult } from "@vortex/retrieval";
import { abortable } from "../abortable";

export class RagSearchTool implements AgentTool {
  name = "rag_search";
  readonly effect = "read" as const;
  description =
    'Search the Project Memory (RAG) to recall what was written in previous files or understand how files connect. Args: {"query": "What CSS classes are defined in style.css?"}. Returns the most relevant code chunks and their dependency graph context.';

  constructor(private readonly hybridRetriever: {
    search(query: string, config?: HybridRetrieverConfig, signal?: AbortSignal): Promise<RetrievalResult[]>;
  }) {}

  async execute(args: Record<string, string>): Promise<string> {
    const result = await this.executeStructured(args);
    return result.output;
  }

  async executeStructured(args: Record<string, string>, signal?: AbortSignal): Promise<ToolExecutionResult> {
    if (signal?.aborted) {
      return { status: "error", output: "Error: RAG search aborted." };
    }

    const query = args.query;
    if (!query) {
      return { status: "error", output: "Error: 'query' argument is required." };
    }

    try {
      const results = await abortable(signal, () => this.hybridRetriever.search(query, { topK: 20 }, signal));

      if (results.length === 0) {
        return { status: "ok", output: `No relevant memory found for query: "${query}".` };
      }

      let response = `--- RAG Search Results for: "${query}" ---\n`;
      for (const result of results) {
        const c = result.chunk;
        response += `\n[File: ${c.file} | Symbol: ${c.symbolPath || 'anonymous'} | Score: ${result.score.toFixed(3)}]\n${c.content}\n`;
      }

      return { status: "ok", output: response };
    } catch (err: any) {
      if (signal?.aborted) return { status: "error", output: "Error: RAG search aborted." };
      return { status: "error", output: `Error searching memory: ${err.message}` };
    }
  }
}
