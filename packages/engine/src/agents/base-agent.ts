import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { runProcess } from "../tools/process-runner";
import { WorkspaceAccess } from "../tools/workspace-access";
import { GoogleGenAI } from "@google/genai";
import { AgentInput, AgentOutput, AgentRunOutcome, AgentState } from "./types";
import { AgentTool, ToolExecutionResult } from "../tools/tool-types";
import { createGeminiClient, generateWithRetry as sharedGenerateWithRetry } from "../llm/llm";
import { Prompts } from "@vortex/shared";

const DEFAULT_MAX_HISTORY_CHARS = 60_000;
const DEFAULT_RUN_DEADLINE_MS = 20 * 60 * 1000;
const READ_CONCURRENCY_LIMIT = 4;

export interface ExtractedToolCall {
  name: string;
  args: Record<string, string>;
  isXml?: boolean;
  prefix?: string;
  parseError?: string;
}

interface ObservationItem {
  index: number;
  toolName: string;
  output: string;
  readPath?: string;
}

type HistoryEntry =
  | { kind: "message"; text: string }
  | { kind: "observations"; items: ObservationItem[] };

/**
 * BaseAgent - Abstract foundation for all Vortex agents.
 *
 * Provides:
 * - Multi-provider LLM interaction with exponential backoff retry
 * - Structured output parsing (JSON extraction from LLM responses)
 * - State-Machine Orchestration loop (formerly ReAct loop)
 *
 * Subclasses must implement:
 * - `name`: Agent identifier
 * - `systemPrompt`: Instructions for the LLM
 * - `buildPrompt(input)`: Constructs the full prompt from agent input
 * - `parseOutput(raw)`: Parses LLM response into structured output
 */
export abstract class BaseAgent {
  abstract readonly name: string;
  abstract readonly systemPrompt: string;

  protected client: GoogleGenAI | null;
  protected tools: AgentTool[] = [];
  private readonly observedFiles = new Map<string, string>();
  private readonly observedRoots = new Map<string, string>();
  public unobservedEditAttempts = 0;

  /** Maximum tool-calling iterations as an ultimate fallback */
  protected maxToolIterations = 30;

  constructor(apiKey?: string, private readonly rootDir = process.cwd()) {
    this.client = createGeminiClient(apiKey);
  }

  protected get agentRootDir(): string {
    return this.rootDir;
  }

  /**
   * Register tools for the agent to use during execution.
   */
  public registerTools(tools: AgentTool[]): void {
    this.tools = tools;
  }

  /**
   * Main execution entry point.
   * Runs the agent with optional State-Machine tool calling loop.
   */
  public async run(
    input: AgentInput,
    options?: {
      onToolCall?: (toolName: string, args: Record<string, string>) => void;
      onToolResult?: (toolName: string, result: string) => void;
      initialState?: AgentState;
      maxSteps?: number;
      verifyCommand?: string | boolean;
      maxHistoryChars?: number;
      deadlineMs?: number;
    }
  ): Promise<AgentOutput> {
    this.observedFiles.clear();
    this.observedRoots.clear();
    this.unobservedEditAttempts = 0;
    const prompt = this.buildPrompt(input);

    if (options?.maxSteps !== undefined) {
      this.maxToolIterations = options.maxSteps;
    }

    if (this.tools.length > 0 || options?.verifyCommand) {
      const toolSection = this.buildToolSection();
      const fullPrompt = [toolSection, prompt].filter(Boolean).join("\n\n");
      const { rawOutput, runOutcome } = await this.reactLoop(fullPrompt, options);
      const parsed = this.parseOutput(rawOutput);
      return {
        ...parsed,
        runOutcome,
      };
    }

    const signal = options?.deadlineMs === undefined ? undefined : AbortSignal.timeout(options.deadlineMs);
    const rawOutput = await this.generateWithRetry(prompt, 3, signal);
    return this.parseOutput(rawOutput);
  }

  protected abstract buildPrompt(input: AgentInput): string;
  protected abstract parseOutput(rawResponse: string): AgentOutput;

