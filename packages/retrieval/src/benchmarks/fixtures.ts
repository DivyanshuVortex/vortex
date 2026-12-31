import type { Chunk, ChunkKind } from "../types";
import { computeContentHash, createChunkId } from "../chunking/chunk-identity";
import type { EvaluationQuery } from "../search/evaluator";

interface ChunkSpec {
  file: string;
  name: string;
  symbolPath: string;
  kind: ChunkKind;
  parent?: string;
  isExported: boolean;
  isAsync: boolean;
  signature?: string;
  dependencies: string[];
  startLine: number;
  endLine: number;
  content: string;
}

function buildChunk(spec: ChunkSpec): Chunk {
  const hash = computeContentHash(spec.content);
  const id = createChunkId(spec.file, spec.symbolPath, hash, spec.startLine);
  return {
    id,
    file: spec.file,
    language: "typescript",
    name: spec.name,
    symbolPath: spec.symbolPath,
    kind: spec.kind,
    parent: spec.parent,
    isExported: spec.isExported,
    isAsync: spec.isAsync,
    signature: spec.signature,
    dependencies: spec.dependencies,
    startLine: spec.startLine,
    endLine: spec.endLine,
    hash,
    content: spec.content,
  };
}

const RATE_LIMITER_CONFIG_CHUNK = buildChunk({
  file: "src/rate-limiter.ts",
  name: "RateLimitConfig",
  symbolPath: "RateLimitConfig",
  kind: "interface",
  isExported: true,
  isAsync: false,
  signature: "export interface RateLimitConfig",
  dependencies: [],
  startLine: 1,
  endLine: 8,
  content: `export interface RateLimitConfig {
  /** Maximum number of tokens the bucket can hold. */
  capacity: number;
  /** Number of tokens added per second. */
  refillRatePerSecond: number;
  /** Sliding window duration in milliseconds for quota accounting. */
  windowMs: number;
}`,
});

const TOKEN_BUCKET_CLASS_CHUNK = buildChunk({
  file: "src/rate-limiter.ts",
  name: "TokenBucket",
  symbolPath: "TokenBucket",
  kind: "class",
  isExported: true,
  isAsync: false,
  signature: "export class TokenBucket",
  dependencies: ["RateLimitConfig"],
  startLine: 10,
  endLine: 26,
  content: `export class TokenBucket {
  private tokens: number;
  private lastRefillMs: number;

  constructor(private readonly config: RateLimitConfig, nowMs: number = Date.now()) {
    this.tokens = config.capacity;
    this.lastRefillMs = nowMs;
  }

  get availableTokens(): number {
    return this.tokens;
  }
}`,
});

const TOKEN_BUCKET_REFILL_CHUNK = buildChunk({
  file: "src/rate-limiter.ts",
  name: "refill",
  symbolPath: "TokenBucket::refill",
  kind: "method",
  parent: "TokenBucket",
  isExported: false,
  isAsync: false,
  signature: "refill(nowMs: number): number",
  dependencies: ["TokenBucket", "RateLimitConfig"],
  startLine: 27,
  endLine: 37,
  content: `  refill(nowMs: number): number {
    const elapsedSeconds = Math.max(0, (nowMs - this.lastRefillMs) / 1000);
    const added = elapsedSeconds * this.config.refillRatePerSecond;
    this.tokens = Math.min(this.config.capacity, this.tokens + added);
    this.lastRefillMs = nowMs;
    return this.tokens;
  }`,
});

const RATE_LIMITER_CLASS_CHUNK = buildChunk({
  file: "src/rate-limiter.ts",
  name: "RateLimiter",
  symbolPath: "RateLimiter",
  kind: "class",
  isExported: true,
  isAsync: false,
  signature: "export class RateLimiter",
  dependencies: ["RateLimitConfig", "TokenBucket"],
  startLine: 39,
  endLine: 52,
  content: `export class RateLimiter {
  private readonly buckets = new Map<string, TokenBucket>();

  constructor(private readonly config: RateLimitConfig) {}

  private getOrCreateBucket(clientKey: string, nowMs: number): TokenBucket {
    let bucket = this.buckets.get(clientKey);
    if (!bucket) {
      bucket = new TokenBucket(this.config, nowMs);
      this.buckets.set(clientKey, bucket);
    }
    return bucket;
  }
}`,
});

const RATE_LIMITER_CONSUME_CHUNK = buildChunk({
  file: "src/rate-limiter.ts",
  name: "consumeToken",
  symbolPath: "RateLimiter.consumeToken",
  kind: "method",
  parent: "RateLimiter",
  isExported: false,
  isAsync: false,
  signature: "consumeToken(clientKey: string, cost = 1, nowMs = Date.now()): { allowed: boolean; remaining: number }",
  dependencies: ["RateLimiter", "TokenBucket::refill"],
  startLine: 53,
  endLine: 64,
  content: `  consumeToken(
    clientKey: string,
    cost = 1,
    nowMs = Date.now(),
  ): { allowed: boolean; remaining: number } {
    const bucket = this.getOrCreateBucket(clientKey, nowMs);
    bucket.refill(nowMs);
    if (bucket.availableTokens < cost) {
      return { allowed: false, remaining: Math.floor(bucket.availableTokens) };
    }
    return { allowed: true, remaining: Math.floor(bucket.availableTokens - cost) };
  }`,
});

