import { findProjectRoot } from "@vortex/db";
import { WorkspaceAccess } from "./workspace-access";
import * as fs from "fs";
import * as path from "path";
import { AgentTool, ApprovalCallback, ToolExecutionResult } from "./tool-types";
import { VectorStore, LocalEmbedder, chunkFile, BM25Index, classifyFile } from "@vortex/retrieval";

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

  constructor(cwd?: string, vectorStore?: VectorStore, embedder?: LocalEmbedder, bm25Index?: BM25Index, approvalCallback?: ApprovalCallback) {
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

    try {
      absolutePath = new WorkspaceAccess(this.cwd).resolveWrite(filePath);
      const dir = path.dirname(absolutePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      fs.rmSync(path.join(findProjectRoot(this.cwd), ".vortex-index-generation.json"), { force: true });
      fs.writeFileSync(absolutePath, content, "utf8");
      
      let ragMessage = "";
      // RAG Synchronization: Index the newly written file
      if (this.vectorStore && this.embedder) {
        try {
          const oldIds = await this.vectorStore.getIdsByFile(absolutePath);
          if (oldIds.length > 0) {
            await this.vectorStore.deleteByFile(absolutePath);
            if (this.bm25Index) {
              this.bm25Index.removeDocuments(oldIds);
            }
          }

          const classification = classifyFile(absolutePath);
          const chunks = chunkFile(absolutePath, classification);
          if (chunks.length > 0) {
            const embeddings = await this.embedder.embedChunks(chunks);
            await this.vectorStore.upsert(chunks, embeddings);
            if (this.bm25Index) {
              this.bm25Index.addDocuments(chunks);

            }
            ragMessage = " (Successfully synced to Project Memory/RAG)";
          }
        } catch (ragErr: any) {
          ragMessage = ` (Warning: Failed to sync to RAG: ${ragErr.message})`;
        }
      }

      return { status: "ok", output: `Success: Wrote to ${filePath} successfully.${ragMessage}` };
    } catch (err: any) {
      return { status: "error", output: `Error writing file: ${err.message}` };
    }
  }
}
