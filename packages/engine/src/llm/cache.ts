import { findProjectRoot, openDatabase } from "@vortex/db";
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";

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
  private static workingModels = new Map<string, WorkingModelEntry>();
  private static databases = new Map<string, ReturnType<typeof openDatabase>>();

  private static projectRoot(rootDir = process.cwd()): string {
    const absolute = path.resolve(rootDir);
    try {
      return findProjectRoot(fs.realpathSync(absolute));
    } catch {
      return absolute;
    }
  }

  private static sessionKey(key: string, rootDir?: string): string {
    return `${this.projectRoot(rootDir)}\0${key}`;
  }

  private static database(root: string): ReturnType<typeof openDatabase> {
    let db = this.databases.get(root);
    if (!db) {
      db = openDatabase(root).catch(error => {
        this.databases.delete(root);
        throw error;
      });
      this.databases.set(root, db);
    }
    return db;
  }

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

  private static getSessionEntry(cacheKey: string, rootDir?: string): string | null {
    const key = this.sessionKey(cacheKey, rootDir);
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

  private static setSessionEntry(cacheKey: string, value: string, rootDir?: string): void {
    const key = this.sessionKey(cacheKey, rootDir);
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
  public static async getCache(key: string, rootDir?: string): Promise<string | null> {
    const sessionHit = this.getSessionEntry(key, rootDir);
    if (sessionHit !== null) {
      return sessionHit;
    }

    try {
      const db = await this.database(this.projectRoot(rootDir));
      const entry = await db.lLMCache.findUnique({
        where: { key },
      });

      if (!entry) return null;

      this.setSessionEntry(key, entry.response, rootDir);

      db.lLMCache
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
  }, rootDir?: string): Promise<void> {
    this.setSessionEntry(data.key, data.response, rootDir);

    try {
      const db = await this.database(this.projectRoot(rootDir));
      await db.lLMCache.upsert({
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

      this.cleanupOldCache(db).catch(() => {});
    } catch (err) {
      console.warn("Failed to write to LLM Cache:", err);
    }
  }

  /**
   * Clears all entries from the cache.
   */
  public static async clearCache(rootDir?: string): Promise<void> {
    const root = this.projectRoot(rootDir);
    const db = await this.database(root);
    await db.lLMCache.deleteMany();
    for (const key of this.sessionCache.keys()) {
      if (key.startsWith(`${root}\0`)) this.sessionCache.delete(key);
    }
    this.workingModels.delete(root);
  }

  public static async getWorkingModel(rootDir?: string): Promise<string | null> {
    const root = this.projectRoot(rootDir);
    const entry = this.workingModels.get(root);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
      this.workingModels.delete(root);
      return null;
    }
    return entry.model;
  }

  public static async setWorkingModel(model: string, rootDir?: string): Promise<void> {
    this.workingModels.set(this.projectRoot(rootDir), {
      model,
      expiresAt: Date.now() + SESSION_CACHE_TTL_MS,
    });
  }

  /**
   * Returns cache statistics.
   */
  public static async getStats(rootDir?: string): Promise<{
    entries: number;
    hits: number;
    storage: number;
  }> {
    const root = this.projectRoot(rootDir);
    const db = await this.database(root);
    const entries = await db.lLMCache.count();
    const result = await db.lLMCache.aggregate({
      _sum: { hitCount: true },
    });

    let storageBytes = 0;
    try {
      const dbPath = path.join(root, ".vortex.db");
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
  private static async cleanupOldCache(db: Awaited<ReturnType<typeof openDatabase>>): Promise<void> {
    const fourteenDaysAgo = new Date();
    fourteenDaysAgo.setDate(fourteenDaysAgo.getDate() - 14);

    await db.lLMCache.deleteMany({
      where: {
        lastAccessedAt: {
          lt: fourteenDaysAgo,
        },
      },
    });
  }
}
