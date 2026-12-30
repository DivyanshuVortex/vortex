import type { Chunk as StoredChunk } from "@vortex/db";
import type { Chunk, ChunkKind } from "./chunker";

export function dbChunkToChunk(dbChunk: StoredChunk): Chunk {
  return {
    id: dbChunk.id,
    file: dbChunk.file,
    language: dbChunk.language,
    name: dbChunk.name,
    symbolPath: dbChunk.symbolPath,
    kind: dbChunk.kind as ChunkKind,
    parent: dbChunk.parent || undefined,
    parentId: dbChunk.parentId || undefined,
    isExported: dbChunk.isExported,
    isAsync: dbChunk.isAsync,
    signature: dbChunk.signature || undefined,
    dependencies: JSON.parse(dbChunk.dependencies) as string[],
    startLine: dbChunk.startLine,
    endLine: dbChunk.endLine,
    hash: dbChunk.hash,
    content: dbChunk.content,
  };
}
