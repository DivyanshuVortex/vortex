import { GoogleGenAI } from "@google/genai";
import { ReviewOrchestrator } from "../agents/orchestrator";
import { OrchestratedReview, AgentContextChunk } from "../agents/types";
import { createGeminiClient, generateWithRetry } from "../llm/llm";
import { execSync } from "child_process";
import * as crypto from "crypto";
import { Prompts } from "@vortex/shared";
import { formatContextEvidence, type ContextChunk } from "./evidence";

export class IntelligenceAgent {
  private client: GoogleGenAI | null;
  private orchestrator: ReviewOrchestrator;

  constructor(apiKey?: string, private readonly rootDir = process.cwd()) {
    this.client = createGeminiClient(apiKey);
    this.orchestrator = new ReviewOrchestrator(apiKey, rootDir);
  }

  private async callLLM(prompt: string, cacheOpts?: { commitHash?: string, retrievalContextHash?: string, bypassCache?: boolean }): Promise<string> {
    const enabled = !cacheOpts?.bypassCache;
    return generateWithRetry(this.client, prompt, {
      label: "IntelligenceAgent",
      rootDir: this.rootDir,
      cache: {
        enabled,
        commitHash: cacheOpts?.commitHash,
        retrievalContextHash: cacheOpts?.retrievalContextHash
      }
    });
  }

  private getCurrentCommitHash(): string {
    try {
      const hash = execSync("git rev-parse HEAD", { stdio: ['pipe', 'pipe', 'ignore'] }).toString().trim();
      const isDirty = execSync("git status --porcelain", { stdio: ['pipe', 'pipe', 'ignore'] }).toString().trim().length > 0;
      return isDirty ? `${hash}-dirty` : hash;
    } catch {
      return "unknown";
    }
  }

  private computeChunksHash(chunks: readonly ContextChunk[]): string {
    if (!chunks || chunks.length === 0) return "";
    return crypto.createHash("sha256").update(chunks.map(c => c.id || c.file).join("|")).digest("hex");
  }

  /**
   * Extracts search queries (keywords, function names, classes) from a PR diff.
   */
  async extractSearchQueriesFromDiff(diff: string): Promise<string[]> {
    const prompt = Prompts.extractSearchQueries(diff);

    try {
      let result = await this.callLLM(prompt, { bypassCache: true });
      if (result.startsWith("\`\`\`")) {
        result = result.replace(/^\`\`\`[a-z]*\n/, "").replace(/\n\`\`\`$/, "");
      }
      const queries = JSON.parse(result);
      if (Array.isArray(queries)) {
        return queries;
      }
      return [];
    } catch (err) {
      console.warn("Failed to extract queries from diff:", err);
      return [];
    }
  }

  /**
   * Extracts web search queries from a task description.
   */
  async extractWebSearchQueries(task: string): Promise<string[]> {
    const prompt = Prompts.extractWebSearchQueries(task);

    try {
      let result = await this.callLLM(prompt, { bypassCache: true });
      if (result.startsWith("\`\`\`")) {
        result = result.replace(/^\`\`\`[a-z]*\n/, "").replace(/\n\`\`\`$/, "");
      }
      const queries: unknown = JSON.parse(result);
      if (!Array.isArray(queries)) return [];
      return [...new Set(queries.flatMap(query =>
        typeof query === "string" && query.trim() ? [query.trim().slice(0, 400)] : []
      ))].slice(0, 2);
    } catch (err) {
      console.warn("Failed to extract web search queries:", err);
      return [];
    }
  }

  /**
   * Expands a single query into 3-5 variants for better retrieval recall.
   */
  async expandQuery(query: string): Promise<string[]> {
    const prompt = `You are a search query expansion assistant.
Given the user query, generate 3-5 distinct, highly relevant search queries that capture different keywords or ways to express the intent.
Return ONLY a valid JSON array of strings.
Query: "${query}"`;

    try {
      let result = await this.callLLM(prompt, { bypassCache: false });
      if (result.startsWith("\`\`\`")) {
        result = result.replace(/^\`\`\`[a-z]*\n/, "").replace(/\n\`\`\`$/, "");
      }
      const queries = JSON.parse(result);
      if (Array.isArray(queries)) {
        return Array.from(new Set([query, ...queries])).slice(0, 5);
      }
      return [query];
    } catch (err) {
      console.warn("Failed to expand query:", err);
      return [query];
    }
  }

  public async generateIssueAnalysis(issueTitle: string, issueBody: string, comments: any[], relevantContext: readonly ContextChunk[]): Promise<string> {
    const contextStr = formatContextEvidence(relevantContext);
    const commentsStr = comments.map((c, i) => `Comment ${i + 1} (@${c.user?.login}): ${c.body}`).join('\n');
    const prompt = Prompts.issueAnalysis(issueTitle, issueBody, commentsStr, contextStr);
    return this.callLLM(prompt, {
      commitHash: this.getCurrentCommitHash(),
      retrievalContextHash: this.computeChunksHash(relevantContext)
    });
  }



  async answerQueryWithContext(query: string, chunks: readonly ContextChunk[], memories?: readonly string[]): Promise<string> {
    const prompt = Prompts.answerQuery(query, formatContextEvidence(chunks, memories));

    return await this.callLLM(prompt, {
      commitHash: this.getCurrentCommitHash(),
      retrievalContextHash: this.computeChunksHash(chunks)
    });
  }

  /**
   * Generates a detailed execution plan for a given task and context.
   * This is used to pre-plan autonomous agent runs.
   */
  public async generateExecutionPlan(task: string, contextChunks: readonly ContextChunk[]): Promise<string> {
    const prompt = Prompts.executionPlan(task, formatContextEvidence(contextChunks, [], this.rootDir, 24 * 1024));

    let result = await this.callLLM(prompt, {
      commitHash: this.getCurrentCommitHash(),
      retrievalContextHash: this.computeChunksHash(contextChunks)
    });

    if (result.startsWith("\`\`\`")) {
      result = result.replace(/^\`\`\`[a-z]*\n/, "").replace(/\n\`\`\`$/, "");
    }
    return result;
  }

  /**
   * Generates a multi-agent code review using the ReviewOrchestrator.
   *
   * This is the upgraded version of generateRAGReview that uses:
   * - SecurityAgent: Scans for vulnerabilities
   * - ArchitectureAgent: Checks pattern consistency
   * - SynthesizerAgent: Combines findings into final verdict
   *
   * @param diff - The raw PR diff
   * @param chunks - Relevant codebase chunks from hybrid retrieval
   * @param memories - Optional relevant memories from past reviews
   * @returns Full OrchestratedReview with individual agent outputs
   */
  async generateMultiAgentReview(
    diff: string,
    chunks: readonly ContextChunk[],
    memories?: string[],
    rootDir = this.rootDir
  ): Promise<OrchestratedReview> {
    const contextChunks: AgentContextChunk[] = chunks.map((c) => ({
      file: c.file,
      symbolPath: c.symbolPath || "anonymous",
      content: c.content,
      kind: c.kind || "unknown",
      startLine: c.startLine,
      endLine: c.endLine,
    }));

    return this.orchestrator.runReview(diff, contextChunks, memories, rootDir);
  }
}
