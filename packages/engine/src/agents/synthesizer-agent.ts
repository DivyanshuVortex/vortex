import { formatContextEvidence } from "../context/evidence";
import { generateStructured } from "../llm/llm-structured";
import { AgentTool } from "../tools/tool-types";
import { BaseAgent } from "./base-agent";
import {
  AgentInput,
  AgentOutput,
  SynthesisOutput,
  SynthesisOutputSchema,
  SecurityOutput,
  ArchitectureOutput,
} from "./types";
import { Prompts } from "@vortex/shared";

/**
 * SynthesizerAgent — Combines all agent findings into a final review report.
 *
 * Receives outputs from Security and Architecture agents, and produces:
 * - A final verdict: SAFE_TO_MERGE, REQUIRES_CHANGES, or NEEDS_DISCUSSION
 * - A prioritized list of critical issues that must be fixed
 * - A list of non-blocking improvement suggestions
 * - A beautifully formatted markdown report for terminal display
 */
export class SynthesizerAgent extends BaseAgent {
  readonly name = "SynthesizerAgent";

  readonly systemPrompt = Prompts.synthesizerSystemPrompt;

  public override registerTools(_tools: AgentTool[]): void {
    // SynthesizerAgent produces structured JSON synthesis without tool-loop execution.
  }

  public override async run(
    input: AgentInput,
    options?: {
      deadlineMs?: number;
    }
  ): Promise<AgentOutput & SynthesisOutput> {
    const userPrompt = this.buildPrompt(input);
    const signal = options?.deadlineMs === undefined ? undefined : AbortSignal.timeout(options.deadlineMs);
    const data = await generateStructured<SynthesisOutput>(
      this.client,
      userPrompt,
      SynthesisOutputSchema,
      {
        label: this.name,
        maxValidationRetries: 3,
        rootDir: this.agentRootDir,
        signal,
        systemPrompt: this.systemPrompt,
      }
    );

    return {
      agentName: this.name,
      findings: [
        ...data.criticalIssues.map((issue) => ({
          type: "critical",
          description: issue,
        })),
        ...data.suggestions.map((suggestion) => ({
          type: "suggestion",
          description: suggestion,
        })),
      ],
      summary: data.summary,
      verdict: data.verdict,
      criticalIssues: data.criticalIssues,
      suggestions: data.suggestions,
      markdownReport: data.markdownReport,
    };
  }

  protected buildPrompt(input: AgentInput): string {
    const securityOutput = input.previousOutputs?.security as SecurityOutput | undefined;
    const architectureOutput = input.previousOutputs?.architecture as ArchitectureOutput | undefined;

    let prompt = `Reviewed diff (JSON):\n${JSON.stringify(input.diff)}\n\n`;
    prompt += `SecurityAgent report (JSON):\n${JSON.stringify(securityOutput ?? null, null, 2)}\n\n`;
    prompt += `ArchitectureAgent report (JSON):\n${JSON.stringify(architectureOutput ?? null, null, 2)}\n\n`;
    prompt += formatContextEvidence(input.contextChunks, input.memories);

    prompt += `\nSynthesize all the above into a final review. Return the JSON object as specified.`;

    return prompt;
  }

  protected parseOutput(rawResponse: string): AgentOutput {
    const parsed = this.extractJSON<SynthesisOutput>(rawResponse);

    if (parsed) {
      const validated = SynthesisOutputSchema.safeParse(parsed);

      if (validated.success) {
        return {
          agentName: this.name,
          findings: [
            ...validated.data.criticalIssues.map((issue) => ({
              type: "critical",
              description: issue,
            })),
            ...validated.data.suggestions.map((suggestion) => ({
              type: "suggestion",
              description: suggestion,
            })),
          ],
          summary: validated.data.summary,
          verdict: validated.data.verdict,
          criticalIssues: validated.data.criticalIssues,
          suggestions: validated.data.suggestions,
          markdownReport: validated.data.markdownReport,
        } as AgentOutput & SynthesisOutput;
      }
      
      // If validation failed but we have a parsed JSON object, do our best
      return {
        agentName: this.name,
        findings: [],
        summary: parsed.summary || "Review complete.",
        verdict: parsed.verdict || "NEEDS_DISCUSSION",
        criticalIssues: parsed.criticalIssues || [],
        suggestions: parsed.suggestions || [],
        markdownReport: parsed.markdownReport || `## Review Results\n\n\`\`\`json\n${JSON.stringify(parsed, null, 2)}\n\`\`\``,
      } as AgentOutput & SynthesisOutput;
    }

    // Fallback: wrap the raw response in a basic structure
    return {
      agentName: this.name,
      findings: [],
      summary: "Review complete. See markdownReport for details.",
      verdict: "NEEDS_DISCUSSION",
      criticalIssues: [],
      suggestions: [],
      markdownReport: rawResponse,
    } as AgentOutput & SynthesisOutput;
  }
}
