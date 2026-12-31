import { prisma, type PrismaClient } from "@vortex/db";
import { dbChunkToChunk } from "./chunk-mapper";
import type { Chunk, ChunkKind } from "../types";
import { RetrievalResult } from "../types";
import * as path from "path";
import * as fs from "fs";
import { parseStoredEmbedding, serializeEmbedding } from "./embedding-format";

// ─────────────────────────────────────────────
// HNSW Index (try native, graceful fallback)
// ─────────────────────────────────────────────

let HierarchicalNSW: any = null;
let hnswAvailable = false;

try {
  const hnswlib = require("hnswlib-node");
  HierarchicalNSW = hnswlib.HierarchicalNSW;
  hnswAvailable = true;
} catch {
  // hnswlib-node not available — fall back to brute-force
}

export interface SearchFilter {
  file?: string;
  kind?: ChunkKind;
}

const DEFAULT_DIMENSIONS = 384;  // MiniLM-L6-v2
const DEFAULT_MAX_ELEMENTS = 50000;
const HNSW_INDEX_FILE = ".vortex-hnsw.bin";
const HNSW_MAP_FILE = ".vortex-hnsw.map.json";

/**
 * VectorStore — Manages chunk embeddings in SQLite + HNSW ANN index.
 *
 * Embeddings are persisted in SQLite for durability.
 * HNSW index is an acceleration layer stored as `.vortex-hnsw.bin`.
 * Falls back to brute-force cosine similarity if HNSW is unavailable.
 */
export class VectorStore {
  private hnswIndex: any | null = null;
  private idToLabel: Map<string, number> = new Map();
  private labelToId: Map<number, string> = new Map();
  private nextLabel: number = 0;
  private dimensions: number;
  private maxElements: number;
  private indexDirty: boolean = false;

  constructor(dimensions: number = DEFAULT_DIMENSIONS, private readonly db: PrismaClient = prisma) {
    this.dimensions = dimensions;
    this.maxElements = DEFAULT_MAX_ELEMENTS;
  }

  /**
   * Initialize or load the HNSW index.
   */
  public async initHnswIndex(rootDir?: string): Promise<void> {
    if (!hnswAvailable || !HierarchicalNSW) return;

    const indexPath = rootDir
      ? path.join(rootDir, HNSW_INDEX_FILE)
      : HNSW_INDEX_FILE;
    const mapPath = rootDir
      ? path.join(rootDir, HNSW_MAP_FILE)
      : HNSW_MAP_FILE;

    this.hnswIndex = new HierarchicalNSW("cosine", this.dimensions);

    // Try loading existing index
    if (fs.existsSync(indexPath)) {
      try {
        this.hnswIndex.readIndexSync(indexPath);
        if (fs.existsSync(mapPath)) {
          const persistedMap = JSON.parse(fs.readFileSync(mapPath, "utf8")) as Array<string | null>;
          this.idToLabel.clear();
          this.labelToId.clear();
          this.nextLabel = persistedMap.length;
          persistedMap.forEach((id, label) => {
            if (id) {
              this.idToLabel.set(id, label);
              this.labelToId.set(label, id);
            }
          });
          return;
        }
        console.warn("[VectorStore] HNSW label map missing. Rebuilding for correctness.");
      } catch {
        console.warn("[VectorStore] Failed to load HNSW index, will rebuild.");
      }
    }

    await this.rebuildHnswFromDB();
  }

