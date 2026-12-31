import assert from "node:assert/strict";
import { test } from "node:test";
import { RagSearchTool } from "./rag-search-tool";
import { WebSearchTool } from "./web-search-tool";

test("search tools return promptly when an active request is aborted", async t => {
  const previousKey = process.env.TAVILY_API_KEY;
  process.env.TAVILY_API_KEY = "fixture";
  t.after(() => {
    if (previousKey === undefined) delete process.env.TAVILY_API_KEY;
    else process.env.TAVILY_API_KEY = previousKey;
  });

  const rag = new AbortController();
  const web = new AbortController();
  let observedRag: AbortSignal | undefined;
  let observedWeb: AbortSignal | null | undefined;
  const ragTool = new RagSearchTool({
    search: async (_query, _config, signal) => {
      observedRag = signal;
      rag.abort();
      return new Promise(() => {});
    },
  });
  t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, options?: RequestInit) => {
    observedWeb = options?.signal;
    web.abort();
    return new Promise(() => {});
  });

  assert.deepEqual(await ragTool.executeStructured({ query: "fixture" }, rag.signal),
    { status: "error", output: "Error: RAG search aborted." });
  assert.deepEqual(await new WebSearchTool().executeStructured({ query: "fixture" }, web.signal),
    { status: "error", output: "Error: Web search aborted." });
  assert.equal(observedRag, rag.signal);
  assert.equal(observedWeb?.aborted, true);
});