const RATE_LIMITER_DISTRACTOR_CHUNK = buildChunk({
  file: "src/rate-limiter.ts",
  name: "rateLimiterUsageNotes",
  symbolPath: "rateLimiterUsageNotes",
  kind: "block",
  isExported: false,
  isAsync: false,
  dependencies: ["RateLimiter.consumeToken", "TokenBucket::refill"],
  startLine: 66,
  endLine: 74,
  content: `// Example caller snippet for API gateway middleware:
// const decision = limiter.consumeToken(req.ip, 1);
// if (!decision.allowed) {
//   metrics.increment("http.429");
//   return res.status(429).send("Quota exceeded");
// }
// Note: TokenBucket::refill is invoked automatically inside consumeToken.`,
});

const JWT_ERROR_ENUM_CHUNK = buildChunk({
  file: "src/auth/jwt-verifier.ts",
  name: "JwtVerificationErrorCode",
  symbolPath: "JwtVerificationErrorCode",
  kind: "enum",
  isExported: true,
  isAsync: false,
  signature: "export enum JwtVerificationErrorCode",
  dependencies: [],
  startLine: 1,
  endLine: 7,
  content: `export enum JwtVerificationErrorCode {
  MALFORMED_TOKEN = "MALFORMED_TOKEN",
  INVALID_SIGNATURE = "INVALID_SIGNATURE",
  TOKEN_EXPIRED = "TOKEN_EXPIRED",
  UNSUPPORTED_ALGORITHM = "UNSUPPORTED_ALGORITHM",
}`,
});

const JWT_CLAIMS_TYPE_CHUNK = buildChunk({
  file: "src/auth/jwt-verifier.ts",
  name: "VerifiedClaims",
  symbolPath: "VerifiedClaims",
  kind: "type",
  isExported: true,
  isAsync: false,
  signature: "export type VerifiedClaims",
  dependencies: [],
  startLine: 9,
  endLine: 16,
  content: `export type VerifiedClaims = {
  sub: string;
  iss: string;
  aud?: string | string[];
  exp: number;
  iat: number;
  scopes: string[];
};`,
});

const DEFAULT_CLOCK_SKEW_CHUNK = buildChunk({
  file: "src/auth/jwt-verifier.ts",
  name: "DEFAULT_CLOCK_SKEW_SECONDS",
  symbolPath: "DEFAULT_CLOCK_SKEW_SECONDS",
  kind: "variable",
  isExported: true,
  isAsync: false,
  signature: "export const DEFAULT_CLOCK_SKEW_SECONDS: number",
  dependencies: [],
  startLine: 18,
  endLine: 19,
  content: `export const DEFAULT_CLOCK_SKEW_SECONDS = 30;`,
});

const DECODE_JWT_HEADER_CHUNK = buildChunk({
  file: "src/auth/jwt-verifier.ts",
  name: "decodeJwtHeader",
  symbolPath: "decodeJwtHeader",
  kind: "function",
  isExported: true,
  isAsync: false,
  signature: "export function decodeJwtHeader(token: string): { alg: string; kid?: string }",
  dependencies: ["JwtVerificationErrorCode"],
  startLine: 21,
  endLine: 31,
  content: `export function decodeJwtHeader(token: string): { alg: string; kid?: string } {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0]) {
    throw new Error(JwtVerificationErrorCode.MALFORMED_TOKEN);
  }
  const json = Buffer.from(parts[0], "base64url").toString("utf8");
  return JSON.parse(json) as { alg: string; kid?: string };
}`,
});

const VERIFY_JWT_SIGNATURE_CHUNK = buildChunk({
  file: "src/auth/jwt-verifier.ts",
  name: "verifyJwtSignature",
  symbolPath: "verifyJwtSignature",
  kind: "function",
  isExported: true,
  isAsync: true,
  signature: "export async function verifyJwtSignature(token: string, publicKeyPem: string, nowSec?: number): Promise<VerifiedClaims>",
  dependencies: ["decodeJwtHeader", "VerifiedClaims", "JwtVerificationErrorCode", "DEFAULT_CLOCK_SKEW_SECONDS"],
  startLine: 33,
  endLine: 52,
  content: `export async function verifyJwtSignature(
  token: string,
  publicKeyPem: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<VerifiedClaims> {
  const header = decodeJwtHeader(token);
  if (header.alg !== "RS256" && header.alg !== "HS256") {
    throw new Error(JwtVerificationErrorCode.UNSUPPORTED_ALGORITHM);
  }
  const [, payloadB64, signatureB64] = token.split(".");
  if (!payloadB64 || !signatureB64 || !publicKeyPem) {
    throw new Error(JwtVerificationErrorCode.INVALID_SIGNATURE);
  }
  const claims = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as VerifiedClaims;
  if (claims.exp + DEFAULT_CLOCK_SKEW_SECONDS < nowSec) {
    throw new Error(JwtVerificationErrorCode.TOKEN_EXPIRED);
  }
  return claims;
}`,
});

