import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@vortex/db";
import { test } from "node:test";
import * as assert from "node:assert/strict";
import { LLMCacheManager } from "./cache";
import { extractJsonFromResponse } from "./llm-structured";
import { formatLLMUsage, getLLMUsage, recordLLMCacheHit, recordLLMCall, resetLLMUsage } from "./llm-usage";

test("generateCacheKey includes commitHash in the hash key", () => {
  const base = LLMCacheManager.generateCacheKey({
    provider: "groq",
    model: "llama-3.3-70b-versatile",
    userPrompt: "review this diff",
    commitHash: "abc123",
  });
  const differentCommit = LLMCacheManager.generateCacheKey({
    provider: "groq",
    model: "llama-3.3-70b-versatile",
    userPrompt: "review this diff",
    commitHash: "def456",
  });
  assert.notEqual(base.key, differentCommit.key);
});

test("sessionCache enforces max 256 entries LRU eviction and 15m TTL", async () => {
  const cacheAny = LLMCacheManager as any;
  cacheAny.sessionCache.clear();

  for (let i = 0; i < 260; i++) {
    cacheAny.setSessionEntry(`k-${i}`, `val-${i}`);
  }

  assert.equal(cacheAny.sessionCache.size, 256);
  assert.equal(await LLMCacheManager.getCache("k-0"), null);
  assert.equal(await LLMCacheManager.getCache("k-3"), null);
  assert.equal(await LLMCacheManager.getCache("k-4"), "val-4");
  assert.equal(await LLMCacheManager.getCache("k-259"), "val-259");

  cacheAny.sessionCache.set(cacheAny.sessionKey("expired-key"), { value: "stale", expiresAt: Date.now() - 1 });
  assert.equal(cacheAny.getSessionEntry("expired-key"), null);
  assert.equal(cacheAny.sessionCache.has(cacheAny.sessionKey("expired-key")), false);
});

test("workingModel is stored in memory with TTL without DB writes", async () => {
  await LLMCacheManager.setWorkingModel("llama-3.3-70b-versatile");
  assert.equal(await LLMCacheManager.getWorkingModel(), "llama-3.3-70b-versatile");

  const cacheAny = LLMCacheManager as any;
  cacheAny.workingModels.get(cacheAny.projectRoot()).expiresAt = Date.now() - 1;
  assert.equal(await LLMCacheManager.getWorkingModel(), null);
});

test("extractJsonFromResponse extracts JSON from fenced blocks and surrounding prose", () => {
  const proseWithFence = `Here is the structured output:\n\`\`\`json\n{"verdict":"SAFE_TO_MERGE","count":2}\n\`\`\`\nLet me know if you need more.`;
  assert.deepEqual(JSON.parse(extractJsonFromResponse(proseWithFence)), {
    verdict: "SAFE_TO_MERGE",
    count: 2,
  });

  const proseWithoutFence = `Analysis complete: {"ok":true,"nested":{"msg":"hello {world}"}} End of response.`;
  assert.deepEqual(JSON.parse(extractJsonFromResponse(proseWithoutFence)), {
    ok: true,
    nested: { msg: "hello {world}" },
  });
});

test("resetLLMUsage resets counters while formatLLMUsage formats summary", () => {
  resetLLMUsage();
  recordLLMCall(100, 50);
  recordLLMCacheHit();
  assert.deepEqual(getLLMUsage(), {
    calls: 1,
    cacheHits: 1,
    inputTokens: 100,
    outputTokens: 50,
    totalTokens: 150,
  });
  assert.ok(formatLLMUsage().includes("150 tokens across 1 calls"));

  resetLLMUsage();
  assert.deepEqual(getLLMUsage(), {
    calls: 0,
    cacheHits: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  });
});

test("cache entries and working models are independent across projects", async t => {
  const left = mkdtempSync(join(tmpdir(), "vortex-cache-left-"));
  const right = mkdtempSync(join(tmpdir(), "vortex-cache-right-"));
  const leftDb = await openDatabase(left);
  const rightDb = await openDatabase(right);
  t.after(async () => {
    await Promise.all([leftDb.$disconnect(), rightDb.$disconnect()]);
    rmSync(left, { recursive: true, force: true });
    rmSync(right, { recursive: true, force: true });
  });
  await LLMCacheManager.setWorkingModel("left-model", left);
  assert.equal(await LLMCacheManager.getWorkingModel(right), null);
  await LLMCacheManager.setWorkingModel("right-model", right);
  const entry = LLMCacheManager.generateCacheKey({ provider: "test", model: "same", userPrompt: "same" });
  await LLMCacheManager.setCache({ ...entry, model: "same", response: "left" }, left);
  await LLMCacheManager.setCache({ ...entry, model: "same", response: "right" }, right);
  assert.equal(await LLMCacheManager.getCache(entry.key, left), "left");
  assert.equal(await LLMCacheManager.getCache(entry.key, right), "right");
  await LLMCacheManager.clearCache(left);
  assert.equal(await LLMCacheManager.getCache(entry.key, left), null);
  assert.equal(await LLMCacheManager.getCache(entry.key, right), "right");
  assert.equal(await LLMCacheManager.getWorkingModel(right), "right-model");
  assert.equal(await rightDb.lLMCache.count(), 1);
});