  private hasStandaloneFinalAnswer(response: string): boolean {
    const stripped = response
      .replace(/```[\s\S]*?```/g, "")
      .replace(/`[^`\n]*`/g, "")
      .replace(/<think>[\s\S]*?<\/think>/gi, "")
      .replace(/<state_update>[\s\S]*?<\/state_update>/gi, "")
      .replace(/<([a-zA-Z0-9_]+_)?tool_call>[\s\S]*?<\/\1tool_call>/gi, "");
    return /^[ \t]*FINAL_ANSWER(?:[ \t]*:|[ \t]*$)/m.test(stripped);
  }

  private formatTerminalOutput(latestSummary: string, stopNotice: string): string {
    const trimmed = latestSummary.trim();
    if (!trimmed) {
      return `FINAL_ANSWER: ${stopNotice}`;
    }
    if (trimmed.includes(stopNotice)) {
      return trimmed;
    }
    return `${trimmed}\n\n${stopNotice}`;
  }

  private normalizeModifiedPath(tool: AgentTool | undefined, rawPath: string): string {
    const root = path.resolve(tool?.workspaceRoot ?? this.rootDir);
    return path.relative(root, path.resolve(root, rawPath)).split(path.sep).join("/");
  }

  /**
   * State-Machine Orchestration Loop.
   */
  private async reactLoop(
    prompt: string,
    options?: {
      onToolCall?: (toolName: string, args: Record<string, string>) => void;
      onToolResult?: (toolName: string, result: string) => void;
      initialState?: AgentState;
      verifyCommand?: string | boolean;
      maxHistoryChars?: number;
      deadlineMs?: number;
    }
  ): Promise<{ rawOutput: string; runOutcome: AgentRunOutcome }> {
    const initialPrompt = prompt;
    const historyEntries: HistoryEntry[] = [];
    const maxHistoryChars = options?.maxHistoryChars ?? DEFAULT_MAX_HISTORY_CHARS;
    const deadlineMs = options?.deadlineMs ?? DEFAULT_RUN_DEADLINE_MS;
    const deadlineAt = Date.now() + deadlineMs;
    const deadlineController = new AbortController();
    const deadlineTimer = setTimeout(() => {
      deadlineController.abort(new Error(`Agent run deadline (${deadlineMs}ms) exceeded`));
    }, deadlineMs);

    let iterations = 0;
    let latestSummary = "";
    let planNudged = false;
    let observedOutcomeEvidence = false;

    const state: AgentState = options?.initialState
      ? structuredClone(options.initialState)
      : {
          evidence: { filesRead: [], symbolsObserved: [], dependenciesObserved: [], externalSchemasFound: {}, confidence: "LOW" },
          plan: { steps: [], currentStepIndex: 0, completedSteps: [] },
          execution: { filesModified: [], commandsRun: [], lastError: null, consecutiveFailures: 0 },
          verification: { contractItems: [], passed: [], failed: [] },
          verdict: "IN_PROGRESS",
        };
    state.evidence.filesRead = [...this.observedFiles.keys()];

    const makeIncomplete = (reason: string, summaryOverride?: string): { rawOutput: string; runOutcome: AgentRunOutcome } => {
      state.verdict = "INCOMPLETE";
      return {
        rawOutput: this.formatTerminalOutput(summaryOverride ?? latestSummary, `${reason} Verdict: INCOMPLETE.`),
        runOutcome: {
          status: "INCOMPLETE",
          reason,
          iterations,
          state,
        },
      };
    };

    try {
      while (iterations < this.maxToolIterations) {
        if (Date.now() >= deadlineAt || deadlineController.signal.aborted) {
          return makeIncomplete(`Agent run exceeded deadline of ${deadlineMs}ms.`);
        }

        const boundedPrompt = this.buildBoundedPrompt(initialPrompt, historyEntries, maxHistoryChars);
        const promptWithState = `${boundedPrompt}\n\nCURRENT AGENT STATE:\n\`\`\`json\n${JSON.stringify(state, null, 2)}\n\`\`\`\n\nPlease output your <state_update> and <tool_calls>. If you are completely finished, output FINAL_ANSWER in your response.`;

        let response = await this.generateWithRetry(promptWithState, 3, deadlineController.signal);
        iterations++;

        if (process.env.DEBUG) {
          console.log(`\n[Agent Debug] Raw LLM Response (Iter ${iterations}):\n${response}\n--------------------\n`);
        }

        const hallucinationIndex = response.search(/^(?:\[Tool Response\]|\[System\])/m);
        if (hallucinationIndex !== -1) {
          response = response.substring(0, hallucinationIndex).trim();
        }

        const proseSummary = response
          .replace(/<think>[\s\S]*?<\/think>/gi, "")
          .replace(/<state_update>[\s\S]*?<\/state_update>/gi, "")
          .replace(/<([a-zA-Z0-9_]+_)?tool_call>[\s\S]*?<\/\1tool_call>/gi, "")
          .replace(/<([a-zA-Z0-9_]+_)?tool_call>[\s\S]*$/gi, "")
          .trim();
        if (proseSummary) {
          latestSummary = proseSummary;
        }

        const stateUpdateMatch = response.match(/<state_update>([\s\S]*?)<\/state_update>/i);
        if (stateUpdateMatch && stateUpdateMatch[1]) {
          this.mergeStateUpdate(state, stateUpdateMatch[1]);
        }

        const toolCalls = this.extractToolCalls(response);
        const hasFinalAnswer = this.hasStandaloneFinalAnswer(response);
        if (toolCalls.length === 0 && state.verification.contractItems.length > 0) {
          this.recordOutcomeChecks(state, stateUpdateMatch?.[1] ?? "");
        }

        if (toolCalls.length === 0) {
          if (state.verdict === "INCOMPLETE") {
            return {
              rawOutput: response,
              runOutcome: {
                status: "INCOMPLETE",
                reason: state.execution.lastError || "Agent marked task as INCOMPLETE.",
                iterations,
                state,
              },
            };
          }

          if (hasFinalAnswer) {
            state.verdict = "COMPLETE";
          }

          if (state.verdict !== "COMPLETE") {
            if (!response.trim()) {
              historyEntries.push({
                kind: "message",
                text: `[System] Your response was completely empty. You must emit <state_update> and <tool_calls> or provide FINAL_ANSWER.`,
              });
              continue;
            }

            if (response.includes("<think>") && !response.toLowerCase().includes("final") && !response.toLowerCase().includes("answer")) {
              historyEntries.push({
                kind: "message",
                text: `${response}\n\n[System] You provided a thought block but no tool calls and no FINAL_ANSWER.`,
              });
              continue;
            }

            historyEntries.push({
              kind: "message",
              text: `[System] You did not call a tool and did not state FINAL_ANSWER. You must either call tools or explicitly write "FINAL_ANSWER" to complete the task.`,
            });
            continue;
          }
        } else {
          const executed = await this.executeToolCallsOrdered(toolCalls, deadlineController.signal, options);
          state.evidence.filesRead = [...this.observedFiles.keys()];
          const observationItems: ObservationItem[] = [];
          const modifiedInBatch: Array<{ path: string; atIndex: number }> = [];
          let hasError = false;
          let lastErrorMessage = "";

          for (let i = 0; i < executed.length; i++) {
            const item = executed[i]!;
            const call = toolCalls[i]!;
            const tool = this.tools.find((t) => t.name === call.name);

            let readPath: string | undefined;
            if (item.result.status === "error") {
              hasError = true;
              lastErrorMessage = item.result.output;
            } else {
              if (call.name === "shell_execute") {
                observedOutcomeEvidence = true;
              } else if (tool?.effect === "mutate") {
                observedOutcomeEvidence = false;
              } else if (tool?.effect === "read" && call.name !== "rag_search" && call.name !== "web_search") {
                observedOutcomeEvidence = true;
              }
              const isEditOrWrite =
                call.name === "write_file" ||
                call.name === "file_write" ||
                call.name === "replace_in_file" ||
                call.name === "file_edit";
              if (call.name === "read_file" && call.args.path) {
                readPath = this.normalizeModifiedPath(tool, call.args.path);
              } else if (isEditOrWrite && call.args.path) {
                const modifiedPath = this.normalizeModifiedPath(tool, call.args.path);
                modifiedInBatch.push({ path: modifiedPath, atIndex: i });
                if (!state.execution.filesModified.includes(modifiedPath)) {
                  state.execution.filesModified.push(modifiedPath);
                }
                this.markStepsForPath(state, modifiedPath);
              } else if (call.name === "shell_execute" && call.args.command) {
                state.execution.commandsRun.push(call.args.command);
              }
            }
            observationItems.push({
              index: i + 1,
              toolName: item.name,
              output: item.result.output,
              ...(readPath ? { readPath } : {}),
            });
          }

          if (deadlineController.signal.aborted || Date.now() >= deadlineAt) {
            return makeIncomplete(`Agent run exceeded deadline of ${deadlineMs}ms.`);
          }

          for (const mod of modifiedInBatch) {
            this.compactSupersededReads(historyEntries, mod.path);
            this.compactSupersededObservationItems(observationItems, mod.path, mod.atIndex);
          }

          if (hasError) {
            state.execution.consecutiveFailures += 1;
            state.execution.lastError = lastErrorMessage;
            if (state.execution.consecutiveFailures >= 3) {
              return makeIncomplete(`Stopped after 3 consecutive failing tool batches: ${lastErrorMessage}`);
            }
            if (state.verdict === "COMPLETE") {
              state.verdict = "IN_PROGRESS";
            }
          } else {
            state.execution.consecutiveFailures = 0;
            state.execution.lastError = null;
            if (hasFinalAnswer && state.verdict !== "INCOMPLETE") {
              state.verdict = "COMPLETE";
            }
          }

          historyEntries.push({ kind: "observations", items: observationItems });

          if (state.verdict === "INCOMPLETE") {
            return {
              rawOutput: response,
              runOutcome: {
                status: "INCOMPLETE",
                reason: state.execution.lastError || "Agent marked task as INCOMPLETE.",
                iterations,
                state,
              },
            };
          }
        }

        if (state.verdict === "COMPLETE") {
          const pendingOutcomes = state.verification.contractItems.flatMap((item, i) =>
            toolCalls.length === 0 && observedOutcomeEvidence &&
              state.verification.outcomes?.some(report => report.index === i + 1 && report.status === "PASS")
              ? []
              : [`${i + 1}. ${item}`]
          );
          if (pendingOutcomes.length > 0) {
            const reason = `Task outcomes still need evidence: ${pendingOutcomes.join("; ")}`;
            if (iterations >= this.maxToolIterations) return makeIncomplete(reason);
            state.verdict = "IN_PROGRESS";
            historyEntries.push({
              kind: "message",
              text: `[System] ${reason}\nInspect the resulting diff or run a focused check. Report each outcome in a tool-free terminal response, or mark the task INCOMPLETE.`,
            });
            continue;
          }

          const remainingSteps = state.plan.steps.filter((step) => !state.plan.completedSteps.includes(step));
          if (remainingSteps.length > 0 && !planNudged && iterations < this.maxToolIterations) {
            planNudged = true;
            state.verdict = "IN_PROGRESS";
            historyEntries.push({
              kind: "message",
              text: `[System - Orchestrator Intervention] Explicit plan steps remain uncompleted (${remainingSteps.join("; ")}). Complete any remaining work or emit <step_completed> before providing FINAL_ANSWER.`,
            });
            continue;
          }

          if (options?.verifyCommand) {
            const cmd = typeof options.verifyCommand === "string" ? options.verifyCommand : "npm run build";
            const remainingMs = Math.max(1, deadlineAt - Date.now());
            let verifySuccess = false;
            let verifyOutput = "";
            let verifyCancelled = false;

            try {
              const proc = await runProcess({
                executable: cmd,
                args: [],
                cwd: this.rootDir,
                shell: true,
                timeoutMs: remainingMs,
                maxOutputBytes: 1048576,
                signal: deadlineController.signal,
                excludeEnvKeys: ["NODE_ENV"],
              });
              verifyOutput = [proc.stdout, proc.stderr].filter(Boolean).join("\n");
              verifyCancelled = proc.cancelled || deadlineController.signal.aborted;
              if (proc.timedOut) {
                verifyOutput += (verifyOutput ? "\n" : "") + `Verification command timed out after ${remainingMs}ms.`;
              }
              verifySuccess = proc.exitCode === 0 && !proc.timedOut && !verifyCancelled;
            } catch (e: any) {
              verifyOutput = e?.message ? String(e.message) : String(e);
            }

            if (verifyCancelled || deadlineController.signal.aborted) {
              return makeIncomplete(`Agent run exceeded deadline of ${deadlineMs}ms.`);
            }

            if (verifySuccess) {
              state.verification.passed.push(cmd);
              return {
                rawOutput: response,
                runOutcome: {
                  status: "COMPLETE",
                  reason: "Completed and verification passed.",
                  iterations,
                  state,
                },
              };
            }

            state.verification.failed.push(cmd);
            state.verdict = "IN_PROGRESS";
            historyEntries.push({
              kind: "message",
              text: `[System - Orchestrator Intervention] Verification FAILED for \`${cmd}\`. You must fix these errors before the task can be marked as complete.\nOutput:\n${verifyOutput}`,
            });

            if (iterations >= this.maxToolIterations) {
              return makeIncomplete(`Required verification did not pass for \`${cmd}\`.`);
            }
          } else {
            return {
              rawOutput: response,
              runOutcome: {
                status: "COMPLETE",
                reason: "Agent completed task.",
                iterations,
                state,
              },
            };
          }
        }
      }

