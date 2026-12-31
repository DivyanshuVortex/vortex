import * as dotenv from 'dotenv';
import { exec } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  AutonomousAgent,
  FileEditTool,
  FileReadTool,
  FileWriteTool,
  ShellExecuteTool,
  getLLMUsage,
  resetLLMUsage,
} from '@vortex/engine';
import { type EvalTask, localBasicDataset } from './datasets/local-basic';
import { type EvalResult, MetricsCollector } from './metrics';

export const DEFAULT_TIMEOUT_MS = 60_000;

export interface TaskRunnerResult {
  steps: number;
  tokensUsed?: number | null;
  llmCalls?: number;
  cacheHits?: number;
  unobservedEditAttempts?: number;
  timedOut?: boolean;
  error?: string;
}

export type TaskRunner = (
  cwd: string,
  task: EvalTask,
  options: { timeoutMs: number },
) => Promise<TaskRunnerResult>;

export interface EvaluateDatasetOptions {
  timeoutMs?: number;
  keepArtifactsOnFailure?: boolean;
  taskRunner?: TaskRunner;
  metrics?: MetricsCollector;
  quiet?: boolean;
}

export interface EvaluateDatasetOutput {
  results: EvalResult[];
  metrics: MetricsCollector;
}

const SECRET_PATTERNS = [
  /\bAIza[0-9A-Za-z_-]{8,}/g,
  /\bgsk_[0-9A-Za-z_-]{8,}/g,
  /\bsk-or-[0-9A-Za-z_-]{8,}/g,
  /\bghp_[0-9A-Za-z]{8,}/g,
];

export function redactSecrets(input: string): string {
  let output = input;
  for (const pattern of SECRET_PATTERNS) {
    output = output.replace(pattern, '[REDACTED]');
  }
  return output;
}

function setupFixtures(sandboxDir: string, fixtures: Record<string, string>): void {
  const resolvedSandbox = path.resolve(sandboxDir);
  for (const [relativePath, content] of Object.entries(fixtures)) {
    const targetPath = path.resolve(resolvedSandbox, relativePath);
    if (targetPath !== resolvedSandbox && !targetPath.startsWith(resolvedSandbox + path.sep)) {
      throw new Error(`Fixture path escapes sandbox: ${relativePath}`);
    }
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, content, 'utf8');
  }
}

async function runWithTimeout<T>(
  fn: () => Promise<T>,
  timeoutMs: number,
): Promise<{ timedOut: false; value: T } | { timedOut: true }> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeoutPromise = new Promise<{ timedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
    });
    const workPromise = fn().then((value) => ({ timedOut: false as const, value }));
    return await Promise.race([workPromise, timeoutPromise]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function runVerificationCommand(
  cmd: string,
  cwd: string,
  timeoutMs: number,
): Promise<{ success: boolean; timedOut: boolean; error?: string }> {
  return new Promise((resolve) => {
    exec(
      cmd,
      { cwd, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ success: true, timedOut: false });
          return;
        }

        const execErr = err as NodeJS.ErrnoException & { killed?: boolean };
        const timedOut = Boolean(execErr.killed || execErr.code === 'ETIMEDOUT');
        if (timedOut) {
          resolve({
            success: false,
            timedOut: true,
            error: `Verification command timed out after ${timeoutMs}ms`,
          });
          return;
        }

        const trimmedStdout = stdout ? stdout.toString().trim() : '';
        const trimmedStderr = stderr ? stderr.toString().trim() : '';
        let errorMsg = 'Verification command failed.';
        if (trimmedStdout) errorMsg += `\n  STDOUT: ${trimmedStdout}`;
        if (trimmedStderr) errorMsg += `\n  STDERR: ${trimmedStderr}`;

        resolve({
          success: false,
          timedOut: false,
          error: redactSecrets(errorMsg),
        });
      },
    );
  });
}

