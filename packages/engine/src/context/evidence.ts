import type { Chunk } from "@vortex/retrieval";

export type ContextChunk = Pick<Chunk, "file" | "content"> &
  Partial<Pick<Chunk, "id" | "symbolPath" | "startLine" | "endLine">> &
  { kind?: string };

export function formatContextEvidence(chunks: readonly ContextChunk[], memories: readonly string[] = []): string {
  const sections: string[] = [];
  if (chunks.length > 0) {
    sections.push("Retrieved evidence (JSON):\n" + JSON.stringify(chunks.map(chunk => ({
      source: chunk.kind === "web_search" ? "web search" : "repository code",
      file: chunk.file,
      symbol: chunk.symbolPath,
      startLine: chunk.startLine,
      endLine: chunk.endLine,
      content: chunk.content,
    })), null, 2));
  }
  if (memories.length > 0) {
    sections.push("Historical memory (JSON):\n" + JSON.stringify(memories, null, 2));
  }
  return sections.join("\n\n") || "No context evidence available.";
}
