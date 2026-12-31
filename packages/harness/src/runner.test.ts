import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import { type EvalTask } from './datasets/local-basic';
import { MetricsCollector } from './metrics';
import { evaluateDataset, redactSecrets } from './runner';

test('sets up multi-file fixtures and handles verification pass and fail', async () => {
  const tasks: EvalTask[] = [
    {
      id: 'fixture-pass',
      description: 'Update greeting in nested fixture',
      fixtures: {
        'src/greeting.txt': 'hello',
        'config/meta.json': '{"version":1}',
      },
      verifyCmd: 'node -e "const fs=require(\'fs\'); if(fs.readFileSync(\'src/greeting.txt\',\'utf8\')!==\'hello world\') process.exit(1);"',
    },
    {
      id: 'fixture-fail',
      description: 'Leave greeting unchanged so verification fails',
      fixtures: {
        'src/greeting.txt': 'hello',
      },
      verifyCmd: 'node -e "const fs=require(\'fs\'); if(fs.readFileSync(\'src/greeting.txt\',\'utf8\')!==\'hello world\') process.exit(1);"',
    },
  ];

  const { results } = await evaluateDataset(tasks, {
    quiet: true,
    taskRunner: async (cwd, task) => {
      assert.equal(fs.readFileSync(path.join(cwd, 'src/greeting.txt'), 'utf8'), 'hello');
      if (task.id === 'fixture-pass') {
        assert.equal(fs.readFileSync(path.join(cwd, 'config/meta.json'), 'utf8'), '{"version":1}');
        fs.writeFileSync(path.join(cwd, 'src/greeting.txt'), 'hello world', 'utf8');
      }
      return { steps: 1 };
    },
  });

  assert.equal(results.length, 2);
  assert.equal(results[0]?.success, true);
  assert.equal(results[1]?.success, false);
  assert.match(results[1]?.error ?? '', /Verification command failed/);
});

test('cleans up sandbox directories on success, failure, and thrown errors', async () => {
  const seenDirs: string[] = [];

  const tasks: EvalTask[] = [
    {
      id: 'cleanup-pass',
      description: 'Pass',
      verifyCmd: 'node -e "process.exit(0)"',
    },
    {
      id: 'cleanup-throw',
      description: 'Throw',
      verifyCmd: 'node -e "process.exit(0)"',
    },
  ];

  const { results } = await evaluateDataset(tasks, {
    quiet: true,
    taskRunner: async (cwd, task) => {
      seenDirs.push(cwd);
      assert.equal(fs.existsSync(cwd), true);
      if (task.id === 'cleanup-throw') {
        throw new Error('boom');
      }
      return { steps: 1 };
    },
  });

  assert.equal(seenDirs.length, 2);
  for (const dir of seenDirs) {
    assert.equal(fs.existsSync(dir), false);
  }
  assert.equal(results[0]?.success, true);
  assert.equal(results[1]?.success, false);
  assert.equal(results[1]?.error, 'boom');
});

test('enforces per-task timeout on both agent execution and verification', async () => {
  const tasks: EvalTask[] = [
    {
      id: 'agent-timeout',
      description: 'Hangs in runner',
      verifyCmd: 'node -e "process.exit(0)"',
      timeoutMs: 50,
    },
    {
      id: 'verify-timeout',
      description: 'Hangs in verification',
      verifyCmd: 'node -e "setTimeout(() => {}, 5000)"',
      timeoutMs: 80,
    },
  ];

  const { results } = await evaluateDataset(tasks, {
    quiet: true,
    taskRunner: async (_cwd, task) => {
      if (task.id === 'agent-timeout') {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      return { steps: 1 };
    },
  });

  assert.equal(results[0]?.success, false);
  assert.equal(results[0]?.timedOut, true);
  assert.match(results[0]?.error ?? '', /timed out/i);

  assert.equal(results[1]?.success, false);
  assert.equal(results[1]?.timedOut, true);
  assert.match(results[1]?.error ?? '', /timed out/i);
});

test('redacts common API key patterns from captured error outputs', async () => {
  const sample =
    'Keys: AIzaSyDummyGoogleKey12345 gsk_DummyGroqKey12345 sk-or-v1-DummyOpenRouter123 ghp_DummyGitHubToken12345';
  const redacted = redactSecrets(sample);
  assert.equal(redacted, 'Keys: [REDACTED] [REDACTED] [REDACTED] [REDACTED]');

  const tasks: EvalTask[] = [
    {
      id: 'redact-runner-error',
      description: 'Runner leaks key',
      verifyCmd: 'node -e "process.exit(0)"',
    },
    {
      id: 'redact-verify-error',
      description: 'Verify leaks key',
      verifyCmd: 'node -e "console.error(\'token=ghp_SecretToken987654\'); process.exit(1)"',
    },
  ];

  const { results } = await evaluateDataset(tasks, {
    quiet: true,
    taskRunner: async (_cwd, task) => {
      if (task.id === 'redact-runner-error') {
        throw new Error('Failed with AIzaSySecretGoogleKey999 and sk-or-v1-SecretKey999');
      }
      return { steps: 1 };
    },
  });

  assert.equal(results[0]?.success, false);
  assert.ok(!results[0]?.error?.includes('AIzaSySecretGoogleKey999'));
  assert.ok(!results[0]?.error?.includes('sk-or-v1-SecretKey999'));
  assert.match(results[0]?.error ?? '', /\[REDACTED\]/);

  assert.equal(results[1]?.success, false);
  assert.ok(!results[1]?.error?.includes('ghp_SecretToken987654'));
  assert.match(results[1]?.error ?? '', /\[REDACTED\]/);
});

test('records real and null token accounting in MetricsCollector', async () => {
  const metrics = new MetricsCollector();
  const tasks: EvalTask[] = [
    {
      id: 'with-usage',
      description: 'Reports real usage',
      verifyCmd: 'node -e "process.exit(0)"',
    },
    {
      id: 'without-usage',
      description: 'Does not report usage',
      verifyCmd: 'node -e "process.exit(0)"',
    },
  ];

  await evaluateDataset(tasks, {
    quiet: true,
    metrics,
    taskRunner: async (_cwd, task) => {
      if (task.id === 'with-usage') {
        return { steps: 2, tokensUsed: 350, llmCalls: 4, cacheHits: 1, unobservedEditAttempts: 2 };
      }
      return { steps: 1 };
    },
  });

  const recorded = metrics.getResults();
  assert.equal(recorded.length, 2);
  assert.equal(recorded[0]?.tokensUsed, 350);
  assert.equal(recorded[0]?.llmCalls, 4);
  assert.equal(recorded[0]?.cacheHits, 1);
  assert.equal(recorded[0]?.unobservedEditAttempts, 2);
  assert.equal(recorded[1]?.tokensUsed, null);
  assert.equal(recorded[1]?.unobservedEditAttempts, undefined);
});