const AUTH_MIDDLEWARE_DISTRACTOR_CHUNK = buildChunk({
  file: "src/auth/jwt-verifier.ts",
  name: "authMiddlewareCaller",
  symbolPath: "authMiddlewareCaller",
  kind: "function",
  isExported: false,
  isAsync: true,
  signature: "async function authMiddlewareCaller(authHeader: string, keyPem: string): Promise<string | null>",
  dependencies: ["verifyJwtSignature", "JwtVerificationErrorCode"],
  startLine: 54,
  endLine: 66,
  content: `async function authMiddlewareCaller(authHeader: string, keyPem: string): Promise<string | null> {
  const bearer = authHeader.replace(/^Bearer\\s+/i, "");
  try {
    const claims = await verifyJwtSignature(bearer, keyPem);
    return claims.sub;
  } catch (err) {
    if (err instanceof Error && err.message === JwtVerificationErrorCode.TOKEN_EXPIRED) {
      return null;
    }
    throw err;
  }
}`,
});

const CACHE_ENTRY_INTERFACE_CHUNK = buildChunk({
  file: "src/cache/lru-cache.ts",
  name: "CacheEntry",
  symbolPath: "CacheEntry",
  kind: "interface",
  isExported: true,
  isAsync: false,
  signature: "export interface CacheEntry<K, V>",
  dependencies: [],
  startLine: 1,
  endLine: 8,
  content: `export interface CacheEntry<K, V> {
  key: K;
  value: V;
  expiresAtMs?: number;
  prev: CacheEntry<K, V> | null;
  next: CacheEntry<K, V> | null;
}`,
});

const LRU_CACHE_CLASS_CHUNK = buildChunk({
  file: "src/cache/lru-cache.ts",
  name: "LruCache",
  symbolPath: "LruCache",
  kind: "class",
  isExported: true,
  isAsync: false,
  signature: "export class LruCache<K, V>",
  dependencies: ["CacheEntry"],
  startLine: 10,
  endLine: 25,
  content: `export class LruCache<K, V> {
  private readonly entries = new Map<K, CacheEntry<K, V>>();
  private head: CacheEntry<K, V> | null = null;
  private tail: CacheEntry<K, V> | null = null;

  constructor(private readonly maxCapacity: number) {
    if (maxCapacity <= 0) {
      throw new Error("LruCache maxCapacity must be positive");
    }
  }
}`,
});

const LRU_CACHE_EVICT_CHUNK = buildChunk({
  file: "src/cache/lru-cache.ts",
  name: "evictOldest",
  symbolPath: "LruCache.evictOldest",
  kind: "method",
  parent: "LruCache",
  isExported: false,
  isAsync: false,
  signature: "evictOldest(): CacheEntry<K, V> | null",
  dependencies: ["LruCache", "CacheEntry"],
  startLine: 26,
  endLine: 40,
  content: `  evictOldest(): CacheEntry<K, V> | null {
    if (!this.tail) {
      return null;
    }
    const oldest = this.tail;
    this.entries.delete(oldest.key);
    if (oldest.prev) {
      oldest.prev.next = null;
      this.tail = oldest.prev;
    } else {
      this.head = null;
      this.tail = null;
    }
    oldest.prev = null;
    return oldest;
  }`,
});

const LRU_CACHE_GET_CHUNK = buildChunk({
  file: "src/cache/lru-cache.ts",
  name: "get",
  symbolPath: "LruCache.get",
  kind: "method",
  parent: "LruCache",
  isExported: false,
  isAsync: false,
  signature: "get(key: K, nowMs = Date.now()): V | undefined",
  dependencies: ["LruCache", "CacheEntry"],
  startLine: 42,
  endLine: 55,
  content: `  get(key: K, nowMs = Date.now()): V | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      return undefined;
    }
    if (entry.expiresAtMs !== undefined && entry.expiresAtMs <= nowMs) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }`,
});

const LRU_CACHE_SET_CHUNK = buildChunk({
  file: "src/cache/lru-cache.ts",
  name: "set",
  symbolPath: "LruCache.set",
  kind: "method",
  parent: "LruCache",
  isExported: false,
  isAsync: false,
  signature: "set(key: K, value: V, ttlMs?: number): void",
  dependencies: ["LruCache", "LruCache.evictOldest", "CacheEntry"],
  startLine: 57,
  endLine: 72,
  content: `  set(key: K, value: V, ttlMs?: number): void {
    if (this.entries.size >= this.maxCapacity && !this.entries.has(key)) {
      this.evictOldest();
    }
    const node: CacheEntry<K, V> = {
      key,
      value,
      expiresAtMs: ttlMs !== undefined ? Date.now() + ttlMs : undefined,
      prev: null,
      next: this.head,
    };
    this.entries.set(key, node);
    this.head = node;
    if (!this.tail) {
      this.tail = node;
    }
  }`,
});