  /**
   * Upsert chunks and their embeddings into both SQLite and HNSW.
   */
  public async upsert(
    chunks: Chunk[],
    embeddings: Array<number[] | null>,
    { refreshDependencies = true } = {},
  ): Promise<void> {
    if (chunks.length === 0 || chunks.length !== embeddings.length) {
      throw new Error("Chunks and embeddings length mismatch or empty.");
    }
    if (chunks.some((_, i) => embeddings[i] === undefined)) {
      throw new Error("Embedding batch contains an empty vector.");
    }

    // DB upsert via Prisma transaction
    await this.db.$transaction(
      chunks.map((chunk, i) => {
        const vector = embeddings[i];
        const embedding = vector ? serializeEmbedding(vector) : null;
        return this.db.chunk.upsert({
          where: { id: chunk.id },
          update: {
            file: chunk.file,
            language: chunk.language,
            name: chunk.name,
            symbolPath: chunk.symbolPath,
            kind: chunk.kind,
            parent: chunk.parent || null,
            parentId: chunk.parentId || null,
            isExported: chunk.isExported,
            isAsync: chunk.isAsync,
            signature: chunk.signature || null,
            dependencies: JSON.stringify(chunk.dependencies),
            startLine: chunk.startLine,
            endLine: chunk.endLine,
            hash: chunk.hash,
            content: chunk.content,
            embedding,
          },
          create: {
            id: chunk.id,
            file: chunk.file,
            language: chunk.language,
            name: chunk.name,
            symbolPath: chunk.symbolPath,
            kind: chunk.kind,
            parent: chunk.parent || null,
            parentId: chunk.parentId || null,
            isExported: chunk.isExported,
            isAsync: chunk.isAsync,
            signature: chunk.signature || null,
            dependencies: JSON.stringify(chunk.dependencies),
            startLine: chunk.startLine,
            endLine: chunk.endLine,
            hash: chunk.hash,
            content: chunk.content,
            embedding,
          },
        });
      })
    );

    if (refreshDependencies) await this.refreshDependencyEdges(chunks);

    // HNSW upsert
    if (this.hnswIndex) {
      for (let i = 0; i < chunks.length; i++) {
        const chunk = chunks[i]!;
        const embedding = embeddings[i];
        if (embedding === null) {
          this.removeHnswPoint(chunk.id);
          continue;
        }

        let label = this.idToLabel.get(chunk.id);
        if (label === undefined) {
          label = this.nextLabel++;
          this.idToLabel.set(chunk.id, label);
          this.labelToId.set(label, chunk.id);

          // Resize if needed
          if (label >= this.maxElements) {
            this.maxElements = this.maxElements * 2;
            this.hnswIndex.resizeIndex(this.maxElements);
          }
        }

        this.hnswIndex.addPoint(embedding, label);
      }
      this.indexDirty = true;
    }
  }

  /**
   * Batch upsert with configurable sub-batch size.
   */
  public async upsertBatch(chunks: Chunk[], embeddings: number[][], batchSize: number = 100): Promise<void> {
    for (let i = 0; i < chunks.length; i += batchSize) {
      const chunkBatch = chunks.slice(i, i + batchSize);
      const embeddingBatch = embeddings.slice(i, i + batchSize);
      await this.upsert(chunkBatch, embeddingBatch);
    }
  }

  /**
   * Search for similar chunks. Uses HNSW if available, falls back to brute-force.
   */
  public async search(
    queryEmbedding: number[],
    limit: number = 10,
    filter?: SearchFilter
  ): Promise<RetrievalResult[]> {
    if (this.hnswIndex && this.labelToId.size > 0) {
      return this.searchHnsw(queryEmbedding, limit, filter);
    }
    return this.searchBruteForce(queryEmbedding, limit, filter);
  }

  /**
   * HNSW-accelerated search.
   */
  private async searchHnsw(
    queryEmbedding: number[],
    limit: number,
    filter?: SearchFilter
  ): Promise<RetrievalResult[]> {
    if (limit <= 0) return [];

    const fetchLimit = filter
      ? Math.min(this.labelToId.size, Math.max(limit * 5, 100))
      : Math.min(this.labelToId.size, limit);

    if (fetchLimit <= 0) return [];

    const result = this.hnswIndex.searchKnn(queryEmbedding, fetchLimit);
    const candidates: Array<{ id: string; distance: number }> = [];

    for (let i = 0; i < result.neighbors.length; i++) {
      const label = result.neighbors[i];
      const id = this.labelToId.get(label);
      if (!id) continue;
      candidates.push({
        id,
        distance: result.distances[i] ?? 1,
      });
    }

    if (candidates.length === 0) return [];

    const chunkIds = candidates.map((c) => c.id);
    const whereClause: any = { id: { in: chunkIds }, embedding: { not: null } };
    if (filter?.file) whereClause.file = filter.file;
    if (filter?.kind) whereClause.kind = filter.kind;

    const dbChunks = await this.db.chunk.findMany({ where: whereClause });
    const chunkMap = new Map(dbChunks.map((c: any) => [c.id, c]));

    const results: RetrievalResult[] = [];
    for (const candidate of candidates) {
      if (results.length >= limit) break;
      const dbChunk = chunkMap.get(candidate.id);
      if (!dbChunk) continue;

      const chunk = dbChunkToChunk(dbChunk);
      const similarity = 1 - candidate.distance;

      results.push({
        chunk,
        score: similarity,
        source: "vector",
        rank: results.length + 1,
      });
    }

    return results;
  }