async function runDefaultAgent(cwd: string, task: EvalTask): Promise<TaskRunnerResult> {
  resetLLMUsage();
  const agent = new AutonomousAgent(undefined, cwd);

  agent.registerTools([
    new FileWriteTool(cwd),
    new ShellExecuteTool(cwd),
    new FileReadTool(cwd),
    new FileEditTool(cwd),
  ]);

  let steps = 0;

  try {
    const result = await agent.run(
      {
        diff: task.description,
        contextChunks: [],
      },
      {
        onToolCall: () => {
          steps++;
        },
        maxSteps: 15,
      },
    );

    const usage = getLLMUsage();
    return {
      steps: result.runOutcome?.iterations ?? steps,
      tokensUsed: usage.totalTokens,
      llmCalls: usage.calls,
      cacheHits: usage.cacheHits,
      unobservedEditAttempts: agent.unobservedEditAttempts,
    };
  } catch (err: any) {
    const usage = getLLMUsage();
    return {
      steps,
      tokensUsed: usage.calls > 0 ? usage.totalTokens : null,
      llmCalls: usage.calls,
      cacheHits: usage.cacheHits,
      unobservedEditAttempts: agent.unobservedEditAttempts,
      error: redactSecrets(err?.message ?? String(err)),
    };
  }
}

export async function evaluateDataset(
  tasks: readonly EvalTask[],
  options?: EvaluateDatasetOptions,
): Promise<EvaluateDatasetOutput> {
  const metrics = options?.metrics ?? new MetricsCollector();
  const defaultTimeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const taskRunner = options?.taskRunner ?? runDefaultAgent;
  const quiet = options?.quiet ?? false;
  const results: EvalResult[] = [];

  for (const task of tasks) {
    if (!quiet) {
      console.log(`[Task: ${task.id}] ${task.description}`);
    }

    const taskTimeoutMs = task.timeoutMs ?? defaultTimeoutMs;
    const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vortex-eval-'));
    let success = false;

    try {
      if (task.fixtures) {
        setupFixtures(sandboxDir, task.fixtures);
      }

      const startTime = Date.now();
      let stepsTaken = 0;
      let tokensUsed: number | null = null;
      let llmCalls: number | undefined;
      let cacheHits: number | undefined;
      let unobservedEditAttempts: number | undefined;
      let timedOut = false;
      let errorMsg: string | undefined;

      try {
        const raceResult = await runWithTimeout(
          () => taskRunner(sandboxDir, task, { timeoutMs: taskTimeoutMs }),
          taskTimeoutMs,
        );

        if (raceResult.timedOut) {
          timedOut = true;
          errorMsg = `Task execution timed out after ${taskTimeoutMs}ms`;
        } else {
          const agentResult = raceResult.value;
          stepsTaken = agentResult.steps;
          tokensUsed = agentResult.tokensUsed ?? null;
          llmCalls = agentResult.llmCalls;
          cacheHits = agentResult.cacheHits;
          unobservedEditAttempts = agentResult.unobservedEditAttempts;
          timedOut = Boolean(agentResult.timedOut);
          if (agentResult.error) {
            errorMsg = redactSecrets(agentResult.error);
          }
        }
      } catch (err: any) {
        errorMsg = redactSecrets(err?.message ?? String(err));
      }

      if (!errorMsg && !timedOut) {
        const elapsedMs = Date.now() - startTime;
        const remainingMs = Math.max(1, taskTimeoutMs - elapsedMs);
        const verification = await runVerificationCommand(task.verifyCmd, sandboxDir, remainingMs);
        success = verification.success;
        if (verification.timedOut) {
          timedOut = true;
        }
        if (verification.error) {
          errorMsg = verification.error;
        }
      }

      const durationMs = Date.now() - startTime;
      const result: EvalResult = {
        taskId: task.id,
        success,
        stepsTaken,
        tokensUsed,
        ...(llmCalls !== undefined ? { llmCalls } : {}),
        ...(cacheHits !== undefined ? { cacheHits } : {}),
        ...(unobservedEditAttempts !== undefined ? { unobservedEditAttempts } : {}),
        ...(timedOut ? { timedOut } : {}),
        durationMs,
        ...(errorMsg ? { error: errorMsg } : {}),
      };

      metrics.addResult(result);
      results.push(result);

      if (!quiet) {
        console.log(`Finished ${task.id} - Success: ${success}`);
      }
    } finally {
      if (!options?.keepArtifactsOnFailure || success) {
        fs.rmSync(sandboxDir, { recursive: true, force: true });
      }
    }
  }

  return { results, metrics };
}

function isMainModule(): boolean {
  return typeof require !== 'undefined' && typeof module !== 'undefined' && require.main === module;
}

async function main() {
  dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

  console.log('Starting Evaluation Harness...\n');
  const { metrics } = await evaluateDataset(localBasicDataset);
  metrics.printSummary();
}

if (isMainModule()) {
  main().catch(console.error);
}
