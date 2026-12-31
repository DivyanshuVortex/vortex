import assert from "node:assert/strict";
import { test } from "node:test";
import type { GoogleGenAI } from "@google/genai";
import { generateWithRetry } from "./llm";

test("cancellation stops provider calls before a request, in flight, and during backoff", async t => {
  const previous = process.env.VORTEX_MODEL_PRIORITY;
  process.env.VORTEX_MODEL_PRIORITY = "gemini-test,gemini-fallback";
  t.after(() => {
    if (previous === undefined) delete process.env.VORTEX_MODEL_PRIORITY;
    else process.env.VORTEX_MODEL_PRIORITY = previous;
  });

  for (const stage of ["before", "request", "backoff"]) {
    const controller = new AbortController();
    let calls = 0;
    const client = {
      models: { generateContent: ({ config }: { config: { abortSignal: AbortSignal } }) => {
        calls++;
        if (stage === "request") {
          queueMicrotask(() => controller.abort(new Error("fixture cancelled")));
          return new Promise((_, reject) => {
            config.abortSignal.addEventListener("abort", () => reject(config.abortSignal.reason), { once: true });
            setTimeout(() => reject(new Error("stub request exceeded its test timer")), 100).unref();
          });
        }
        if (stage === "backoff") {
          setTimeout(() => controller.abort(new Error("fixture cancelled")), 10);
          if (calls === 1) throw Object.assign(new Error("busy"), { status: 429 });
        }
        return { text: "unexpected fallback" };
      } },
    } as unknown as GoogleGenAI;
    if (stage === "before") controller.abort(new Error("fixture cancelled"));

    await assert.rejects(generateWithRetry(client, "fixture", { signal: controller.signal }), /fixture cancelled/);
    assert.equal(calls, stage === "before" ? 0 : 1);
  }
});