  /**
   * Brute-force search (fallback when HNSW is unavailable).
   */
  private async searchBruteForce(
    queryEmbedding: number[],
    limit: number,
    filter?: SearchFilter
  ): Promise<RetrievalResult[]> {
    if (limit <= 0) return [];

    const whereClause: any = { embedding: { not: null } };
    if (filter?.file) whereClause.file = filter.file;
    if (filter?.kind) whereClause.kind = filter.kind;

    const PAGE_SIZE = 500;
    const topK: Array<{ id: string; similarity: number }> = [];
    let cursorId: string | undefined;

    while (true) {
      const page = await this.db.chunk.findMany({
        where: whereClause,
        select: { id: true, embedding: true, file: true, kind: true },
        orderBy: { id: "asc" },
        take: PAGE_SIZE,
        ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
      });

      if (page.length === 0) break;

      for (const row of page) {
        const chunkEmbedding = parseStoredEmbedding(row.embedding);
        if (!chunkEmbedding) continue;
        const similarity = cosineSimilarity(queryEmbedding, chunkEmbedding);

        if (topK.length < limit || similarity > topK[topK.length - 1]!.similarity) {
          let insertAt = topK.length;
          while (insertAt > 0 && topK[insertAt - 1]!.similarity < similarity) {
            insertAt--;
          }
          topK.splice(insertAt, 0, { id: row.id, similarity });
          if (topK.length > limit) {
            topK.pop();
          }
        }
      }

      if (page.length < PAGE_SIZE) break;
      cursorId = page[page.length - 1]!.id;
    }

    if (topK.length === 0) return [];

    const dbChunks = await this.db.chunk.findMany({
      where: { id: { in: topK.map((item) => item.id) } },
    });
    const chunkMap = new Map(dbChunks.map((c: any) => [c.id, c]));

    const results: RetrievalResult[] = [];
    for (const item of topK) {
      const dbChunk = chunkMap.get(item.id);
      if (!dbChunk) continue;
      results.push({
        chunk: dbChunkToChunk(dbChunk),
        score: item.similarity,
        source: "vector" as const,
        rank: results.length + 1,
      });
    }

    return results;
  }

  public getFileChunkEmbeddings(file: string) {
    return this.db.chunk.findMany({
      where: { file },
      select: { id: true, hash: true, embedding: true },
    });
  }

  public async getIdsByFile(file: string): Promise<string[]> {
    const chunks = await this.db.chunk.findMany({
      where: { file },
      select: { id: true },
    });
    return chunks.map(c => c.id);
  }

  public async deleteByFile(file: string): Promise<void> {
    await this.deleteByIds(await this.getIdsByFile(file));
  }

  public async deleteByIds(ids: string[]): Promise<void> {
    if (ids.length === 0) return;

    if (this.hnswIndex) {
      for (const id of ids) {
        this.removeHnswPoint(id);
      }
      this.indexDirty = true;
    }

    const DELETE_BATCH_SIZE = 200;
    for (let i = 0; i < ids.length; i += DELETE_BATCH_SIZE) {
      const batch = ids.slice(i, i + DELETE_BATCH_SIZE);
      await this.db.$transaction([
        this.db.chunkDependency.deleteMany({
          where: {
            OR: [
              { sourceChunkId: { in: batch } },
              { targetChunkId: { in: batch } },
            ],
          },
        }),
        this.db.chunk.deleteMany({
          where: { id: { in: batch } },
        }),
      ]);
    }
  }

  private removeHnswPoint(id: string): void {
    const label = this.idToLabel.get(id);
    if (label === undefined) return;
    try {
      this.hnswIndex.markDelete(label);
    } catch {
      // Label might not exist in the loaded index.
    }
    this.idToLabel.delete(id);
    this.labelToId.delete(label);
  }

