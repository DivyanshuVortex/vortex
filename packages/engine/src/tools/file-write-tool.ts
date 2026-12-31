import { WorkspaceAccess } from "./workspace-access";
import * as fs from "fs";
import * as path from "path";
import { AgentTool, ApprovalCallback, ToolExecutionResult } from "./tool-types";
import type { VectorStore, LocalEmbedder, BM25Index } from "@vortex/retrieval";
import type { EditJournal } from "./edit-journal";
import { invalidateWorkspaceIndex, syncWorkspaceFile, type WorkspaceFileSync } from "./file-index-sync";

/**
 * FileWriteTool — Writes a file to the local codebase.
 *
 * Agents use this to mutate the file system (create or modify files).
 * If RAG components are provided, it automatically indexes the written file.
 */
export class FileWriteTool implements AgentTool {
  name = "write_file";
  readonly effect = "mutate" as const;
  description =
    'Write the contents to a file in the codebase. Args: {"path": "relative file path", "content": "file contents"}. Returns success or error message.';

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
      return { status: "error", output: "Error: File write aborted." };
    }

    const filePath = args.path;
    const content = args.content;
    
    if (!filePath) {
      return { status: "error", output: "Error: 'path' argument is required." };
    }
    if (content === undefined) {
      return { status: "error", output: "Error: 'content' argument is required." };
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
      return { status: "error", output: "Error: Cannot write to environment/secret files." };
    }

    if (this.approvalCallback) {
      const approved = await this.approvalCallback("write_file", filePath);
      if (!approved) {
        return { status: "error", output: "Error: User denied writing to this file." };
      }
    }

    if (signal?.aborted) return { status: "error", output: "Error: File write aborted." };

    try {
      absolutePath = new WorkspaceAccess(this.cwd).resolveWrite(filePath);
      const dir = path.dirname(absolutePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      const previousGeneration = invalidateWorkspaceIndex(this.cwd, this.syncFiles ? absolutePath : undefined);
      if (this.journal) this.journal.writeFile(absolutePath, content);
      else fs.writeFileSync(absolutePath, content, "utf8");

      const ragMessage = this.syncFiles
        ? await this.syncFiles([absolutePath], previousGeneration)
        : await syncWorkspaceFile(absolutePath, this.vectorStore, this.embedder, this.bm25Index);
      return { status: "ok", output: `Success: Wrote to ${filePath} successfully.${ragMessage}` };
    } catch (err: any) {
      return { status: "error", output: `Error writing file: ${err.message}` };
    }
  }
}
