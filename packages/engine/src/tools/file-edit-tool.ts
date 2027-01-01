import { WorkspaceAccess } from "./workspace-access";
import * as fs from "fs";
import * as path from "path";
import { AgentTool, ApprovalCallback, ToolExecutionResult } from "./tool-types";
import type { VectorStore, LocalEmbedder, BM25Index } from "@vortex/retrieval";
import type { EditJournal } from "./edit-journal";
import { invalidateWorkspaceIndex, syncWorkspaceFile, type WorkspaceFileSync } from "./file-index-sync";

/**
 * FileEditTool — Modifies an existing file by replacing a specific block of text.
 *
 * Agents use this to mutate the file system with precise, targeted changes instead of full rewrites.
 * If RAG components are provided, it automatically indexes the written file.
 */
export class FileEditTool implements AgentTool {
  name = "replace_in_file";
  readonly effect = "mutate" as const;
  description =
    'Replace a short, unique block of text in an existing file. Args: {"path": "relative file path", "target": "exact string to replace", "replacement": "new string to insert"}. The target MUST exactly match the file contents, including indentation. Keep target small (5-30 lines) and use write_file when rewriting most of a file.';

  private cwd: string;

  get workspaceRoot(): string {
    return this.cwd;
  }
  private vectorStore?: VectorStore;
  private embedder?: LocalEmbedder;
  private bm25Index?: BM25Index;
  private approvalCallback?: ApprovalCallback;

  constructor(cwd?: string, vectorStore?: VectorStore, embedder?: LocalEmbedder, bm25Index?: BM25Index, approvalCallback?: ApprovalCallback, private readonly journal?: EditJournal, private readonly syncFiles?: WorkspaceFileSync) {
    this.cwd = cwd || process.cwd();
    this.vectorStore = vectorStore;
    this.embedder = embedder;
    this.bm25Index = bm25Index;
    this.approvalCallback = approvalCallback;
  }

  async execute(args: Record<string, string>): Promise<string> {
    const result = await this.executeStructured(args);
    return result.output;
  }

  async executeStructured(args: Record<string, string>, signal?: AbortSignal): Promise<ToolExecutionResult> {
    if (signal?.aborted) {
      return { status: "error", output: "Error: File edit aborted." };
    }

    const filePath = args.path;
    const target = args.target;
    const replacement = args.replacement;
    
    if (!filePath) {
      return { status: "error", output: "Error: 'path' argument is required." };
    }
    const reread = `Use read_file on ${JSON.stringify(filePath)} for the affected lines and copy the current text exactly.`;
    if (typeof target !== "string" || target.length === 0) {
      return { status: "error", output: `Error: 'target' must contain a non-empty, exact block. ${reread}` };
    }
    if (replacement === undefined) {
      return { status: "error", output: "Error: Include 'replacement' in the tool call. An empty replacement deletes the target." };
    }

    let absolutePath: string;
    try {
      absolutePath = new WorkspaceAccess(this.cwd).resolveWrite(filePath);
    } catch (error) {
      return { status: "error", output: `Error: ${(error as Error).message}` };
    }

    // Security: block sensitive files
    const basename = path.basename(absolutePath);
    if (basename.startsWith(".env") || basename === ".vortexenv") {
      return { status: "error", output: "Error: Cannot edit environment/secret files." };
    }

    if (!fs.existsSync(absolutePath)) {
      return { status: "error", output: `Error: File ${filePath} does not exist. Use write_file to create it.` };
    }

    if (this.approvalCallback) {
      const approved = await this.approvalCallback("replace_in_file", filePath);
      if (!approved) {
        return { status: "error", output: "Error: User denied editing this file." };
      }
    }

    try {
      absolutePath = new WorkspaceAccess(this.cwd).resolveWrite(filePath);
      const originalContent = fs.readFileSync(absolutePath, "utf8");
      
      const offset = originalContent.indexOf(target);
      if (offset === -1) {
        return { status: "error", output: `Error: The exact 'target' string was not found. ${reread} Preserve whitespace and line endings.` };
      }
      if (originalContent.indexOf(target, offset + 1) !== -1) {
        return { status: "error", output: `Error: The 'target' string matches more than once. ${reread} Include a nearby unique line in the target.` };
      }

      const newContent = originalContent.slice(0, offset) + replacement + originalContent.slice(offset + target.length);
      
      if (signal?.aborted) return { status: "error", output: "Error: File operation aborted." };
      const previousGeneration = invalidateWorkspaceIndex(this.cwd, this.syncFiles ? absolutePath : undefined);
      if (this.journal) this.journal.writeFile(absolutePath, newContent);
      else fs.writeFileSync(absolutePath, newContent, "utf8");

      const ragMessage = this.syncFiles
        ? await this.syncFiles([absolutePath], previousGeneration)
        : await syncWorkspaceFile(absolutePath, this.vectorStore, this.embedder, this.bm25Index);
      return { status: "ok", output: `Success: Replaced target block in ${filePath} successfully.${ragMessage}` };
    } catch (err: any) {
      return { status: "error", output: `Error editing file: ${err.message}` };
    }
  }
}