const LRU_CACHE_DISTRACTOR_CHUNK = buildChunk({
  file: "src/cache/lru-cache.ts",
  name: "cacheEvictionNotes",
  symbolPath: "cacheEvictionNotes",
  kind: "block",
  isExported: false,
  isAsync: false,
  dependencies: ["LruCache", "LruCache.evictOldest"],
  startLine: 74,
  endLine: 80,
  content: `/*
 * Architecture note: LruCache keeps O(1) lookup via Map and O(1) eviction
 * via doubly linked list. Callers should not invoke evictOldest directly
 * unless forcing manual memory pressure relief.
 */`,
});

const WAL_RECORD_TYPE_ENUM_CHUNK = buildChunk({
  file: "src/storage/wal-writer.ts",
  name: "WalRecordType",
  symbolPath: "WalRecordType",
  kind: "enum",
  isExported: true,
  isAsync: false,
  signature: "export enum WalRecordType",
  dependencies: [],
  startLine: 1,
  endLine: 6,
  content: `export enum WalRecordType {
  PUT = 1,
  DELETE = 2,
  CHECKPOINT = 3,
}`,
});

const WAL_WRITE_OPTIONS_CHUNK = buildChunk({
  file: "src/storage/wal-writer.ts",
  name: "WalWriteOptions",
  symbolPath: "WalWriteOptions",
  kind: "interface",
  isExported: true,
  isAsync: false,
  signature: "export interface WalWriteOptions",
  dependencies: [],
  startLine: 8,
  endLine: 14,
  content: `export interface WalWriteOptions {
  segmentMaxBytes: number;
  fsyncOnWrite: boolean;
  includeChecksum: boolean;
}`,
});

const CALCULATE_MAX_OFFSET_CHUNK = buildChunk({
  file: "src/storage/wal-writer.ts",
  name: "calculateMaxOffset",
  symbolPath: "calculateMaxOffset",
  kind: "function",
  isExported: true,
  isAsync: false,
  signature: "export function calculateMaxOffset(headerBytes: number, recordSizes: readonly number[]): number",
  dependencies: [],
  startLine: 16,
  endLine: 24,
  content: `export function calculateMaxOffset(
  headerBytes: number,
  recordSizes: readonly number[],
): number {
  let offset = Math.max(0, headerBytes);
  for (const size of recordSizes) {
    offset += Math.max(0, size);
  }
  return offset;
}`,
});

const WAL_WRITER_CLASS_CHUNK = buildChunk({
  file: "src/storage/wal-writer.ts",
  name: "WalWriter",
  symbolPath: "WalWriter",
  kind: "class",
  isExported: true,
  isAsync: false,
  signature: "export class WalWriter",
  dependencies: ["WalWriteOptions", "WalRecordType"],
  startLine: 26,
  endLine: 37,
  content: `export class WalWriter {
  private currentOffset = 0;

  constructor(
    private readonly segmentPath: string,
    private readonly options: WalWriteOptions,
  ) {}

  get offset(): number {
    return this.currentOffset;
  }
}`,
});

const WAL_WRITER_APPEND_CHUNK = buildChunk({
  file: "src/storage/wal-writer.ts",
  name: "appendRecord",
  symbolPath: "WalWriter.appendRecord",
  kind: "method",
  parent: "WalWriter",
  isExported: false,
  isAsync: true,
  signature: "async appendRecord(type: WalRecordType, payload: Uint8Array): Promise<number>",
  dependencies: ["WalWriter", "WalRecordType", "WalWriteOptions"],
  startLine: 38,
  endLine: 51,
  content: `  async appendRecord(type: WalRecordType, payload: Uint8Array): Promise<number> {
    const frameBytes = 8 + payload.byteLength;
    if (this.currentOffset + frameBytes > this.options.segmentMaxBytes) {
      throw new Error(\`WAL segment \${this.segmentPath} exceeded max bytes\`);
    }
    const writeOffset = this.currentOffset;
    this.currentOffset += frameBytes;
    if (this.options.fsyncOnWrite && type !== WalRecordType.CHECKPOINT) {
      await Promise.resolve();
    }
    return writeOffset;
  }`,
});

const WAL_RECOVERY_DISTRACTOR_CHUNK = buildChunk({
  file: "src/storage/wal-writer.ts",
  name: "walRecoveryCaller",
  symbolPath: "walRecoveryCaller",
  kind: "function",
  isExported: false,
  isAsync: true,
  signature: "async function walRecoveryCaller(sizes: number[]): Promise<number>",
  dependencies: ["calculateMaxOffset", "WalRecordType"],
  startLine: 53,
  endLine: 60,
  content: `async function walRecoveryCaller(sizes: number[]): Promise<number> {
  // Replay helper delegates offset calculation to calculateMaxOffset
  const endOffset = calculateMaxOffset(64, sizes);
  return endOffset;
}`,
});

