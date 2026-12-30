import { WorkspaceAccess } from "./workspace-access";
import * as fs from "fs";
import * as path from "path";
import { AgentTool, ToolExecutionResult } from "./tool-types";

const DEFAULT_MAX_LINES = 100;

/**
 * FileReadTool - Reads a file from the local codebase.
 *
 * Agents use this to inspect files not included in the original context chunks:
 * - "What does the configuration file look like?"
 * - "What other functions are in this module?"
 * - "What does the test file for this module contain?"
 *
 * Security: Restricts reads to the workspace directory only.
 */
export class FileReadTool implements AgentTool {
  name = "read_file";
  readonly effect = "read" as const;
  description =
    'Read the contents of a file from the codebase. Args: {"path": "relative file path", "startLine": "optional 1-based start line", "endLine": "optional 1-based end line"}. Returns file contents.';

  private cwd: string;

  get workspaceRoot(): string {
    return this.cwd;
  }

  constructor(cwd?: string) {
    this.cwd = cwd || process.cwd();
  }

  async execute(args: Record<string, string>): Promise<string> {
    const result = await this.executeStructured(args);
    return result.output;
  }

  async executeStructured(args: Record<string, string>, signal?: AbortSignal): Promise<ToolExecutionResult> {
    if (signal?.aborted) {
      return { status: "error", output: "Error: File read aborted." };
    }

    const filePath = args.path;
    if (!filePath) {
      return { status: "error", output: "Error: 'path' argument is required." };
    }

    let absolutePath: string;
    try {
      absolutePath = new WorkspaceAccess(this.cwd).resolveRead(filePath);
    } catch (error) {
      return { status: "error", output: `Error: ${(error as Error).message}` };
    }

    const basename = path.basename(absolutePath);
    if ((basename.startsWith(".env") && basename !== ".env.example") || basename === ".vortexenv") {
      return { status: "error", output: "Error: Cannot read environment/secret files." };
    }

    if (!fs.existsSync(absolutePath)) {
      return { status: "error", output: `Error: File not found: ${filePath}` };
    }

    let startLine = 1;
    if (args.startLine !== undefined && args.startLine !== "") {
      const trimmed = String(args.startLine).trim();
      if (!/^\d+$/.test(trimmed) || Number(trimmed) < 1) {
        return { status: "error", output: "Error: 'startLine' must be a positive 1-based integer." };
      }
      startLine = Number(trimmed);
    }

    let requestedEndLine: number | undefined;
    if (args.endLine !== undefined && args.endLine !== "") {
      const trimmed = String(args.endLine).trim();
      if (!/^\d+$/.test(trimmed) || Number(trimmed) < 1) {
        return { status: "error", output: "Error: 'endLine' must be a positive 1-based integer." };
      }
      requestedEndLine = Number(trimmed);
    }

    if (requestedEndLine !== undefined && requestedEndLine < startLine) {
      return { status: "error", output: "Error: 'endLine' must be greater than or equal to 'startLine'." };
    }

    try {
      const content = fs.readFileSync(absolutePath, "utf8");
      const lines = content.split("\n");
      const totalLines = lines.length;

      if (startLine > totalLines) {
        return {
          status: "error",
          output: `Error: 'startLine' (${startLine}) exceeds total line count (${totalLines}) in ${filePath}.`,
        };
      }

      const maxDefaultEnd = startLine + DEFAULT_MAX_LINES - 1;
      const effectiveEnd = Math.min(totalLines, requestedEndLine ?? maxDefaultEnd);
      const truncated = effectiveEnd < totalLines;
      const selectedLines = lines.slice(startLine - 1, effectiveEnd);
      const rangeInfo = `lines ${startLine}-${effectiveEnd} of ${totalLines}${truncated ? ", truncated" : ""}`;

      return {
        status: "ok",
        truncated,
        output: `File: ${filePath} (${rangeInfo})\n${"─".repeat(60)}\n${selectedLines
          .map((line, i) => `${startLine + i}: ${line}`)
          .join("\n")}`,
      };
    } catch (err: any) {
      return { status: "error", output: `Error reading file: ${err.message}` };
    }
  }
}
