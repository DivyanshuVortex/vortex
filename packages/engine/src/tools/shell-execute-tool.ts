import { runProcess } from "./process-runner";
import { AgentTool, ApprovalCallback, ToolExecutionResult } from "./tool-types";

/**
 * ShellExecuteTool — Executes a shell command.
 *
 * Agents use this to run builds, tests, or install dependencies.
 */
export class ShellExecuteTool implements AgentTool {
  name = "shell_execute";
  readonly effect = "mutate" as const;
  description =
    'Execute a shell command. Args: {"command": "the command to run"}. Returns the standard output or error output.';

  private cwd: string;
  private approvalCallback?: ApprovalCallback;

  constructor(cwd?: string, approvalCallback?: ApprovalCallback) {
    this.cwd = cwd || process.cwd();
    this.approvalCallback = approvalCallback;
  }

  async execute(args: Record<string, string>): Promise<string> {
    const result = await this.executeStructured(args);
    return result.output;
  }

  async executeStructured(args: Record<string, string>, signal?: AbortSignal): Promise<ToolExecutionResult> {
    const command = args.command;
    
    if (!command) {
      return { status: "error", output: "Error: 'command' argument is required." };
    }

    if (this.approvalCallback) {
      const approved = await this.approvalCallback("shell_execute", command);
      if (!approved) {
        return { status: "error", output: "Error: User denied execution of this command." };
      }
    }

    try {
      const processResult = await runProcess({
        executable: command, args: [], cwd: this.cwd, shell: true,
        timeoutMs: 120000, maxOutputBytes: 1048576, signal,
      });
      const { stdout, stderr } = processResult;

      let result = "";
      if (stdout) {
        result += `STDOUT:\n${stdout}\n`;
      }
      if (stderr) {
        result += `STDERR:\n${stderr}\n`;
      }
      let isError = false;
      if (processResult.timedOut) {
        result += "Error: Command timed out.\n";
        isError = true;
      } else if (processResult.cancelled) {
        result += "Error: Command cancelled.\n";
        isError = true;
      } else if (processResult.exitCode !== 0) {
        result += `Error: Command exited with code ${processResult.exitCode}.\n`;
        isError = true;
      }
      if (processResult.truncated) result += "Output truncated.\n";
      return {
        status: isError ? "error" : "ok",
        truncated: processResult.truncated,
        output: result || "Success: Command completed with no output.",
      };
    } catch (err: any) {
      return {
        status: "error",
        output: `Error executing command: ${err.message}\nSTDOUT: ${err.stdout}\nSTDERR: ${err.stderr}`,
      };
    }
  }
}