      if (Date.now() >= deadlineAt || deadlineController.signal.aborted) {
        return makeIncomplete(`Agent run exceeded deadline of ${deadlineMs}ms.`);
      }

      if (options?.verifyCommand) {
        return makeIncomplete("Required verification did not pass.");
      }

      return makeIncomplete(`Maximum iterations (${this.maxToolIterations}) reached.`);
    } catch (error) {
      if (!deadlineController.signal.aborted) throw error;
      return makeIncomplete(`Agent run exceeded deadline of ${deadlineMs}ms.`);
    } finally {
      clearTimeout(deadlineTimer);
    }
  }

  private compactSupersededObservationItems(
    items: ObservationItem[],
    modifiedPath: string,
    beforeExclusiveIndex = items.length
  ): void {
    for (let i = 0; i < beforeExclusiveIndex; i++) {
      const item = items[i]!;
      if (item.readPath === modifiedPath) {
        item.output = `[Compacted stale read_file output for ${modifiedPath} after edit]`;
        item.readPath = undefined;
      }
    }
  }

  private compactSupersededReads(historyEntries: HistoryEntry[], modifiedPath: string): void {
    for (const entry of historyEntries) {
      if (entry.kind === "observations") {
        this.compactSupersededObservationItems(entry.items, modifiedPath);
      }
    }
  }

  private renderHistoryEntry(entry: HistoryEntry): string {
    if (entry.kind === "message") {
      return entry.text;
    }
    const renderedItems = entry.items
      .map((item) => `\n\n[${item.index}] ${item.toolName} →\n<result>\n${item.output}\n</result>`)
      .join("");
    return `OBSERVATIONS (${entry.items.length} results):${renderedItems}`;
  }

  private buildBoundedPrompt(initialPrompt: string, historyEntries: HistoryEntry[], maxHistoryChars: number): string {
    if (historyEntries.length === 0) {
      return initialPrompt;
    }

    const renderedEntries = historyEntries.map((entry) => this.renderHistoryEntry(entry));
    const totalChars = renderedEntries.reduce((sum, entry) => sum + entry.length + 2, 0);
    if (totalChars <= maxHistoryChars) {
      return `${initialPrompt}\n\n${renderedEntries.join("\n\n")}`;
    }

    const kept: string[] = [];
    let usedChars = 0;
    for (let i = renderedEntries.length - 1; i >= 0; i--) {
      const entry = renderedEntries[i]!;
      const cost = entry.length + 2;
      if (kept.length === 0 && cost > maxHistoryChars) {
        kept.unshift(entry.slice(-maxHistoryChars));
        usedChars = maxHistoryChars;
        break;
      }
      if (usedChars + cost > maxHistoryChars) {
        break;
      }
      kept.unshift(entry);
      usedChars += cost;
    }

    const omittedCount = historyEntries.length - kept.length;
    const omittedChars = totalChars - usedChars;
    const compactionNotice = `[System] Earlier observations compacted (${omittedCount} turns, ${omittedChars} chars omitted).`;
    return `${initialPrompt}\n\n${compactionNotice}\n\n${kept.join("\n\n")}`;
  }

  private async executeToolCallsOrdered(
    toolCalls: ExtractedToolCall[],
    signal: AbortSignal,
    options?: {
      onToolCall?: (toolName: string, args: Record<string, string>) => void;
      onToolResult?: (toolName: string, result: string) => void;
    }
  ): Promise<Array<{ name: string; result: ToolExecutionResult }>> {
    const results: Array<{ name: string; result: ToolExecutionResult }> = new Array(toolCalls.length);

    let index = 0;
    while (index < toolCalls.length) {
      const currentCall = toolCalls[index]!;
      if (currentCall.parseError) {
        options?.onToolCall?.(currentCall.name, currentCall.args);
        const result: ToolExecutionResult = { status: "error", output: currentCall.parseError };
        results[index] = { name: currentCall.name, result };
        options?.onToolResult?.(currentCall.name, result.output);
        index++;
        continue;
      }

      const currentTool = this.tools.find((t) => t.name === currentCall.name);

      if (currentTool?.effect === "read") {
        const readBatchIndices: number[] = [];
        while (index < toolCalls.length) {
          const call = toolCalls[index]!;
          if (call.parseError) break;
          const tool = this.tools.find((t) => t.name === call.name);
          if (tool?.effect !== "read") break;
          readBatchIndices.push(index);
          index++;
        }

        await this.runWithConcurrency(readBatchIndices, READ_CONCURRENCY_LIMIT, async (idx) => {
          const call = toolCalls[idx]!;
          const tool = this.tools.find((t) => t.name === call.name)!;
          options?.onToolCall?.(call.name, call.args);
          const result = await this.invokeTool(tool, call.args, signal);
          results[idx] = { name: call.name, result };
        });

        for (const idx of readBatchIndices) {
          const item = results[idx]!;
          options?.onToolResult?.(item.name, item.result.output);
        }
      } else {
        options?.onToolCall?.(currentCall.name, currentCall.args);
        let result: ToolExecutionResult;
        if (!currentTool) {
          result = { status: "error", output: `Error: Tool "${currentCall.name}" not found.` };
        } else {
          result = await this.invokeTool(currentTool, currentCall.args, signal);
        }
        results[index] = { name: currentCall.name, result };
        options?.onToolResult?.(currentCall.name, result.output);
        index++;
      }
    }

    return results;
  }

  private async invokeTool(
    tool: AgentTool,
    args: Record<string, string>,
    signal: AbortSignal
  ): Promise<ToolExecutionResult> {
    try {
      const isRead = tool.name === "read_file";
      const isEdit = tool.name === "file_edit" || tool.name === "replace_in_file";
      const isWrite = tool.name === "file_write" || tool.name === "write_file";
      const root = path.resolve(tool.workspaceRoot ?? process.cwd());
      let target: string | undefined;
      let key: string | undefined;
      if (args.path && (isRead || isEdit || isWrite)) {
        const access = new WorkspaceAccess(root);
        target = isRead ? access.resolveRead(args.path) : access.resolveWrite(args.path);
        key = path.relative(root, path.resolve(root, args.path)).split(path.sep).join("/");
        if (isEdit || (isWrite && fs.existsSync(target))) {
          const hash = fs.existsSync(target) ? this.hashFile(target) : undefined;
          if (!hash || this.observedFiles.get(key) !== hash || this.observedRoots.get(key) !== root) {
            this.unobservedEditAttempts++;
            return {
              status: "error",
              output: `Error: Read-before-edit policy requires reading '${args.path}' before modifying it.`,
            };
          }
        }
      }
      const result = tool.executeStructured
        ? await tool.executeStructured(args, signal)
        : { status: "ok" as const, output: await tool.execute(args) };
      if (result.status === "ok" && target && key !== undefined) {
        this.observedFiles.set(key, this.hashFile(target));
        this.observedRoots.set(key, root);
      }
      return result;
    } catch (err) {
      return { status: "error", output: `Error executing tool: ${err}` };
    }
  }

  private hashFile(target: string): string {
    return createHash("sha1").update(fs.readFileSync(target)).digest("hex");
  }

  private async runWithConcurrency<T>(
    items: T[],
    limit: number,
    worker: (item: T) => Promise<void>
  ): Promise<void> {
    let cursor = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (cursor < items.length) {
        const nextIndex = cursor++;
        await worker(items[nextIndex]!);
      }
    });
    await Promise.all(workers);
  }

  private markPlanStepCompleted(state: AgentState, rawStep: string): void {
    const trimmed = rawStep.trim();
    if (!trimmed) return;

    let resolvedStep = trimmed;
    if (/^\d+$/.test(trimmed)) {
      const index = Number(trimmed) - 1;
      const matched = state.plan.steps[index];
      if (matched) {
        resolvedStep = matched;
      }
    }

    if (!state.plan.completedSteps.includes(resolvedStep)) {
      state.plan.completedSteps.push(resolvedStep);
    }

    if (state.plan.steps.length > 0) {
      const firstRemaining = state.plan.steps.findIndex((step) => !state.plan.completedSteps.includes(step));
      state.plan.currentStepIndex = firstRemaining === -1 ? state.plan.steps.length : firstRemaining;
    } else {
      state.plan.currentStepIndex = state.plan.completedSteps.length;
    }
  }

  private markStepsForPath(state: AgentState, normalizedPath: string): void {
    if (!normalizedPath || state.plan.steps.length === 0) return;
    const escaped = normalizedPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pathPattern = new RegExp(`(?:^|[\\s\`'"(/])${escaped}(?:$|[\\s\`'"),:])`);
    for (const step of state.plan.steps) {
      if (pathPattern.test(step)) {
        this.markPlanStepCompleted(state, step);
      }
    }
  }

  private mergeStateUpdate(state: AgentState, xml: string) {
    const evidenceAddedMatches = xml.match(/<evidence_added>([\s\S]*?)<\/evidence_added>/gi);
    if (evidenceAddedMatches) {
      for (const block of evidenceAddedMatches) {
        const symMatch = block.match(/<symbol>(.*?)<\/symbol>/i);
        if (symMatch && symMatch[1] && !state.evidence.symbolsObserved.includes(symMatch[1].trim())) {
          state.evidence.symbolsObserved.push(symMatch[1].trim());
        }
        const depMatch = block.match(/<dependency>(.*?)<\/dependency>/i);
        if (depMatch && depMatch[1] && !state.evidence.dependenciesObserved.includes(depMatch[1].trim())) {
          state.evidence.dependenciesObserved.push(depMatch[1].trim());
        }
      }
    }

    const confidenceMatch = xml.match(/<confidence>(LOW|MEDIUM|HIGH)<\/confidence>/i);
    if (confidenceMatch && confidenceMatch[1]) {
      state.evidence.confidence = confidenceMatch[1].toUpperCase() as any;
    }

    for (const stepCompletedMatch of xml.matchAll(/<step_completed>([\s\S]*?)<\/step_completed>/gi)) {
      if (stepCompletedMatch[1]) {
        this.markPlanStepCompleted(state, stepCompletedMatch[1]);
      }
    }

    const verdictMatch = xml.match(/<verdict>(IN_PROGRESS|COMPLETE|INCOMPLETE)<\/verdict>/i);
    if (verdictMatch && verdictMatch[1]) {
      state.verdict = verdictMatch[1].toUpperCase() as any;
    }
  }

  private recordOutcomeChecks(state: AgentState, xml: string): void {
    const reports = new Map<number, NonNullable<AgentState["verification"]["outcomes"]>[number]>();
    for (const [, block = ""] of xml.matchAll(/<outcome_check>([\s\S]*?)<\/outcome_check>/gi)) {
      const index = Number(block.match(/<index>\s*(\d+)\s*<\/index>/i)?.[1]);
      const status = block.match(/<status>\s*(PASS|FAIL|UNVERIFIED)\s*<\/status>/)?.[1];
      const evidence = block.match(/<evidence>([\s\S]*?)<\/evidence>/i)?.[1]?.trim();
      if (!Number.isInteger(index) || index < 1 || index > state.verification.contractItems.length) continue;
      if (status !== "PASS" && status !== "FAIL" && status !== "UNVERIFIED") continue;
      if (status === "PASS" && !evidence) continue;
      reports.set(index, { index, status, evidence: evidence?.slice(0, 600) ?? "" });
    }
    state.verification.outcomes = [...reports.values()];
  }

  /**
   * Decode XML content: strip CDATA wrappers and unescape XML entities in a single pass.
   */
  protected decodeXmlContent(value: string): string {
    let decoded = value;
    const cdataMatch = decoded.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
    if (cdataMatch && cdataMatch[1] !== undefined) {
      decoded = cdataMatch[1];
    }
    const entities: Record<string, string> = {
      lt: "<",
      gt: ">",
      amp: "&",
      quot: '"',
      apos: "'",
    };
    return decoded.replace(/&(lt|gt|amp|quot|apos);/g, (_, entity: string) => entities[entity]!);
  }

  private findClosingTag(str: string, tag: string, fromIndex: number): { contentEnd: number; afterClose: number } | null {
    let depth = 1;
    let cursor = fromIndex;
    const openTag = `<${tag}>`;
    const closeTag = `</${tag}>`;

    while (cursor < str.length) {
      if (str.startsWith("<![CDATA[", cursor)) {
        const cdataEnd = str.indexOf("]]>", cursor + 9);
        cursor = cdataEnd === -1 ? str.length : cdataEnd + 3;
        continue;
      }

      const nextClose = str.indexOf(closeTag, cursor);
      if (nextClose === -1) return null;

      const nextOpen = str.indexOf(openTag, cursor);
      if (nextOpen !== -1 && nextOpen < nextClose) {
        depth++;
        cursor = nextOpen + openTag.length;
      } else {
        depth--;
        if (depth === 0) {
          return { contentEnd: nextClose, afterClose: nextClose + closeTag.length };
        }
        cursor = nextClose + closeTag.length;
      }
    }

    return null;
  }

  private findMismatchedClosingTag(str: string, fromIndex: number): string | null {
    let cursor = fromIndex;
    while (cursor < str.length) {
      const wsMatch = str.slice(cursor).match(/^\s+/);
      if (wsMatch) {
        cursor += wsMatch[0].length;
        continue;
      }
      if (str.startsWith("<![CDATA[", cursor)) {
        const cdataEnd = str.indexOf("]]>", cursor + 9);
        if (cdataEnd === -1) return null;
        cursor = cdataEnd + 3;
        continue;
      }
      const closeMatch = str.slice(cursor).match(/^<\/([a-zA-Z0-9_]+)>/);
      return closeMatch?.[1] ?? null;
    }
    return null;
  }

  private preserveMultilineArgValue(rawValue: string): string {
    return rawValue.replace(/^\r?\n/, "").replace(/\r?\n[ \t]*$/, "");
  }

  private parseXmlToolBlock(blockContent: string, prefix: string): ExtractedToolCall | null {
    let name = "";
    const leadingNameMatch = blockContent.match(/^\s*([a-zA-Z0-9_]+)\s*(?=<|$)/);
    if (leadingNameMatch && leadingNameMatch[1]) {
      name = leadingNameMatch[1].trim();
    }

    const args: Record<string, string> = {};
    let pendingArgKey: string | null = null;
    let pos = 0;

    while (pos < blockContent.length) {
      const openIdx = blockContent.indexOf("<", pos);
      if (openIdx === -1) break;

      if (blockContent.startsWith("<![CDATA[", openIdx)) {
        const cdataEnd = blockContent.indexOf("]]>", openIdx + 9);
        pos = cdataEnd === -1 ? blockContent.length : cdataEnd + 3;
        continue;
      }

      const tagMatch = blockContent.slice(openIdx).match(/^<([a-zA-Z0-9_]+)>/);
      if (!tagMatch || !tagMatch[1]) {
        pos = openIdx + 1;
        continue;
      }

      const tagName = tagMatch[1];
      const contentStart = openIdx + tagMatch[0].length;
      const closing = this.findClosingTag(blockContent, tagName, contentStart);
      if (!closing) {
        const mismatchedClose = this.findMismatchedClosingTag(blockContent, contentStart);
        const toolLabel = name ? ` for '${name}'` : "";
        const foundDetail = mismatchedClose ? ` (found </${mismatchedClose}> instead)` : "";
        return {
          name: name || "malformed_tool_call",
          args,
          isXml: true,
          prefix,
          parseError: `Error: Malformed XML in <tool_call>${toolLabel}: <${tagName}> was not closed with </${tagName}>${foundDetail}. Resend the call with matching tags. For code, use <${tagName}><![CDATA[code]]></${tagName}> and keep edits short.`,
        };
      }

      const rawValue = blockContent.slice(contentStart, closing.contentEnd);
      pos = closing.afterClose;

      if (
        tagName === "name" ||
        tagName === "tool_name" ||
        (prefix && (tagName === `${prefix}name` || tagName === `${prefix}tool_name`))
      ) {
        name = this.decodeXmlContent(rawValue.trim());
        continue;
      }

      if (tagName === "arg_key" || (prefix && tagName === `${prefix}arg_key`)) {
        pendingArgKey = this.decodeXmlContent(rawValue.trim());
        continue;
      }

      if (tagName === "arg_value" || (prefix && tagName === `${prefix}arg_value`)) {
        if (pendingArgKey) {
          const rawArg =
            pendingArgKey === "content" || pendingArgKey === "target" || pendingArgKey === "replacement"
              ? this.preserveMultilineArgValue(rawValue)
              : rawValue.trim();
          args[pendingArgKey] = this.decodeXmlContent(rawArg);
          pendingArgKey = null;
        }
        continue;
      }

      if (tagName !== "tool_call") {
        const trimmedValue =
          tagName === "content" || tagName === "target" || tagName === "replacement"
            ? this.preserveMultilineArgValue(rawValue)
            : rawValue.trim();
        args[tagName] = this.decodeXmlContent(trimmedValue);
      }
    }

    if (!name) return null;
    return { name, args, isXml: true, prefix };
  }

  private normalizeJsonArgs(rawArgs: unknown): Record<string, string> {
    if (!rawArgs) return {};
    let obj = rawArgs;
    if (typeof obj === "string") {
      try {
        obj = JSON.parse(obj);
      } catch {
        return {};
      }
    }
    if (typeof obj !== "object" || obj === null || Array.isArray(obj)) {
      return {};
    }
    const normalized: Record<string, string> = {};
    for (const [key, val] of Object.entries(obj)) {
      if (val === undefined || val === null) continue;
      normalized[key] = typeof val === "string" ? val : String(val);
    }
    return normalized;
  }

  private extractCallsFromJsonValue(parsed: any): ExtractedToolCall[] {
    const calls: ExtractedToolCall[] = [];
    const items = Array.isArray(parsed) ? parsed : [parsed];

    for (const item of items) {
      if (!item || typeof item !== "object") continue;

      if (Array.isArray(item.tool_calls)) {
        calls.push(...this.extractCallsFromJsonValue(item.tool_calls));
        continue;
      }

      if (item.tool_call && typeof item.tool_call === "object" && item.tool_call.name) {
        calls.push({
          name: String(item.tool_call.name),
          args: this.normalizeJsonArgs(item.tool_call.args ?? item.tool_call.arguments ?? item.tool_call.parameters),
        });
        continue;
      }

      const extractedName = item.name || item.function?.name;
      if (extractedName && extractedName !== "FINAL_ANSWER") {
        const extractedArgs = item.args ?? item.parameters ?? item.arguments ?? item.function?.arguments;
        calls.push({
          name: String(extractedName),
          args: this.normalizeJsonArgs(extractedArgs),
        });
      }
    }

    return calls;
  }

  protected extractToolCalls(response: string): ExtractedToolCall[] {
    const cleanResponse = response
      .replace(/<think>[\s\S]*?<\/think>/g, "")
      .replace(/<state_update>[\s\S]*?<\/state_update>/gi, "")
      .trim();

    const xmlCalls: ExtractedToolCall[] = [];
    const xmlRegex = /<([a-zA-Z0-9_]+_)?tool_call>([\s\S]*?)<\/\1tool_call>/g;
    let xmlMatch: RegExpExecArray | null;
    while ((xmlMatch = xmlRegex.exec(cleanResponse)) !== null) {
      const prefix = xmlMatch[1] || "";
      const blockContent = xmlMatch[2] || "";
      const parsed = this.parseXmlToolBlock(blockContent, prefix);
      if (parsed) {
        xmlCalls.push(parsed);
      }
    }

    const remainingAfterXml = cleanResponse.replace(xmlRegex, "").replace(/```[\s\S]*?```/g, "");
    const unclosedToolCallMatch = remainingAfterXml.match(/<([a-zA-Z0-9_]+_)?tool_call>([\s\S]*)$/);
    if (unclosedToolCallMatch) {
      const prefix = unclosedToolCallMatch[1] || "";
      const partialBlock = unclosedToolCallMatch[2] || "";
      const partialParsed = this.parseXmlToolBlock(partialBlock, prefix);
      xmlCalls.push({
        name: partialParsed?.name || "malformed_tool_call",
        args: {},
        isXml: true,
        prefix,
        parseError: `Error: Malformed XML: unclosed <${prefix}tool_call> tag (missing </${prefix}tool_call>). Your output may have been truncated; keep edits small or split into smaller tool calls.`,
      });
    }

    if (xmlCalls.length > 0) return xmlCalls;

    const jsonBlockMatch = cleanResponse.match(/```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/);
    const cleaned = jsonBlockMatch && jsonBlockMatch[1] ? jsonBlockMatch[1] : cleanResponse;

    let toParse = cleaned.trim();
    if (toParse.startsWith("{") && toParse.endsWith("}") && toParse.includes("}{")) {
      toParse = `[${toParse.replace(/\}\s*\{/g, "},{")}]`;
    }

    try {
      const parsedObj = JSON.parse(toParse);
      const jsonCalls = this.extractCallsFromJsonValue(parsedObj);
      if (jsonCalls.length > 0) return jsonCalls;
    } catch {
      // Fall through to object extraction
    }

    const objectMatch = cleaned.match(/\{[\s\S]*\}/);
    if (objectMatch) {
      try {
        const parsed = JSON.parse(objectMatch[0]);
        const jsonCalls = this.extractCallsFromJsonValue(parsed);
        if (jsonCalls.length > 0) return jsonCalls;
      } catch {
        // Fall through
      }
    }

    return [];
  }

  private buildToolSection(): string {
    if (this.tools.length === 0) return "";

    const toolDescriptions = this.tools
      .map((tool) => `- **${tool.name}**: ${tool.description}`)
      .join("\n");

    return "## Available Tools\n" + Prompts.baseAgentTools(toolDescriptions);
  }

  protected async generateWithRetry(prompt: string, retries = 3, signal?: AbortSignal): Promise<string> {
    return sharedGenerateWithRetry(this.client, prompt, {
      retries,
      label: this.name,
      rootDir: this.rootDir,
      signal,
      systemPrompt: this.systemPrompt,
    });
  }

  protected extractJSON<T>(response: string): T | null {
    try {
      return JSON.parse(response) as T;
    } catch {
      let cleaned = response;
      const jsonBlockMatch = cleaned.match(/```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/);
      if (jsonBlockMatch && jsonBlockMatch[1]) {
        cleaned = jsonBlockMatch[1];
      }
      const objectMatch = cleaned.match(/\{[\s\S]*\}/);
      if (objectMatch) {
        try {
          return JSON.parse(objectMatch[0]) as T;
        } catch {
          return null;
        }
      }
      return null;
    }
  }
}
