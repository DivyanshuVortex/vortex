import { test } from "node:test";
import * as assert from "node:assert/strict";
import { ReviewOrchestrator } from "./orchestrator";

test("ReviewOrchestrator allows GROQ_API_KEY without GEMINI_API_KEY", () => {
  const prevGemini = process.env.GEMINI_API_KEY;
  const prevGroq = process.env.GROQ_API_KEY;
  const prevOpenRouter = process.env.OPENROUTER_API_KEY;

  try {
    delete process.env.GEMINI_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    process.env.GROQ_API_KEY = "test-groq-key";
    const orchestrator = new ReviewOrchestrator();
    assert.ok(orchestrator);

    delete process.env.GROQ_API_KEY;
    assert.throws(() => new ReviewOrchestrator(), /No LLM API key is set/);
  } finally {
    if (prevGemini !== undefined) process.env.GEMINI_API_KEY = prevGemini;
    else delete process.env.GEMINI_API_KEY;
    if (prevGroq !== undefined) process.env.GROQ_API_KEY = prevGroq;
    else delete process.env.GROQ_API_KEY;
    if (prevOpenRouter !== undefined) process.env.OPENROUTER_API_KEY = prevOpenRouter;
    else delete process.env.OPENROUTER_API_KEY;
  }
});

test("ReviewOrchestrator.runReview throws when batched review fails instead of returning fake low_risk/SAFE_TO_MERGE", async (t) => {
  const prevPriority = process.env.VORTEX_MODEL_PRIORITY;
  const prevGroq = process.env.GROQ_API_KEY;
  const prevGemini = process.env.GEMINI_API_KEY;
  const prevOpenRouter = process.env.OPENROUTER_API_KEY;
  const origFetch = globalThis.fetch;

  t.after(() => {
    if (prevPriority !== undefined) process.env.VORTEX_MODEL_PRIORITY = prevPriority;
    else delete process.env.VORTEX_MODEL_PRIORITY;
    if (prevGroq !== undefined) process.env.GROQ_API_KEY = prevGroq;
    else delete process.env.GROQ_API_KEY;
    if (prevGemini !== undefined) process.env.GEMINI_API_KEY = prevGemini;
    else delete process.env.GEMINI_API_KEY;
    if (prevOpenRouter !== undefined) process.env.OPENROUTER_API_KEY = prevOpenRouter;
    else delete process.env.OPENROUTER_API_KEY;
    globalThis.fetch = origFetch;
  });

  delete process.env.GEMINI_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  process.env.GROQ_API_KEY = "test-groq-key";
  process.env.VORTEX_MODEL_PRIORITY = "llama-3.3-70b-versatile";

  globalThis.fetch = (async () => {
    throw new Error("Simulated network failure");
  }) as typeof fetch;

  const orchestrator = new ReviewOrchestrator();
  await assert.rejects(
    () => orchestrator.runReview("diff --git a/a.ts b/a.ts\n+const x = 1;", []),
    /Review analysis failed:/
  );
});
