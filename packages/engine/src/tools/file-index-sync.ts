import { findProjectRoot } from "@vortex/db";
import { classifyFile, chunkFile, hasCurrentEmbedding, loadIgnoreRules, type BM25Index, type LocalEmbedder, type VectorStore } from "@vortex/retrieval";
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

interface IndexMarker {
  generation?: number;
  pendingFiles?: string[];
  revision?: string;
}

export type WorkspaceFileSync = (files: readonly string[], previousGeneration?: number) => Promise<string>;

export function readIndexMarker(root: string): IndexMarker | undefined {
  try {
    const marker = JSON.parse(readFileSync(join(root, ".vortex-index-generation.json"), "utf8"));
    return {
      generation: Number.isSafeInteger(marker?.generation) ? marker.generation : undefined,
      pendingFiles: Array.isArray(marker?.pendingFiles)
        ? marker.pendingFiles.filter((file: unknown) => typeof file === "string")
        : undefined,
      revision: typeof marker?.revision === "string" ? marker.revision : undefined,
    };
  } catch {
    return undefined;
  }
}

export function writeIndexMarker(root: string, marker: IndexMarker): void {
  const file = join(root, ".vortex-index-generation.json");
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(marker));
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function invalidateWorkspaceIndex(root: string, pendingFile?: string): number | undefined {
  const projectRoot = findProjectRoot(root);
  if (pendingFile === undefined) {
    rmSync(join(projectRoot, ".vortex-index-generation.json"), { force: true });
    return;
  }

  const marker = readIndexMarker(projectRoot);
  const pendingFiles = marker?.pendingFiles ?? [];
  writeIndexMarker(projectRoot, {
    generation: marker?.generation,
    pendingFiles: [...new Set([...pendingFiles, pendingFile])],
    revision: randomUUID(),
  });
  return pendingFiles.length === 0 ? marker?.generation : undefined;
}

export async function applyWorkspaceFile(
  file: string,
  vectorStore: VectorStore,
  embedder: Pick<LocalEmbedder, "embedChunks">,
  bm25Index?: BM25Index,
  root?: string,
  refreshDependencies = true,
): Promise<void> {
  const classification = classifyFile(file, root);
  const ignored = root !== undefined && loadIgnoreRules(root, { includeGitignore: false }).ignores(relative(root, file));
  const chunks = ignored ? [] : chunkFile(file, classification);
  const existing = new Map((await vectorStore.getFileChunkEmbeddings(file)).map(row => [row.id, row]));
  const currentIds = new Set(chunks.map(chunk => chunk.id));
  const removed = Array.from(existing.keys()).filter(id => !currentIds.has(id));
  const changed = chunks.filter(chunk => {
    const previous = existing.get(chunk.id);
    return !previous || previous.hash !== chunk.hash || (classification.shouldEmbed
      ? !hasCurrentEmbedding(previous.embedding)
      : previous.embedding !== null);
  });
  const embeddings = classification.shouldEmbed && changed.length > 0
    ? await embedder.embedChunks(changed)
    : changed.map(() => null);

  await vectorStore.deleteByIds(removed);
  if (changed.length > 0) await vectorStore.upsert(changed, embeddings, { refreshDependencies });
  bm25Index?.removeDocuments(removed);
  bm25Index?.addDocuments(changed);
}

export async function syncWorkspaceFile(
  file: string,
  vectorStore?: VectorStore,
  embedder?: LocalEmbedder,
  bm25Index?: BM25Index,
): Promise<string> {
  if (!vectorStore || !embedder) return "";
  try {
    await applyWorkspaceFile(file, vectorStore, embedder, bm25Index);
    return " (Successfully synced to Project Memory/RAG)";
  } catch (error) {
    return ` (Warning: Failed to sync to RAG: ${(error as Error).message})`;
  }
}