const QUERY_AST_NODE_TYPE_CHUNK = buildChunk({
  file: "src/search/query-parser.ts",
  name: "QueryAstNode",
  symbolPath: "QueryAstNode",
  kind: "type",
  isExported: true,
  isAsync: false,
  signature: "export type QueryAstNode",
  dependencies: [],
  startLine: 1,
  endLine: 6,
  content: `export type QueryAstNode =
  | { kind: "term"; value: string }
  | { kind: "phrase"; value: string }
  | { kind: "and"; left: QueryAstNode; right: QueryAstNode }
  | { kind: "or"; left: QueryAstNode; right: QueryAstNode }
  | { kind: "not"; child: QueryAstNode };`,
});

const QUERY_SYNTAX_ERROR_CLASS_CHUNK = buildChunk({
  file: "src/search/query-parser.ts",
  name: "QuerySyntaxError",
  symbolPath: "QuerySyntaxError",
  kind: "class",
  isExported: true,
  isAsync: false,
  signature: "export class QuerySyntaxError extends Error",
  dependencies: [],
  startLine: 8,
  endLine: 15,
  content: `export class QuerySyntaxError extends Error {
  constructor(
    message: string,
    public readonly position: number,
  ) {
    super(\`\${message} at offset \${position}\`);
    this.name = "QuerySyntaxError";
  }
}`,
});

const MAX_QUERY_DEPTH_CHUNK = buildChunk({
  file: "src/search/query-parser.ts",
  name: "MAX_QUERY_DEPTH",
  symbolPath: "MAX_QUERY_DEPTH",
  kind: "variable",
  isExported: true,
  isAsync: false,
  signature: "export const MAX_QUERY_DEPTH: number",
  dependencies: [],
  startLine: 17,
  endLine: 18,
  content: `export const MAX_QUERY_DEPTH = 16;`,
});

const TOKENIZE_QUERY_CHUNK = buildChunk({
  file: "src/search/query-parser.ts",
  name: "tokenizeQuery",
  symbolPath: "tokenizeQuery",
  kind: "function",
  isExported: true,
  isAsync: false,
  signature: "export function tokenizeQuery(input: string): string[]",
  dependencies: ["QuerySyntaxError"],
  startLine: 20,
  endLine: 33,
  content: `export function tokenizeQuery(input: string): string[] {
  const tokens: string[] = [];
  const pattern = /"([^"]+)"|\\(|\\)|\\S+/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(input)) !== null) {
    tokens.push(match[0]);
  }
  return tokens;
}`,
});

const PARSE_SEARCH_QUERY_CHUNK = buildChunk({
  file: "src/search/query-parser.ts",
  name: "parseSearchQuery",
  symbolPath: "parseSearchQuery",
  kind: "function",
  isExported: true,
  isAsync: false,
  signature: "export function parseSearchQuery(input: string): QueryAstNode",
  dependencies: ["tokenizeQuery", "QueryAstNode", "QuerySyntaxError", "MAX_QUERY_DEPTH"],
  startLine: 35,
  endLine: 52,
  content: `export function parseSearchQuery(input: string): QueryAstNode {
  const tokens = tokenizeQuery(input);
  if (tokens.length === 0) {
    throw new QuerySyntaxError("Empty search query", 0);
  }
  if (tokens.length > MAX_QUERY_DEPTH * 4) {
    throw new QuerySyntaxError("Query exceeds maximum depth", input.length);
  }
  const first = tokens[0]!;
  if (first.startsWith('"') && first.endsWith('"')) {
    return { kind: "phrase", value: first.slice(1, -1) };
  }
  return { kind: "term", value: first };
}`,
});

const QUERY_PARSER_DISTRACTOR_CHUNK = buildChunk({
  file: "src/search/query-parser.ts",
  name: "queryParserExamples",
  symbolPath: "queryParserExamples",
  kind: "block",
  isExported: false,
  isAsync: false,
  dependencies: ["parseSearchQuery", "tokenizeQuery"],
  startLine: 54,
  endLine: 60,
  content: `// Supported boolean query examples:
// - '(alpha AND beta) OR "exact phrase"'
// - 'NOT deprecated'
// Callers should catch QuerySyntaxError for malformed parentheses.`,
});

const BACKOFF_STRATEGY_TYPE_CHUNK = buildChunk({
  file: "src/network/retry-policy.ts",
  name: "BackoffStrategy",
  symbolPath: "BackoffStrategy",
  kind: "type",
  isExported: true,
  isAsync: false,
  signature: "export type BackoffStrategy",
  dependencies: [],
  startLine: 1,
  endLine: 2,
  content: `export type BackoffStrategy = "exponential" | "linear" | "constant";`,
});

const RETRY_POLICY_CONFIG_CHUNK = buildChunk({
  file: "src/network/retry-policy.ts",
  name: "RetryPolicyConfig",
  symbolPath: "RetryPolicyConfig",
  kind: "interface",
  isExported: true,
  isAsync: false,
  signature: "export interface RetryPolicyConfig",
  dependencies: ["BackoffStrategy"],
  startLine: 4,
  endLine: 11,
  content: `export interface RetryPolicyConfig {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitterFactor: number;
  strategy: BackoffStrategy;
}`,
});

