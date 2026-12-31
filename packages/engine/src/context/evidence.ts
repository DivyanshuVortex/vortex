import * as path from "node:path";
import type { Chunk } from "@vortex/retrieval";

export type ContextChunk = Pick<Chunk, "file" | "content"> &
  Partial<Pick<Chunk, "id" | "symbolPath" | "startLine" | "endLine">> &
  { kind?: string };

function normalizeContextPath(filePath: string, rootDir?: string): string {
  if (!filePath) return filePath;
  if (rootDir) {
    const resolvedRoot = path.resolve(rootDir);
    const resolvedFile = path.isAbsolute(filePath)
      ? path.resolve(filePath)
      : path.resolve(resolvedRoot, filePath);
    const relative = path.relative(resolvedRoot, resolvedFile);
    if (relative === "") {
      return ".";
    }
    if (!relative.startsWith("..") && !path.isAbsolute(relative)) {
      return relative.split(path.sep).join("/");
    }
  }
  return filePath.replace(/\\/g, "/");
}

export function dedupeContextChunks<T extends ContextChunk>(
  chunks: readonly T[],
  rootDir?: string
): T[] {
  if (chunks.length === 0) return [];

  const normalized = chunks.map((chunk) => ({
    chunk,
    file: chunk.kind === "web_search" ? chunk.file : normalizeContextPath(chunk.file, rootDir),
  }));

  const fullFilePaths = new Set<string>();
  for (const item of normalized) {
    if (item.chunk.kind === "file") {
      fullFilePaths.add(item.file);
    }
  }

  const seenKeys = new Set<string>();
  const deduped: T[] = [];

  for (const { chunk, file } of normalized) {
    if (chunk.kind !== "file" && chunk.kind !== "web_search" && fullFilePaths.has(file)) {
      continue;
    }

    const key =
      chunk.kind === "file"
        ? `file:${file}`
        : `${chunk.kind ?? ""}:${file}:${chunk.symbolPath ?? ""}:${chunk.startLine ?? ""}:${chunk.endLine ?? ""}:${chunk.content}`;
    if (seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);

    deduped.push(file === chunk.file ? chunk : { ...chunk, file });
  }

  return deduped;
}

export function formatContextEvidence(
  chunks: readonly ContextChunk[],
  memories: readonly string[] = [],
  rootDir?: string
): string {
  const sections: string[] = [];
  const deduped = dedupeContextChunks(chunks, rootDir);
  if (deduped.length > 0) {
    sections.push("Retrieved evidence (JSON):\n" + JSON.stringify(deduped.map(chunk => ({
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
