import * as path from "path";
import crypto from "crypto";

/** Build a repository-local unique key for a chunk. */
export function createChunkId(filePath: string, symbolPath: string, hash: string, startLine = 0): string {
  return `${path.normalize(filePath)}:${symbolPath}:${startLine}:${hash}`;
}

/**
 * Compute a content hash for change detection.
 * Normalizes whitespace before hashing.
 */
export function computeContentHash(content: string): string {
  const normalized = content.replace(/\s+/g, " ").trim();
  return crypto.createHash("sha1").update(normalized).digest("hex");
}
