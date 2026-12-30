export interface EvalResult {
  taskId: string;
  success: boolean;
  stepsTaken: number;
  tokensUsed: number | null;
  llmCalls?: number;
  cacheHits?: number;
  timedOut?: boolean;
  ungroundedCitations?: number;
  unobservedEditAttempts?: number;
  falseCompleteClaims?: number;
  durationMs: number;
  error?: string;
}

export class MetricsCollector {
  private results: EvalResult[] = [];

  addResult(result: EvalResult) {
    this.results.push(result);
  }

  getResults(): readonly EvalResult[] {
    return this.results;
  }

  printSummary() {
    const total = this.results.length;
    const successful = this.results.filter((r) => r.success).length;
    const successRate = total > 0 ? (successful / total) * 100 : 0;

    console.log('\n--- Evaluation Summary ---');
    console.log(`Total Tasks: ${total}`);
    console.log(`Successful: ${successful} (${successRate.toFixed(2)}%)`);

    for (const r of this.results) {
      console.log(`\nTask: ${r.taskId}`);
      console.log(`  Success: ${r.success ? '✅' : '❌'}`);
      console.log(`  Steps: ${r.stepsTaken}`);
      console.log(`  Tokens: ${r.tokensUsed === null ? 'unknown' : r.tokensUsed}`);
      if (r.llmCalls !== undefined) {
        const cacheInfo = r.cacheHits !== undefined ? ` (${r.cacheHits} cache hits)` : '';
        console.log(`  LLM Calls: ${r.llmCalls}${cacheInfo}`);
      }
      console.log(`  Duration: ${(r.durationMs / 1000).toFixed(2)}s`);
      if (r.timedOut) {
        console.log('  Timed Out: true');
      }
      if (r.error) {
        console.log(`  Error: ${r.error}`);
      }
    }
  }
}
