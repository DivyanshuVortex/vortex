import { prisma } from "@vortex/db";
import * as crypto from "crypto";

export interface CacheKeyParams {
  provider: string;
  model: string;
  userPrompt: string;
  systemPrompt?: string;
  retrievalContextHash?: string;
  commitHash?: string;
  temperature?: number;
}

interface SessionCacheEntry {
  value: string;
  expiresAt: number;
}

interface WorkingModelEntry {
  model: string;
  expiresAt: number;
}

const MAX_SESSION_CACHE_ENTRIES = 256;
const SESSION_CACHE_TTL_MS = 15 * 60 * 1000;

export class LLMCacheManager {
  private static sessionCache = new Map<string, SessionCacheEntry>();
  private static workingModel: WorkingModelEntry | null = null;

  /**
   * Generates a deterministic SHA-256 cache key.
   */
  public static generateCacheKey(params: CacheKeyParams): { key: string; promptHash: string; contextHash: string } {
    const promptHash = crypto
      .createHash("sha256")
      .update(params.systemPrompt || "")
      .update(params.userPrompt)
      .digest("hex");

    const contextHash = crypto
      .createHash("sha256")
      .update(params.retrievalContextHash || "")
      .digest("hex");

    const key = crypto
      .createHash("sha256")
      .update(
        JSON.stringify({
          provider: params.provider,
          model: params.model,
          promptHash,
          contextHash,
          commitHash: params.commitHash || "",
          temperature: params.temperature || 0,
        })
      )
      .digest("hex");

    return { key, promptHash, contextHash };
  }

  private static getSessionEntry(key: string): string | null {
    const entry = this.sessionCache.get(key);
    if (!entry) return null;

    if (Date.now() >= entry.expiresAt) {
      this.sessionCache.delete(key);
      return null;
    }

    // Refresh LRU order
    this.sessionCache.delete(key);
    this.sessionCache.set(key, entry);
    return entry.value;
  }

  private static setSessionEntry(key: string, value: string): void {
    if (this.sessionCache.has(key)) {
      this.sessionCache.delete(key);
    } else if (this.sessionCache.size >= MAX_SESSION_CACHE_ENTRIES) {
      const oldestKey = this.sessionCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.sessionCache.delete(oldestKey);
      }
    }

    this.sessionCache.set(key, {
      value,
      expiresAt: Date.now() + SESSION_CACHE_TTL_MS,
    });
  }

  /**
   * Retrieves a cached response if it exists.
   * Updates lastAccessedAt and hitCount on cache hit.
   */
  public static async getCache(key: string): Promise<string | null> {
    const sessionHit = this.getSessionEntry(key);
    if (sessionHit !== null) {
      return sessionHit;
    }

    try {
      const entry = await prisma.lLMCache.findUnique({
        where: { key },
      });

      if (!entry) return null;

      this.setSessionEntry(key, entry.response);

      prisma.lLMCache
        .update({
          where: { key },
          data: {
            lastAccessedAt: new Date(),
            hitCount: { increment: 1 },
          },
        })
        .catch((err) => console.warn("Failed to update cache stats:", err));

      return entry.response;
    } catch (err) {
      console.warn("Failed to read from LLM Cache:", err);
      return null;
    }
  }

  /**
   * Saves a successful LLM response to the cache.
   */
  public static async setCache(data: {
    key: string;
    model: string;
    response: string;
    promptHash: string;
    contextHash: string;
    commitHash?: string;
  }): Promise<void> {
    this.setSessionEntry(data.key, data.response);

    try {
      await prisma.lLMCache.upsert({
        where: { key: data.key },
        create: {
          key: data.key,
          model: data.model,
          response: data.response,
          promptHash: data.promptHash,
          contextHash: data.contextHash,
          commitHash: data.commitHash,
        },
        update: {
          response: data.response,
          lastAccessedAt: new Date(),
        },
      });

      this.cleanupOldCache().catch(() => {});
    } catch (err) {
      console.warn("Failed to write to LLM Cache:", err);
    }
  }

  /**
   * Clears all entries from the cache.
   */
  public static async clearCache(): Promise<void> {
    this.sessionCache.clear();
    this.workingModel = null;
    await prisma.lLMCache.deleteMany();
  }

  /**
   * Gets the last successfully working model within the last 15 minutes.
   */
  public static async getWorkingModel(): Promise<string | null> {
    if (!this.workingModel) return null;
    if (Date.now() >= this.workingModel.expiresAt) {
      this.workingModel = null;
      return null;
    }
    return this.workingModel.model;
  }

  /**
   * Caches the successfully working model in memory.
   */
  public static async setWorkingModel(model: string): Promise<void> {
    this.workingModel = {
      model,
      expiresAt: Date.now() + SESSION_CACHE_TTL_MS,
    };
  }

  /**
   * Returns cache statistics.
   */
  public static async getStats(): Promise<{
    entries: number;
    hits: number;
    storage: number;
  }> {
    const entries = await prisma.lLMCache.count();
    const result = await prisma.lLMCache.aggregate({
      _sum: { hitCount: true },
    });

    let storageBytes = 0;
    try {
      const fs = require("fs");
      const path = require("path");
      const dbPath = path.resolve(process.cwd(), ".vortex.db");
      if (fs.existsSync(dbPath)) {
        storageBytes = fs.statSync(dbPath).size;
      }
    } catch {
      // ignore
    }

    return {
      entries,
      hits: result._sum.hitCount || 0,
      storage: storageBytes,
    };
  }

  /**
   * Deletes cache entries older than 14 days.
   */
  private static async cleanupOldCache(): Promise<void> {
    const fourteenDaysAgo = new Date();
    fourteenDaysAgo.setDate(fourteenDaysAgo.getDate() - 14);

    await prisma.lLMCache.deleteMany({
      where: {
        lastAccessedAt: {
          lt: fourteenDaysAgo,
        },
      },
    });
  }
}
