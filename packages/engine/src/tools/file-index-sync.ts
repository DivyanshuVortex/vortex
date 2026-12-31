import { findProjectRoot } from "@vortex/db";
import { classifyFile, chunkFile, type BM25Index, type LocalEmbedder, type VectorStore } from "@vortex/retrieval";
import { rmSync } from "node:fs";
import { join } from "node:path";

export function invalidateWorkspaceIndex(root: string): void {
  rmSync(join(findProjectRoot(root), ".vortex-index-generation.json"), { force: true });
}

export async function syncWorkspaceFile(
  file: string,
  vectorStore?: VectorStore,
  embedder?: LocalEmbedder,
  bm25Index?: BM25Index,
): Promise<string> {
  if (!vectorStore || !embedder) return "";
  try {
    const oldIds = await vectorStore.getIdsByFile(file);
    if (oldIds.length > 0) {
      await vectorStore.deleteByIds(oldIds);
      bm25Index?.removeDocuments(oldIds);
    }

    const classification = classifyFile(file);
    const chunks = chunkFile(file, classification);
    if (chunks.length === 0) return "";
    const embeddings = classification.shouldEmbed
      ? await embedder.embedChunks(chunks)
      : chunks.map(() => null);
    await vectorStore.upsert(chunks, embeddings);
    bm25Index?.addDocuments(chunks);
    return " (Successfully synced to Project Memory/RAG)";
  } catch (error) {
    return ` (Warning: Failed to sync to RAG: ${(error as Error).message})`;
  }
}
