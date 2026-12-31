import type { Chunk } from "../types";
import type { RetrievalResult, ScoredChunk } from "../types";

export interface VectorSearchStore {
  search(embedding: number[], limit: number): Promise<RetrievalResult[]>;
}

export interface QueryEmbedder {
  embedChunks(chunks: Chunk[]): Promise<number[][]>;
}

export type ChunkLoader = (ids: readonly string[]) => Promise<Chunk[]>;

export interface ChunkReranker {
  rerank(query: string, chunks: Chunk[], topK: number): Promise<ScoredChunk[]>;
}

export interface NeighborGraphRetriever {
  getNeighbors(chunks: Chunk[], limit: number): Promise<ScoredChunk[]>;
}

export interface HybridRetrieverDependencies {
  loadChunks?: ChunkLoader;
  reranker?: ChunkReranker;
  graphRetriever?: NeighborGraphRetriever;
}
