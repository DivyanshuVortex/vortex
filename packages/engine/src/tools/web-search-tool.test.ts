import assert from "node:assert/strict";
import { test } from "node:test";
import { WebSearchTool } from "./web-search-tool";

test("web search uses Bearer authentication and distinguishes errors from evidence", async t => {
  const key = process.env.TAVILY_API_KEY;
  process.env.TAVILY_API_KEY = "fixture";
  t.after(() => {
    if (key === undefined) delete process.env.TAVILY_API_KEY;
    else process.env.TAVILY_API_KEY = key;
  });

  const request = t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer fixture");
    const payload = JSON.parse(String(init?.body));
    assert.equal(payload.query, "Node API");
    assert.equal(payload.api_key, undefined);
    return Response.json({ results: [{ title: "Documentation", content: "API reference", url: "https://example.test/docs" }] });
  });
  const tool = new WebSearchTool();
  const result = await tool.executeStructured({ query: " Node API " });
  assert.equal(result.status, "ok");
  assert.match(result.output, /https:\/\/example\.test\/docs/);
  assert.equal((await tool.executeStructured({ query: "   " })).status, "error");
  assert.equal(request.mock.callCount(), 1);

  request.mock.mockImplementation(async () => Response.json({}, { status: 429 }));
  assert.match((await tool.executeStructured({ query: "Node API" })).output, /rate limit/i);

  delete process.env.TAVILY_API_KEY;
  assert.match((await tool.executeStructured({ query: "Node API" })).output, /TAVILY_API_KEY/);
  assert.equal(request.mock.callCount(), 2);
});