  public async rebuildDependencyEdges(): Promise<void> {
    const pageSize = 200;
    let cursor: string | undefined;

    while (true) {
      const page = await this.db.chunk.findMany({
        select: { id: true, dependencies: true },
        orderBy: { id: "asc" },
        take: pageSize,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      await this.refreshDependencyEdges(page.map(({ id, dependencies }) => ({
        id,
        dependencies: JSON.parse(dependencies) as string[],
      })));
      if (page.length < pageSize) return;
      cursor = page[page.length - 1]!.id;
    }
  }

  private async refreshDependencyEdges(chunks: Array<Pick<Chunk, "id" | "dependencies">>): Promise<void> {
    if (chunks.length === 0) return;

    const BATCH_SIZE = 200;
    const chunkIds = chunks.map((chunk) => chunk.id);
    const uniqueDepNames = Array.from(
      new Set(chunks.flatMap((chunk) => chunk.dependencies))
    );

    const targetsByDep = new Map<string, Set<string>>();
    for (let i = 0; i < uniqueDepNames.length; i += BATCH_SIZE) {
      const depBatch = uniqueDepNames.slice(i, i + BATCH_SIZE);
      const targets = await this.db.chunk.findMany({
        where: {
          OR: [
            { name: { in: depBatch } },
            { symbolPath: { in: depBatch } },
          ],
        },
        select: { id: true, name: true, symbolPath: true },
      });

      for (const target of targets) {
        for (const key of [target.name, target.symbolPath]) {
          let set = targetsByDep.get(key);
          if (!set) {
            set = new Set<string>();
            targetsByDep.set(key, set);
          }
          set.add(target.id);
        }
      }
    }

    const edges: Array<{
      sourceChunkId: string;
      targetChunkId: string;
      dependencyName: string;
    }> = [];
    const seenPairs = new Set<string>();

    for (const chunk of chunks) {
      for (const dependencyName of chunk.dependencies) {
        const targetIds = targetsByDep.get(dependencyName);
        if (!targetIds) continue;
        for (const targetId of targetIds) {
          if (targetId === chunk.id) continue;
          const pairKey = `${chunk.id}\0${targetId}`;
          if (seenPairs.has(pairKey)) continue;
          seenPairs.add(pairKey);
          edges.push({
            sourceChunkId: chunk.id,
            targetChunkId: targetId,
            dependencyName,
          });
        }
      }
    }

    const operations: any[] = [];
    for (let i = 0; i < chunkIds.length; i += BATCH_SIZE) {
      const idBatch = chunkIds.slice(i, i + BATCH_SIZE);
      operations.push(
        this.db.chunkDependency.deleteMany({
          where: { sourceChunkId: { in: idBatch } },
        })
      );
    }
    for (let i = 0; i < edges.length; i += BATCH_SIZE) {
      const edgeBatch = edges.slice(i, i + BATCH_SIZE);
      operations.push(
        this.db.chunkDependency.createMany({
          data: edgeBatch,
        })
      );
    }

    if (operations.length > 0) {
      await this.db.$transaction(operations);
    }
  }

  /**
   * Persist the HNSW index to disk.
   */
  public saveHnswIndex(rootDir?: string): void {
    const indexPath = rootDir
      ? path.join(rootDir, HNSW_INDEX_FILE)
      : HNSW_INDEX_FILE;
    const mapPath = rootDir
      ? path.join(rootDir, HNSW_MAP_FILE)
      : HNSW_MAP_FILE;

    if (!this.hnswIndex) {
      fs.rmSync(indexPath, { force: true });
      fs.rmSync(mapPath, { force: true });
      return;
    }
    if (!this.indexDirty) return;

    const indexTempPath = `${indexPath}.tmp`;
    const mapTempPath = `${mapPath}.tmp`;
    this.hnswIndex.writeIndexSync(indexTempPath);
    fs.writeFileSync(
      mapTempPath,
      JSON.stringify(Array.from({ length: this.nextLabel }, (_, label) => this.labelToId.get(label) ?? null)),
    );
    fs.renameSync(indexTempPath, indexPath);
    fs.renameSync(mapTempPath, mapPath);
    this.indexDirty = false;
  }

  /**
   * Rebuild HNSW index from all stored embeddings in the database.
   */
  public async rebuildHnswFromDB(): Promise<number> {
    if (!hnswAvailable || !HierarchicalNSW) return 0;

    const allChunks = await this.db.chunk.findMany({
      select: { id: true, embedding: true },
      orderBy: { id: "asc" },
    });

    const validChunks = allChunks.filter((c: any) => parseStoredEmbedding(c.embedding));

    this.maxElements = Math.max(DEFAULT_MAX_ELEMENTS, validChunks.length * 2);
    this.hnswIndex = new HierarchicalNSW("cosine", this.dimensions);
    this.hnswIndex.initIndex(this.maxElements);

    this.idToLabel.clear();
    this.labelToId.clear();
    this.nextLabel = 0;

    for (const dbChunk of validChunks) {
      try {
        const embedding = parseStoredEmbedding((dbChunk as any).embedding);
        if (!embedding) continue;
        const label = this.nextLabel++;
        this.idToLabel.set(dbChunk.id, label);
        this.labelToId.set(label, dbChunk.id);
        this.hnswIndex.addPoint(embedding, label);
      } catch {
        // Skip invalid embeddings
      }
    }

    this.indexDirty = true;
    return validChunks.length;
  }

  /**
   * Get total number of chunks in the database.
   */
  public async getChunkCount(): Promise<number> {
    return this.db.chunk.count();
  }

  /**
   * Load all chunks from DB (used for BM25 recovery).
   */
  public async loadAllChunks(): Promise<Chunk[]> {
    const dbChunks = await this.db.chunk.findMany();
    return dbChunks.map((c: any) => dbChunkToChunk(c));
  }

  // ─────────────────────────────────────────────
  // Internal helpers
  // ─────────────────────────────────────────────


}

// ─────────────────────────────────────────────
// Cosine similarity (inline for fallback path)
// ─────────────────────────────────────────────

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) return 0;
  let dotProduct = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dotProduct += (a[i] as number) * (b[i] as number);
    normA += (a[i] as number) * (a[i] as number);
    normB += (b[i] as number) * (b[i] as number);
  }
  if (normA === 0 || normB === 0) return 0;
  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
}
