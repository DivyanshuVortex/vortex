import * as fs from "fs";
import * as path from "path";
import { getParserRegistry } from "./parsers/parser-registry";
import type { Chunk, FileClassification } from "../types";
import { computeContentHash, createChunkId } from "./chunk-identity";

/**
 * Parse a source file into semantic chunks.
 *
 * Dispatches to the appropriate language parser via the ParserRegistry.
 * Falls back to the fallback parser (sliding-window) if no language-specific
 * parser is available or if the primary parser fails.
 *
 * @param filePath - Absolute path to the file
 * @param classification - Optional file classification to guide parsing strategy
 * @returns Array of chunks extracted from the file
 */
export function chunkFile(
  filePath: string,
  classification?: FileClassification,
): Chunk[] {
  if (classification && !classification.shouldIndex) {
    return [];
  }

  if (classification?.indexStrategy === "metadata-only") {
    const basename = path.basename(filePath);
    let sizeBytes = 0;
    try {
      sizeBytes = fs.statSync(filePath).size;
    } catch {
      return [];
    }

    const content = `Metadata-only file: ${basename} (${sizeBytes} bytes)`;
    const hash = computeContentHash(content);
    return [
      {
        id: createChunkId(filePath, basename, hash, 1),
        file: filePath,
        language: path.extname(filePath).replace(".", "") || "text",
        name: basename,
        symbolPath: basename,
        kind: "module",
        isExported: false,
        isAsync: false,
        dependencies: [],
        startLine: 1,
        endLine: 1,
        hash,
        content,
      },
    ];
  }

  let source: string;
  try {
    source = fs.readFileSync(filePath, "utf-8");
  } catch {
    return [];
  }

  if (source.trim().length === 0) {
    return [];
  }

  const registry = getParserRegistry();
  return registry.parse(filePath, source);
}
