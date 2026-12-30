import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { WorkspaceAccess } from "../tools/workspace-access";
import { GoogleGenAI } from "@google/genai";
import { AgentInput, AgentOutput, AgentState } from "./types";
import { AgentTool, ToolExecutionResult } from "../tools/tool-types";
import { createGeminiClient, generateWithRetry as sharedGenerateWithRetry } from "../llm";
import { Prompts } from "@vortex/shared";

const DEFAULT_MAX_HISTORY_CHARS = 60_000;
const DEFAULT_RUN_DEADLINE_MS = 20 * 60 * 1000;
const READ_CONCURRENCY_LIMIT = 4;

export interface ExtractedToolCall {
  name: string;
  args: Record<string, string>;
  isXml?: boolean;
  prefix?: string;
}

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

  constructor(apiKey?: string) {
    this.client = createGeminiClient(apiKey);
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
    let fullPrompt = `${this.systemPrompt}\n\n${prompt}`;

    if (options?.maxSteps !== undefined) {
      this.maxToolIterations = options.maxSteps;
    }

    if (this.tools.length > 0 || options?.verifyCommand) {
      fullPrompt += this.buildToolSection();
      const rawOutput = await this.reactLoop(fullPrompt, options);
      return this.parseOutput(rawOutput);
    }

    const rawOutput = await this.generateWithRetry(fullPrompt);
    return this.parseOutput(rawOutput);
  }

  protected abstract buildPrompt(input: AgentInput): string;
  protected abstract parseOutput(rawResponse: string): AgentOutput;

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
  ): Promise<string> {
    const initialPrompt = prompt;
    const historyEntries: string[] = [];
    const maxHistoryChars = options?.maxHistoryChars ?? DEFAULT_MAX_HISTORY_CHARS;
    const deadlineMs = options?.deadlineMs ?? DEFAULT_RUN_DEADLINE_MS;
    const deadlineAt = Date.now() + deadlineMs;
    const deadlineController = new AbortController();
    const deadlineTimer = setTimeout(() => {
      deadlineController.abort(new Error(`Agent run deadline (${deadlineMs}ms) exceeded`));
    }, deadlineMs);

    let iterations = 0;
    let verificationPassed = false;

    const state: AgentState = options?.initialState || {
      evidence: { filesRead: [], symbolsObserved: [], dependenciesObserved: [], externalSchemasFound: {}, confidence: "LOW" },
      plan: { steps: [], currentStepIndex: 0, completedSteps: [] },
      execution: { filesModified: [], commandsRun: [], lastError: null, consecutiveFailures: 0 },
      verification: { contractItems: [], passed: [], failed: [] },
      verdict: "IN_PROGRESS",
    };

    try {
      while (iterations < this.maxToolIterations) {
        if (Date.now() >= deadlineAt || deadlineController.signal.aborted) {
          state.verdict = "INCOMPLETE";
          return `FINAL_ANSWER: Agent run exceeded deadline of ${deadlineMs}ms. Verdict: INCOMPLETE.`;
        }

        const boundedPrompt = this.buildBoundedPrompt(initialPrompt, historyEntries, maxHistoryChars);
        const promptWithState = `${boundedPrompt}\n\nCURRENT AGENT STATE:\n\`\`\`json\n${JSON.stringify(state, null, 2)}\n\`\`\`\n\nPlease output your <state_update> and <tool_calls>. If you are completely finished, output FINAL_ANSWER in your response.`;

        let response = await this.generateWithRetry(promptWithState);

        if (process.env.DEBUG) {
          console.log(`\n[Agent Debug] Raw LLM Response (Iter ${iterations}):\n${response}\n--------------------\n`);
        }

        const hallucinationIndex = response.search(/^(?:\[Tool Response\]|\[System\])/m);
        if (hallucinationIndex !== -1) {
          response = response.substring(0, hallucinationIndex).trim();
        }

        const stateUpdateMatch = response.match(/<state_update>([\s\S]*?)<\/state_update>/i);
        if (stateUpdateMatch && stateUpdateMatch[1]) {
          this.mergeStateUpdate(state, stateUpdateMatch[1]);
        }

        if (state.evidence.confidence === "LOW" && state.plan.steps.length > 0) {
          historyEntries.push(
            `[System - Orchestrator Intervention] You attempted to progress to planning but your confidence is LOW. You must gather more evidence before proceeding.`
          );
          state.plan.steps = [];
          iterations++;
          continue;
        }

        const toolCalls = this.extractToolCalls(response);

        if (!toolCalls || toolCalls.length === 0) {
          if (response.includes("FINAL_ANSWER")) {
            if (!options?.verifyCommand || state.verdict === "INCOMPLETE") return response;
            state.verdict = "COMPLETE";
          }

          if (state.verdict !== "COMPLETE" && state.verdict !== "INCOMPLETE") {
            if (!response.trim()) {
              historyEntries.push(`[System] Your response was completely empty. You must emit <state_update> and <tool_calls> or provide FINAL_ANSWER.`);
              iterations++;
              continue;
            }

            if (response.includes("<think>") && !response.toLowerCase().includes("final") && !response.toLowerCase().includes("answer")) {
              historyEntries.push(`${response}\n\n[System] You provided a thought block but no tool calls and no FINAL_ANSWER.`);
              iterations++;
              continue;
            }

            historyEntries.push(`[System] You did not call a tool and did not state FINAL_ANSWER. You must either call tools or explicitly write "FINAL_ANSWER" to complete the task.`);
            iterations++;
            continue;
          }
        }

        const executed = await this.executeToolCallsOrdered(toolCalls, deadlineController.signal, options);
        state.evidence.filesRead = [...this.observedFiles.keys()];
        let toolResultsPrompts = "";
        let hasError = false;
        let lastErrorMessage = "";

        for (let i = 0; i < executed.length; i++) {
          const item = executed[i]!;
          if (item.result.status === "error") {
            hasError = true;
            lastErrorMessage = item.result.output;
          }
          toolResultsPrompts += `\n\n[${i + 1}] ${item.name} →\n<result>\n${item.result.output}\n</result>`;
        }

        if (hasError) {
          state.execution.consecutiveFailures += 1;
          state.execution.lastError = lastErrorMessage;
          if (state.execution.consecutiveFailures >= 3) {
            state.verdict = "INCOMPLETE";
            historyEntries.push(
              `OBSERVATIONS (${toolCalls.length} results):${toolResultsPrompts}\n\n[System - Orchestrator Intervention] You have failed 3 consecutive times with the same or similar errors. The task is blocked. Verdict set to INCOMPLETE. Provide your FINAL_ANSWER.`
            );
            iterations++;
            continue;
          }
        } else {
          state.execution.consecutiveFailures = 0;
          state.execution.lastError = null;
        }

        if (toolCalls.length > 0) {
          historyEntries.push(`OBSERVATIONS (${toolCalls.length} results):${toolResultsPrompts}`);
        }

        if (state.verdict === "COMPLETE") {
          if (options?.verifyCommand) {
            const cmd = typeof options.verifyCommand === "string" ? options.verifyCommand : "npm run build";
            let verifySuccess = false;
            let verifyOutput = "";
            try {
              const { execSync } = require("child_process");
              const env = { ...process.env };
              delete env.NODE_ENV;
              verifyOutput = execSync(cmd, { encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"], env });
              verifySuccess = true;
            } catch (e: any) {
              verifyOutput = (e.stdout ? e.stdout.toString() : "") + "\n" + (e.stderr ? e.stderr.toString() : e.message);
            }
            verificationPassed = verifySuccess;
            if (verifySuccess) {
              if (response.includes("FINAL_ANSWER")) return response;
              historyEntries.push(
                `[System - Orchestrator Intervention] You marked the task as COMPLETE. Verification succeeded.\nOutput:\n${verifyOutput}\n\nTask is verified as complete.`
              );
              break;
            } else {
              state.verdict = "IN_PROGRESS";
              historyEntries.push(
                `[System - Orchestrator Intervention] Verification FAILED for \`${cmd}\`. You must fix these errors before the task can be marked as complete.\nOutput:\n${verifyOutput}`
              );
            }
          } else {
            if (response.includes("FINAL_ANSWER")) return response;
            historyEntries.push(`[System] Orchestrator determined verdict is ${state.verdict}. Providing final response.`);
            break;
          }
        } else if (state.verdict === "INCOMPLETE") {
          if (response.includes("FINAL_ANSWER")) return response;
          historyEntries.push(`[System] Orchestrator determined verdict is ${state.verdict}. Providing final response.`);
          break;
        }
        iterations++;
      }

      if (Date.now() >= deadlineAt || deadlineController.signal.aborted) {
        return `FINAL_ANSWER: Agent run exceeded deadline of ${deadlineMs}ms. Verdict: INCOMPLETE.`;
      }

      if (options?.verifyCommand && !verificationPassed) {
        return "FINAL_ANSWER: Required verification did not pass. Verdict: INCOMPLETE.";
      }

      const finalBoundedPrompt =
        this.buildBoundedPrompt(initialPrompt, historyEntries, maxHistoryChars) +
        "\n\n[System] Maximum iterations or Orchestrator constraint reached. Please provide your FINAL_ANSWER now.";
      return this.generateWithRetry(finalBoundedPrompt);
    } finally {
      clearTimeout(deadlineTimer);
    }
  }

  private buildBoundedPrompt(initialPrompt: string, historyEntries: string[], maxHistoryChars: number): string {
    if (historyEntries.length === 0) {
      return initialPrompt;
    }

    const totalChars = historyEntries.reduce((sum, entry) => sum + entry.length + 2, 0);
    if (totalChars <= maxHistoryChars) {
      return `${initialPrompt}\n\n${historyEntries.join("\n\n")}`;
    }

    const kept: string[] = [];
    let usedChars = 0;
    for (let i = historyEntries.length - 1; i >= 0; i--) {
      const entry = historyEntries[i]!;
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
      const currentTool = this.tools.find((t) => t.name === currentCall.name);

      if (currentTool?.effect === "read") {
        const readBatchIndices: number[] = [];
        while (index < toolCalls.length) {
          const call = toolCalls[index]!;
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

    const stepCompletedMatch = xml.match(/<step_completed>(.*?)<\/step_completed>/i);
    if (stepCompletedMatch && stepCompletedMatch[1]) {
      if (!state.plan.completedSteps.includes(stepCompletedMatch[1].trim())) {
        state.plan.completedSteps.push(stepCompletedMatch[1].trim());
        state.plan.currentStepIndex++;
      }
    }

    const verdictMatch = xml.match(/<verdict>(IN_PROGRESS|COMPLETE|INCOMPLETE)<\/verdict>/i);
    if (verdictMatch && verdictMatch[1]) {
      state.verdict = verdictMatch[1].toUpperCase() as any;
    }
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
        pos = contentStart;
        continue;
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
          args[pendingArgKey] = this.decodeXmlContent(rawValue.trim());
          pendingArgKey = null;
        }
        continue;
      }

      if (tagName !== "tool_call") {
        const trimmedValue =
          tagName === "content" ? rawValue.replace(/^\n/, "").replace(/\n\s*$/, "") : rawValue.trim();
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

    return "\n\n## Available Tools\n" + Prompts.baseAgentTools(toolDescriptions);
  }

  protected async generateWithRetry(prompt: string, retries = 3): Promise<string> {
    return sharedGenerateWithRetry(this.client, prompt, {
      retries,
      label: this.name,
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
