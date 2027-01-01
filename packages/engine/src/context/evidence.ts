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
    if (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) {
      return relative.split(path.sep).join("/");
    }
  }
  return filePath.replace(/\\/g, "/");
}

function removeRepeatedLines<T extends ContextChunk>(chunk: T, earlier: T): T[] {
  const { startLine, endLine } = chunk;
  const { startLine: earlierStart, endLine: earlierEnd } = earlier;
  if (startLine === undefined || endLine === undefined || earlierStart === undefined || earlierEnd === undefined) return [chunk];
  const from = Math.max(startLine, earlierStart);
  const to = Math.min(endLine, earlierEnd);
  if (from > to) return [chunk];

  const lines = chunk.content.split("\n");
  const earlierLines = earlier.content.split("\n");
  if (lines.length !== endLine - startLine + 1 || earlierLines.length !== earlierEnd - earlierStart + 1) return [chunk];
  if (!lines.slice(from - startLine, to - startLine + 1).every((line, i) => line === earlierLines[from - earlierStart + i])) return [chunk];
  const remaining: T[] = [];
  if (startLine < from) {
    remaining.push({ ...chunk, endLine: from - 1, content: lines.slice(0, from - startLine).join("\n") });
  }
  if (to < endLine) {
    remaining.push({ ...chunk, startLine: to + 1, content: lines.slice(to - startLine + 1).join("\n") });
  }
  return remaining;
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
  const byFile = new Map<string, T[]>();

  for (const { chunk, file } of normalized) {
    if (chunk.kind !== "file" && chunk.kind !== "workspace_excerpt" && chunk.kind !== "web_search" && fullFilePaths.has(file)) {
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

    let selected = [file === chunk.file ? chunk : { ...chunk, file }];
    if (chunk.kind !== "web_search") {
      const earlier = byFile.get(file) ?? [];
      for (const item of earlier) {
        selected = selected.flatMap(fragment => removeRepeatedLines(fragment, item));
        if (!selected.length) break;
      }
      if (selected.length) {
        earlier.push(...selected);
        byFile.set(file, earlier);
      }
    }
    deduped.push(...selected);
  }

  return deduped;
}

export function formatContextEvidence(
  chunks: readonly ContextChunk[],
  memories: readonly string[] = [],
  rootDir?: string,
  maxBytes?: number
): string {
  const sections: string[] = [];
  const deduped = dedupeContextChunks(chunks, rootDir);
  const label = "Retrieved evidence (JSON):\n";
  if (deduped.length > 0) {
    const records = deduped.map(chunk => ({
      source: chunk.kind === "web_search" ? "web search" : "repository code",
      file: chunk.file,
      symbol: chunk.symbolPath,
      startLine: chunk.startLine,
      endLine: chunk.endLine,
      content: chunk.content,
    }));
    if (maxBytes === undefined) {
      sections.push(label + JSON.stringify(records, null, 2));
    } else {
      const encoded: string[] = [];
      let remaining = maxBytes - Buffer.byteLength(label) - 2;
      for (const record of records) {
        if (remaining < 128) break;
        let content = record.content.slice(0, Math.min(3000, remaining));
        for (;;) {
          const truncated = content.length < record.content.length;
          const entry = JSON.stringify(truncated ? { ...record, endLine: undefined, content, truncated } : record);
          const size = Buffer.byteLength(entry) + Number(encoded.length > 0);
          if (size <= remaining) {
            encoded.push(entry);
            remaining -= size;
            break;
          }
          if (!content.length) break;
          content = content.slice(0, Math.floor(content.length / 2));
        }
      }
      if (encoded.length > 0) sections.push(label + "[" + encoded.join(",") + "]");
    }
  }
  if (memories.length > 0) {
    const section = "Historical memory (JSON):\n" + JSON.stringify(memories, null, 2);
    if (maxBytes === undefined || Buffer.byteLength([...sections, section].join("\n\n")) <= maxBytes) sections.push(section);
  }
  return sections.join("\n\n") || "No context evidence available.";
}