const DEFAULT_RETRY_POLICY_CHUNK = buildChunk({
  file: "src/network/retry-policy.ts",
  name: "DEFAULT_RETRY_POLICY",
  symbolPath: "DEFAULT_RETRY_POLICY",
  kind: "variable",
  isExported: true,
  isAsync: false,
  signature: "export const DEFAULT_RETRY_POLICY: RetryPolicyConfig",
  dependencies: ["RetryPolicyConfig"],
  startLine: 13,
  endLine: 20,
  content: `export const DEFAULT_RETRY_POLICY: RetryPolicyConfig = {
  maxAttempts: 4,
  baseDelayMs: 100,
  maxDelayMs: 5000,
  jitterFactor: 0.2,
  strategy: "exponential",
};`,
});

const COMPUTE_BACKOFF_DELAY_CHUNK = buildChunk({
  file: "src/network/retry-policy.ts",
  name: "computeBackoffDelay",
  symbolPath: "computeBackoffDelay",
  kind: "function",
  isExported: true,
  isAsync: false,
  signature: "export function computeBackoffDelay(attempt: number, config: RetryPolicyConfig, randomValue = Math.random()): number",
  dependencies: ["RetryPolicyConfig"],
  startLine: 22,
  endLine: 37,
  content: `export function computeBackoffDelay(
  attempt: number,
  config: RetryPolicyConfig,
  randomValue = Math.random(),
): number {
  const safeAttempt = Math.max(1, attempt);
  const rawDelay =
    config.strategy === "exponential"
      ? config.baseDelayMs * Math.pow(2, safeAttempt - 1)
      : config.strategy === "linear"
        ? config.baseDelayMs * safeAttempt
        : config.baseDelayMs;
  const bounded = Math.min(config.maxDelayMs, rawDelay);
  const jitter = bounded * config.jitterFactor * (randomValue * 2 - 1);
  return Math.max(0, Math.round(bounded + jitter));
}`,
});

const EXECUTE_WITH_RETRY_CHUNK = buildChunk({
  file: "src/network/retry-policy.ts",
  name: "executeWithRetry",
  symbolPath: "executeWithRetry",
  kind: "function",
  isExported: true,
  isAsync: true,
  signature: "export async function executeWithRetry<T>(operation: () => Promise<T>, config?: RetryPolicyConfig): Promise<T>",
  dependencies: ["RetryPolicyConfig", "DEFAULT_RETRY_POLICY", "computeBackoffDelay"],
  startLine: 39,
  endLine: 56,
  content: `export async function executeWithRetry<T>(
  operation: () => Promise<T>,
  config: RetryPolicyConfig = DEFAULT_RETRY_POLICY,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= config.maxAttempts; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt < config.maxAttempts) {
        const delayMs = computeBackoffDelay(attempt, config);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }
  throw lastError;
}`,
});

const RETRY_CALLER_DISTRACTOR_CHUNK = buildChunk({
  file: "src/network/retry-policy.ts",
  name: "retryCallerSnippet",
  symbolPath: "retryCallerSnippet",
  kind: "block",
  isExported: false,
  isAsync: false,
  dependencies: ["executeWithRetry", "computeBackoffDelay"],
  startLine: 58,
  endLine: 64,
  content: `// Sample HTTP client wrapper using executeWithRetry and computeBackoffDelay:
// const result = await executeWithRetry(() => fetchJson(url), DEFAULT_RETRY_POLICY);
// Logs backoff delay computed by computeBackoffDelay on transient 503 responses.`,
});

export const BENCHMARK_CORPUS: readonly Chunk[] = [
  RATE_LIMITER_CONFIG_CHUNK,
  TOKEN_BUCKET_CLASS_CHUNK,
  TOKEN_BUCKET_REFILL_CHUNK,
  RATE_LIMITER_CLASS_CHUNK,
  RATE_LIMITER_CONSUME_CHUNK,
  RATE_LIMITER_DISTRACTOR_CHUNK,
  JWT_ERROR_ENUM_CHUNK,
  JWT_CLAIMS_TYPE_CHUNK,
  DEFAULT_CLOCK_SKEW_CHUNK,
  DECODE_JWT_HEADER_CHUNK,
  VERIFY_JWT_SIGNATURE_CHUNK,
  AUTH_MIDDLEWARE_DISTRACTOR_CHUNK,
  CACHE_ENTRY_INTERFACE_CHUNK,
  LRU_CACHE_CLASS_CHUNK,
  LRU_CACHE_EVICT_CHUNK,
  LRU_CACHE_GET_CHUNK,
  LRU_CACHE_SET_CHUNK,
  LRU_CACHE_DISTRACTOR_CHUNK,
  WAL_RECORD_TYPE_ENUM_CHUNK,
  WAL_WRITE_OPTIONS_CHUNK,
  CALCULATE_MAX_OFFSET_CHUNK,
  WAL_WRITER_CLASS_CHUNK,
  WAL_WRITER_APPEND_CHUNK,
  WAL_RECOVERY_DISTRACTOR_CHUNK,
  QUERY_AST_NODE_TYPE_CHUNK,
  QUERY_SYNTAX_ERROR_CLASS_CHUNK,
  MAX_QUERY_DEPTH_CHUNK,
  TOKENIZE_QUERY_CHUNK,
  PARSE_SEARCH_QUERY_CHUNK,
  QUERY_PARSER_DISTRACTOR_CHUNK,
  BACKOFF_STRATEGY_TYPE_CHUNK,
  RETRY_POLICY_CONFIG_CHUNK,
  DEFAULT_RETRY_POLICY_CHUNK,
  COMPUTE_BACKOFF_DELAY_CHUNK,
  EXECUTE_WITH_RETRY_CHUNK,
  RETRY_CALLER_DISTRACTOR_CHUNK,
];

