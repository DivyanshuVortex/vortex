export const EMBEDDING_VERSION = "Xenova/all-MiniLM-L6-v2:quantized:v1";

interface StoredEmbedding {
  version: string;
  vector: number[];
}

export function serializeEmbedding(vector: number[]): string {
  return JSON.stringify({ version: EMBEDDING_VERSION, vector });
}

export function parseStoredEmbedding(value: string | null | undefined): number[] | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.every((item) => typeof item === "number")) {
      return parsed as number[];
    }
    if (
      parsed &&
      typeof parsed === "object" &&
      "vector" in parsed &&
      Array.isArray((parsed as StoredEmbedding).vector) &&
      (parsed as StoredEmbedding).vector.every((item) => typeof item === "number")
    ) {
      return (parsed as StoredEmbedding).vector;
    }
  } catch {
    return null;
  }
  return null;
}

export function hasCurrentEmbedding(value: string | null | undefined): boolean {
  if (!value) return false;
  try {
    const parsed: unknown = JSON.parse(value);
    return Boolean(
      parsed &&
      typeof parsed === "object" &&
      "version" in parsed &&
      (parsed as StoredEmbedding).version === EMBEDDING_VERSION &&
      parseStoredEmbedding(value),
    );
  } catch {
    return false;
  }
}
