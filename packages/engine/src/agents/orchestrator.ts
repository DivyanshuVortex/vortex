import { formatContextEvidence } from "../context/evidence";
import { groundReviewFindings } from "../context/grounding";
import { SynthesizerAgent } from "./synthesizer-agent";
import {
  AgentInput,
  AgentContextChunk,
  OrchestratedReview,
  SecurityOutput,
  ArchitectureOutput,
  SynthesisOutput,
  CombinedReviewOutputSchema,
  CombinedReviewOutput,
} from "./types";
import { AgentTool } from "../tools/tool-types";
import { generateStructured } from "../llm/llm-structured";
import { createGeminiClient } from "../llm/llm";
import { GoogleGenAI } from "@google/genai";
import { Prompts } from "@vortex/shared";

/**
 * ReviewOrchestrator — Multi-Agent Review Pipeline
 *
 * Coordinates specialized agents to produce a comprehensive PR review:
 *
 * 1. Batched Security + Architecture Analysis (1 LLM call using Structured Output)
 * 2. Synthesis (1 LLM call)
 */
export class ReviewOrchestrator {
  private synthesizerAgent: SynthesizerAgent;
  private apiKey?: string;
  private tools: AgentTool[] = [];
  private client: GoogleGenAI | null;

  constructor(apiKey?: string, private readonly rootDir = process.cwd()) {
    this.apiKey = apiKey;
    this.client = createGeminiClient(apiKey);
    this.synthesizerAgent = new SynthesizerAgent(apiKey, rootDir);
  }

  /**
   * Register tools across all agents that support self-verification.
   */
  public registerTools(tools: AgentTool[]): void {
    this.tools = tools;
  }

  /**
   * Runs the full multi-agent review pipeline.
   */
  public async runReview(
    diff: string,
    contextChunks: AgentContextChunk[],
    memories?: string[],
    rootDir = this.rootDir
  ): Promise<OrchestratedReview> {
    const startTime = Date.now();

    if (process.env.DEBUG) console.log("\nRunning Batched Security + Architecture Review...");

    const combinedPrompt = [
      Prompts.combinedReviewSystemPrompt,
      `Reviewed diff (JSON):\n${JSON.stringify(diff)}`,
      formatContextEvidence(contextChunks, memories),
    ].join("\n\n");

    let combinedResult: CombinedReviewOutput;
    try {
      combinedResult = await generateStructured<CombinedReviewOutput>(
        this.client,
        combinedPrompt,
        CombinedReviewOutputSchema,
        { label: "ReviewOrchestrator (Batched)", maxValidationRetries: 3, rootDir }
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Review analysis failed: ${message}`);
    }

    const securityOutput: SecurityOutput = {
      findings: groundReviewFindings(combinedResult.securityFindings, rootDir).findings,
      summary: combinedResult.securitySummary,
      riskLevel: combinedResult.securityRiskLevel,
    };

    const architectureOutput: ArchitectureOutput = {
      findings: groundReviewFindings(combinedResult.architectureFindings, rootDir).findings,
      summary: combinedResult.architectureSummary,
      consistencyScore: combinedResult.architectureConsistencyScore,
    };

    if (process.env.DEBUG) {
      console.log(`  Security: ${securityOutput.riskLevel} (${securityOutput.findings.length} findings)`);
      console.log(`  Architecture: ${architectureOutput.consistencyScore} (${architectureOutput.findings.length} findings)`);
      console.log("\nSynthesizing final review...");
    }

    const synthesisInput: AgentInput = {
      diff,
      contextChunks,
      memories,
      previousOutputs: {
        security: securityOutput,
        architecture: architectureOutput,
      },
    };

    const synthesizer = rootDir === this.rootDir ? this.synthesizerAgent : new SynthesizerAgent(this.apiKey, rootDir);
    const synthesisResult = await this.runAgentSafe("SynthesizerAgent", () => synthesizer.run(synthesisInput));

    const synthesisOutput: SynthesisOutput = {
      verdict: (synthesisResult as any).verdict ?? "NEEDS_DISCUSSION",
      summary: synthesisResult.summary,
      criticalIssues: (synthesisResult as any).criticalIssues ?? [],
      suggestions: (synthesisResult as any).suggestions ?? [],
      markdownReport:
        (synthesisResult as any).markdownReport ??
        synthesisResult.summary,
    };

    const durationMs = Date.now() - startTime;

    if (process.env.DEBUG) {
      console.log(`\nReview complete in ${(durationMs / 1000).toFixed(1)}s | Verdict: ${synthesisOutput.verdict}`);
    }

    return {
      verdict: synthesisOutput.verdict,
      markdownReport: synthesisOutput.markdownReport,
      summary: synthesisOutput.summary,
      agentOutputs: {
        security: securityOutput,
        architecture: architectureOutput,
        synthesis: synthesisOutput,
      },
      durationMs,
    };
  }

  /**
   * Runs an agent with error handling — if an agent fails,
   * return a fallback output rather than crashing the entire pipeline.
   */
  private async runAgentSafe(
    agentName: string,
    fn: () => Promise<any>
  ): Promise<any> {
    try {
      return await fn();
    } catch (err) {
      console.error(`\n${agentName} failed:`, err);
      return {
        agentName,
        findings: [],
        summary: `${agentName} encountered an error and could not complete its analysis.`,
      };
    }
  }
}