export const BENCHMARK_QUERIES: readonly EvaluationQuery[] = [
  {
    id: "q-concept-rate-limit",
    query: "preventing burst traffic and throttling client requests",
    relevantIds: [RATE_LIMITER_CLASS_CHUNK.id, RATE_LIMITER_CONSUME_CHUNK.id],
  },
  {
    id: "q-concept-lru-eviction",
    query: "removing stale least recently used items when memory is full",
    relevantIds: [LRU_CACHE_EVICT_CHUNK.id, LRU_CACHE_CLASS_CHUNK.id],
  },
  {
    id: "q-concept-retry-backoff",
    query: "handling transient network failures with exponential waiting",
    relevantIds: [COMPUTE_BACKOFF_DELAY_CHUNK.id, EXECUTE_WITH_RETRY_CHUNK.id],
  },
  {
    id: "q-concept-jwt-auth",
    query: "cryptographic token validation and expiration checking",
    relevantIds: [VERIFY_JWT_SIGNATURE_CHUNK.id, JWT_ERROR_ENUM_CHUNK.id],
  },
  {
    id: "q-concept-wal-durability",
    query: "durable append-only log persistence before applying mutations",
    relevantIds: [WAL_WRITER_CLASS_CHUNK.id, WAL_WRITER_APPEND_CHUNK.id],
  },
  {
    id: "q-concept-query-ast",
    query: "lexing and building syntax tree for boolean text search",
    relevantIds: [PARSE_SEARCH_QUERY_CHUNK.id, TOKENIZE_QUERY_CHUNK.id],
  },

  {
    id: "q-symbol-calculateMaxOffset",
    query: "calculateMaxOffset",
    relevantIds: [CALCULATE_MAX_OFFSET_CHUNK.id],
  },
  {
    id: "q-symbol-verifyJwtSignature",
    query: "verifyJwtSignature",
    relevantIds: [VERIFY_JWT_SIGNATURE_CHUNK.id],
  },
  {
    id: "q-symbol-computeBackoffDelay",
    query: "computeBackoffDelay",
    relevantIds: [COMPUTE_BACKOFF_DELAY_CHUNK.id],
  },

  {
    id: "q-qualified-rate-limiter-consume",
    query: "RateLimiter.consumeToken",
    relevantIds: [RATE_LIMITER_CONSUME_CHUNK.id],
  },
  {
    id: "q-qualified-token-bucket-refill",
    query: "TokenBucket::refill",
    relevantIds: [TOKEN_BUCKET_REFILL_CHUNK.id],
  },
  {
    id: "q-qualified-lru-evict-oldest",
    query: "LruCache.evictOldest",
    relevantIds: [LRU_CACHE_EVICT_CHUNK.id],
  },

  {
    id: "q-multi-rate-limit-config-bucket",
    query: "RateLimitConfig TokenBucket",
    relevantIds: [RATE_LIMITER_CONFIG_CHUNK.id, TOKEN_BUCKET_CLASS_CHUNK.id],
  },
  {
    id: "q-multi-retry-config-default",
    query: "RetryPolicyConfig DEFAULT_RETRY_POLICY",
    relevantIds: [RETRY_POLICY_CONFIG_CHUNK.id, DEFAULT_RETRY_POLICY_CHUNK.id],
  },
];

const CONCEPT_GROUPS: readonly (readonly string[])[] = [
  ["rate", "limit", "limiter", "throttle", "throttling", "quota", "burst", "traffic", "bucket", "token", "tokens", "refill", "consume"],
  ["cache", "lru", "evict", "eviction", "oldest", "stale", "capacity", "memory", "head", "tail", "ttl", "expires"],
  ["jwt", "auth", "verify", "verifier", "signature", "cryptographic", "hmac", "rsa", "claims", "expired", "expiration", "decode", "header", "skew", "bearer"],
  ["wal", "write", "ahead", "log", "durable", "persistence", "append", "segment", "offset", "crc32", "checksum", "record", "recovery", "fsync", "mutation", "mutations"],
  ["query", "parse", "parser", "ast", "syntax", "tree", "lex", "lexing", "tokenize", "boolean", "phrase", "operator", "depth"],
  ["retry", "retries", "backoff", "exponential", "linear", "constant", "delay", "jitter", "transient", "network", "failure", "failures", "attempt", "attempts", "waiting"],
  ["error", "exception", "invalid", "malformed", "throw", "fail", "unsupported", "code"],
  ["config", "configuration", "options", "default", "policy", "strategy", "window"],
  ["async", "await", "promise", "sleep", "timeout", "resolve"],
  ["map", "list", "node", "entry", "entries", "prev", "next", "doubly", "linked"],
  ["interface", "type", "class", "enum", "export", "function", "method"],
  ["calculate", "compute", "math", "max", "min", "round", "floor", "count", "size", "bytes"],
  ["client", "request", "requests", "http", "gateway", "middleware", "status"],
  ["key", "value", "get", "set", "delete", "put", "checkpoint"],
  ["buffer", "base64url", "json", "utf8", "uint8array", "payload", "serialize"],
  ["test", "example", "examples", "snippet", "note", "notes", "caller"],
];

