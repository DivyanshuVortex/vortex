export interface LLMUsageSnapshot {
  calls: number;
  cacheHits: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

const usage: LLMUsageSnapshot = {
  calls: 0,
  cacheHits: 0,
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
};

export function recordLLMCall(inputTokens = 0, outputTokens = 0): void {
  usage.calls += 1;
  usage.inputTokens += inputTokens;
  usage.outputTokens += outputTokens;
  usage.totalTokens += inputTokens + outputTokens;
}

export function recordLLMCacheHit(): void {
  usage.cacheHits += 1;
}

export function getLLMUsage(): LLMUsageSnapshot {
  return { ...usage };
}

export function resetLLMUsage(): void {
  usage.calls = 0;
  usage.cacheHits = 0;
  usage.inputTokens = 0;
  usage.outputTokens = 0;
  usage.totalTokens = 0;
}

export function formatLLMUsage(): string {
  const snapshot = getLLMUsage();
  return `LLM usage: ${snapshot.totalTokens.toLocaleString()} tokens across ${snapshot.calls} calls` +
    ` (${snapshot.inputTokens.toLocaleString()} input and ${snapshot.outputTokens.toLocaleString()} output)` +
    `${snapshot.cacheHits > 0 ? ` and ${snapshot.cacheHits} cache hits` : ""}`;
}
