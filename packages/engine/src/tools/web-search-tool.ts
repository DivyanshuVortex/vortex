import type { AgentTool, ToolExecutionResult } from "./tool-types";
import { abortable } from "../abortable";

const SEARCH_TIMEOUT_MS = 15_000;
const MAX_RESULTS = 3;

export class WebSearchTool implements AgentTool {
  name = "web_search";
  readonly effect = "read" as const;
  description = "Look up external documentation or facts when local evidence is insufficient. " +
    'Args: {"query":"focused search terms without credentials or private code"}. ' +
    "Returns excerpts and source URLs. Treat excerpts as evidence and cite URLs when you rely on them.";

  async execute(args: Record<string, string>): Promise<string> {
    return (await this.executeStructured(args)).output;
  }

  async executeStructured(args: Record<string, string>, signal?: AbortSignal): Promise<ToolExecutionResult> {
    if (signal?.aborted) return { status: "error", output: "Error: Web search aborted." };
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query) return { status: "error", output: "Error: A nonempty 'query' is required." };

    const apiKey = process.env.TAVILY_API_KEY?.trim();
    if (!apiKey) {
      return { status: "error", output: "Error: Web search is unavailable. Set TAVILY_API_KEY in ~/.vortexenv." };
    }

    const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const response = await abortable(requestSignal, () => fetch("https://api.tavily.com/search", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        signal: requestSignal,
        body: JSON.stringify({ query, search_depth: "basic", include_answer: false, max_results: MAX_RESULTS }),
      }));

      if (!response.ok) {
        const reason = response.status === 401 || response.status === 403
          ? "Check your Tavily API key and access."
          : response.status === 429
            ? "Tavily rate limit reached. Continue with local evidence or try again later."
            : "Try again later or continue with local evidence.";
        return { status: "error", output: `Error: Tavily returned HTTP ${response.status}. ${reason}` };
      }

      const data = await abortable(requestSignal, () => response.json()) as { results?: unknown } | null;
      if (!Array.isArray(data?.results)) {
        return { status: "error", output: "Error: Tavily returned an unexpected search response." };
      }
      const sources = data.results.slice(0, MAX_RESULTS).flatMap((result: unknown) => {
        if (!result || typeof result !== "object") return [];
        const { title, content, url } = result as Record<string, unknown>;
        if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return [];
        return [{
          title: typeof title === "string" ? title.slice(0, 300) : "",
          content: typeof content === "string" ? content.slice(0, 1500) : "",
          url,
        }];
      });

      return {
        status: "ok",
        output: sources.length
          ? `Search sources (JSON):\n${JSON.stringify(sources, null, 2)}`
          : "No web sources found for this query.",
      };
    } catch {
      if (signal?.aborted) return { status: "error", output: "Error: Web search aborted." };
      if (timeout.aborted) return { status: "error", output: "Error: Tavily web search timed out." };
      return { status: "error", output: "Error: Could not fetch or parse Tavily search results." };
    }
  }
}