const CONCEPT_DIMENSIONS = CONCEPT_GROUPS.length;
const HASHED_DIMENSIONS = 112;
const EMBEDDING_DIMENSIONS = CONCEPT_DIMENSIONS + HASHED_DIMENSIONS;

const CONCEPT_INDEX_BY_TERM: ReadonlyMap<string, readonly number[]> = (() => {
  const map = new Map<string, number[]>();
  for (let conceptIdx = 0; conceptIdx < CONCEPT_GROUPS.length; conceptIdx++) {
    const terms = CONCEPT_GROUPS[conceptIdx]!;
    for (const term of terms) {
      const existing = map.get(term);
      if (existing) {
        existing.push(conceptIdx);
      } else {
        map.set(term, [conceptIdx]);
      }
    }
  }
  return map;
})();

function fnv1aHash(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function tokenizeForEmbedding(text: string): string[] {
  const rawMatches = text.match(/[A-Za-z0-9]+/g);
  if (!rawMatches) {
    return [];
  }

  const tokens: string[] = [];
  for (const raw of rawMatches) {
    const lower = raw.toLowerCase();
    tokens.push(lower);

    const subParts = raw
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .toLowerCase()
      .split(/\s+/);

    if (subParts.length > 1) {
      for (const part of subParts) {
        if (part.length > 0 && part !== lower) {
          tokens.push(part);
        }
      }
    }
  }
  return tokens;
}

export function embedTextDeterministic(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  const tokens = tokenizeForEmbedding(text);
  if (tokens.length === 0) {
    return vector;
  }

  const termCounts = new Map<string, number>();
  for (const token of tokens) {
    termCounts.set(token, (termCounts.get(token) ?? 0) + 1);
  }

  for (const [term, count] of termCounts.entries()) {
    const tfWeight = 1 + Math.log(count);

    const conceptIndices = CONCEPT_INDEX_BY_TERM.get(term);
    if (conceptIndices) {
      for (const conceptIdx of conceptIndices) {
        vector[conceptIdx] = (vector[conceptIdx] ?? 0) + tfWeight * 2.0;
      }
    }

    const bucket = CONCEPT_DIMENSIONS + (fnv1aHash(term) % HASHED_DIMENSIONS);
    vector[bucket] = (vector[bucket] ?? 0) + tfWeight;

    if (term.length >= 3) {
      for (let i = 0; i <= term.length - 3; i++) {
        const trigram = term.slice(i, i + 3);
        const trigramBucket = CONCEPT_DIMENSIONS + (fnv1aHash(`3g:${trigram}`) % HASHED_DIMENSIONS);
        vector[trigramBucket] = (vector[trigramBucket] ?? 0) + 0.35;
      }
    }
  }

  let normSq = 0;
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    const val = vector[i] ?? 0;
    normSq += val * val;
  }
  if (normSq === 0) {
    return vector;
  }

  const norm = Math.sqrt(normSq);
  for (let i = 0; i < EMBEDDING_DIMENSIONS; i++) {
    vector[i] = (vector[i] ?? 0) / norm;
  }

  return vector;
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) {
    throw new Error(`Vector dimension mismatch: ${a.length} !== ${b.length}.`);
  }

  let dot = 0;
  let normASq = 0;
  let normBSq = 0;

  for (let i = 0; i < a.length; i++) {
    const va = a[i] ?? 0;
    const vb = b[i] ?? 0;
    dot += va * vb;
    normASq += va * va;
    normBSq += vb * vb;
  }

  if (normASq === 0 || normBSq === 0) {
    return 0;
  }

  return dot / (Math.sqrt(normASq) * Math.sqrt(normBSq));
}

export interface InMemoryChunkLoader {
  readonly size: number;
  get(id: string): Chunk | undefined;
  getMany(ids: readonly string[]): Chunk[];
  list(): readonly Chunk[];
}

export function createInMemoryChunkLoader(chunks: readonly Chunk[] = BENCHMARK_CORPUS): InMemoryChunkLoader {
  const byId = new Map<string, Chunk>();
  for (const chunk of chunks) {
    byId.set(chunk.id, chunk);
  }

  return {
    size: byId.size,
    get(id: string): Chunk | undefined {
      return byId.get(id);
    },
    getMany(ids: readonly string[]): Chunk[] {
      const result: Chunk[] = [];
      for (const id of ids) {
        const chunk = byId.get(id);
        if (chunk) {
          result.push(chunk);
        }
      }
      return result;
    },
    list(): readonly Chunk[] {
      return chunks;
    },
  };
}
