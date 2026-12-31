import { runProcess } from "./process-runner";
import { WorkspaceAccess } from "./workspace-access";
import { AgentTool, ToolExecutionResult } from "./tool-types";

/**
 * GrepTool — Searches the local codebase for exact pattern matches.
 *
 * Agents use this to verify their assumptions:
 * - "Does this function actually exist in the codebase?"
 * - "Is this import path correct?"
 * - "Where else is this pattern used?"
 *
 * Uses `grep -rn` for recursive, line-numbered search.
 */
export class GrepTool implements AgentTool {
  name = "grep_search";
  readonly effect = "read" as const;
  description =
    'Search workspace text files with a basic regular expression. Args: {"pattern": "search pattern", "path": "optional file or subdirectory"}. Returns matching lines with file paths and line numbers.';

  private cwd: string;
  private maxResults: number;

  constructor(cwd?: string, maxResults: number = 20) {
    this.cwd = cwd || process.cwd();
    this.maxResults = maxResults;
  }

  async execute(args: Record<string, string>): Promise<string> {
    const result = await this.executeStructured(args);
    return result.output;
  }

  async executeStructured(args: Record<string, string>, signal?: AbortSignal): Promise<ToolExecutionResult> {
    const pattern = args.pattern;
    if (!pattern) {
      return { status: "error", output: "Error: 'pattern' argument is required." };
    }

    const searchPath = args.path || ".";

    try {
      const result = await runProcess({
        executable: "grep",
        args: ["-rnI", "--exclude=.env*", "--exclude=.vortex*",
          "--exclude-dir=node_modules", "--exclude-dir=dist", "--exclude-dir=.git",
          "--", pattern, new WorkspaceAccess(this.cwd).resolveRead(searchPath)],
        cwd: this.cwd,
        timeoutMs: 10000,
        shell: false,
        signal,
      });
      if (result.timedOut || result.cancelled) {
        return { status: "error", output: "Error: Search terminated." };
      }
      if (result.exitCode === 1) {
        return { status: "ok", output: `No matches found for pattern: "${pattern}"` };
      }
      if (result.exitCode !== 0) {
        return { status: "error", output: `Error searching for pattern: ${result.stderr}` };
      }
      const allLines = result.stdout.trim().split("\n");
      const lines = allLines.slice(0, this.maxResults);
      if (lines.length === 0 || (lines.length === 1 && lines[0] === "")) {
        return { status: "ok", output: `No matches found for pattern: "${pattern}"` };
      }

      return {
        status: "ok",
        truncated: result.truncated || allLines.length > this.maxResults,
        output: `Found ${lines.length} matches for "${pattern}":\n${lines.join("\n")}`,
      };
    } catch (err: any) {
      return { status: "error", output: `Error searching for pattern: ${err.message}` };
    }
  }
}
