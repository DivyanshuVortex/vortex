import { formatContextEvidence } from "../context/evidence";
import { BaseAgent } from "./base-agent";
import { AgentInput, AgentOutput, AgentState } from "./types";
import { Prompts } from "@vortex/shared";

function createDefaultAgentState(verdict: AgentState["verdict"]): AgentState {
  return {
    evidence: {
      filesRead: [],
      symbolsObserved: [],
      dependenciesObserved: [],
      externalSchemasFound: {},
      confidence: "LOW",
    },
    plan: { steps: [], currentStepIndex: 0, completedSteps: [] },
    execution: { filesModified: [], commandsRun: [], lastError: null, consecutiveFailures: 0 },
    verification: { contractItems: [], passed: [], failed: [] },
    verdict,
  };
}

/**
 * AutonomousAgent — An agent capable of planning and executing tasks autonomously.
 *
 * This agent uses tools like shell execution and file writing to actively
 * mutate the project state, build projects from scratch, and fix bugs.
 * It operates via a State-Machine Orchestrator.
 */
export class AutonomousAgent extends BaseAgent {
  name = "Vortex";
  
  protected maxToolIterations = 30; // overridden by maxSteps if provided

  readonly systemPrompt = Prompts.autonomousSystemPrompt;

  protected buildPrompt(input: AgentInput): string {
    const { diff, contextChunks, memories } = input;
    const parts = [`USER TASK:\n${diff}`];
    if ((contextChunks && contextChunks.length > 0) || (memories && memories.length > 0)) {
      parts.push(formatContextEvidence(contextChunks ?? [], memories ?? [], this.agentRootDir, 32 * 1024));
    }
    return parts.join("\n\n");
  }

  protected parseOutput(rawResponse: string): AgentOutput {
    return {
      agentName: this.name,
      summary: rawResponse,
      findings: [],
      runOutcome: {
        status: "COMPLETE",
        reason: "Single-turn completion.",
        iterations: 1,
        state: createDefaultAgentState("COMPLETE"),
      },
    };
  }
}
