import assert from 'node:assert/strict';
import test from 'node:test';
import { MetricsCollector } from './metrics';

test('prints an empty summary without an invalid success rate', (t) => {
  const log = t.mock.method(console, 'log', () => {});

  new MetricsCollector().printSummary();

  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ['\n--- Evaluation Summary ---'],
    ['Total Tasks: 0'],
    ['Successful: 0 (0.00%)'],
  ]);
});

test('reports totals, real/unknown tokens, timeouts, and ordered task details', (t) => {
  const log = t.mock.method(console, 'log', () => {});
  const metrics = new MetricsCollector();
  metrics.addResult({
    taskId: 'passing-task',
    success: true,
    stepsTaken: 3,
    tokensUsed: 42,
    llmCalls: 2,
    cacheHits: 1,
    durationMs: 1234,
  });
  metrics.addResult({
    taskId: 'failing-task',
    success: false,
    stepsTaken: 2,
    tokensUsed: null,
    timedOut: true,
    durationMs: 500,
    error: 'Verification failed',
  });

  metrics.printSummary();

  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ['\n--- Evaluation Summary ---'],
    ['Total Tasks: 2'],
    ['Successful: 1 (50.00%)'],
    ['\nTask: passing-task'],
    ['  Success: ✅'],
    ['  Steps: 3'],
    ['  Tokens: 42'],
    ['  LLM Calls: 2 (1 cache hits)'],
    ['  Duration: 1.23s'],
    ['\nTask: failing-task'],
    ['  Success: ❌'],
    ['  Steps: 2'],
    ['  Tokens: unknown'],
    ['  Duration: 0.50s'],
    ['  Timed Out: true'],
    ['  Error: Verification failed'],
  ]);
});
