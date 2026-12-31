import { relative } from "node:path";
import type { BM25Index, LocalEmbedder, VectorStore } from "@vortex/retrieval";
import type { EditJournal } from "./edit-journal";
import { syncWorkspaceFile, type WorkspaceFileSync } from "./file-index-sync";
import type { AgentTool, ApprovalCallback, ToolExecutionResult } from "./tool-types";

export class EditHistoryTool implements AgentTool {
  readonly effect = "mutate" as const;
  readonly description: string;

  constructor(
    private readonly journal: EditJournal,
    readonly name: "undo_last_edit" | "rollback_edits",
    private readonly approval?: ApprovalCallback,
    private readonly vectorStore?: VectorStore,
    private readonly embedder?: LocalEmbedder,
    private readonly bm25Index?: BM25Index,
    private readonly syncFiles?: WorkspaceFileSync,
  ) {
    this.description = name === "undo_last_edit"
      ? "Undo the last write_file or replace_in_file change from this run. Takes no arguments."
      : "Undo all recorded file tool changes from this run in reverse order. Stops if a file changed outside the journal. Takes no arguments.";
  }

  get workspaceRoot(): string {
    return this.journal.root;
  }

  async execute(args: Record<string, string>): Promise<string> {
    return (await this.executeStructured(args)).output;
  }

  async executeStructured(_args: Record<string, string>, signal?: AbortSignal): Promise<ToolExecutionResult> {
    const { restored, error, previousGeneration } = await this.journal.undo(
      this.name === "rollback_edits",
      files => this.approval?.(this.name, files.join(", ")) ?? Promise.resolve(true),
      signal,
      this.syncFiles !== undefined,
    );

    const output: string[] = [];
    const sync = this.syncFiles && restored.length > 0 ? await this.syncFiles(restored, previousGeneration) : "";
    for (const file of new Set(restored)) {
      const legacySync = this.syncFiles ? "" : await syncWorkspaceFile(file, this.vectorStore, this.embedder, this.bm25Index);
      output.push(`Undid edits to ${relative(this.workspaceRoot, file)}.${legacySync}`);
    }
    if (sync) output.push(sync.trim());
    if (!this.syncFiles && restored.length > 0 && this.vectorStore) {
      try {
        await this.vectorStore.rebuildDependencyEdges();
      } catch (error) {
        output.push(`Warning: Failed to refresh dependency edges: ${(error as Error).message}`);
      }
    }
    if (error) output.push(`Error: ${error}`);
    return {
      status: error ? "error" : "ok",
      output: output.join("\n") || "No recorded edits in this run.",
    };
  }
}
