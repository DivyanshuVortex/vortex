import { AutoModelForSequenceClassification, AutoTokenizer, env } from "@xenova/transformers";
import type { Chunk } from "../types";
import { ScoredChunk } from "../types";

// Configure transformers for server-side usage
env.allowLocalModels = true;
env.useBrowserCache = false;

/**
 * Cross-Encoder reranker that provides high-accuracy relevance scoring.
 *
 * Unlike bi-encoders (which embed query and document independently),
 * a cross-encoder processes the (query, document) pair together,
 * allowing deep token-level interaction for much more accurate scoring.
 *
 * Uses `Xenova/ms-marco-MiniLM-L-6-v2` — a compact (~22MB) cross-encoder
 * fine-tuned on MS MARCO passage ranking.
 */
export class CrossEncoderReranker {
  private static MODEL_NAME = "Xenova/ms-marco-MiniLM-L-6-v2";
  private models?: ReturnType<typeof CrossEncoderReranker.loadModels>;

  private static loadModels() {
    return Promise.all([
      AutoTokenizer.from_pretrained(CrossEncoderReranker.MODEL_NAME),
      AutoModelForSequenceClassification.from_pretrained(CrossEncoderReranker.MODEL_NAME, {
        quantized: true,
      }),
    ]);
  }

  /**
   * Reranks a list of chunks against a query using the cross-encoder model.
   *
   * Each chunk is scored as a (query, chunk.content) pair. Results are
   * sorted by descending relevance score.
   *
   * @param query - The user's search query
   * @param chunks - Array of chunks to rerank
   * @param topK - Number of top results to return after reranking
   * @returns Array of ScoredChunks sorted by cross-encoder relevance score
   */
  public async rerank(
    query: string,
    chunks: Chunk[],
    topK: number = 10
  ): Promise<ScoredChunk[]> {
    if (chunks.length === 0) return [];

    const [tokenizer, model] = await (this.models ??= CrossEncoderReranker.loadModels());
    const scored: ScoredChunk[] = [];

    const BATCH_SIZE = 8;
    for (let i = 0; i < chunks.length; i += BATCH_SIZE) {
      const batch = chunks.slice(i, i + BATCH_SIZE);
      const passages = batch.map(chunk => {
        const header = [chunk.file, chunk.symbolPath].filter(Boolean).join(" :: ");
        return this.truncateForModel(header ? `${header}\n${chunk.content}` : chunk.content);
      });
      const inputs = tokenizer(batch.map(() => query), {
        text_pair: passages,
        padding: true,
        truncation: true,
        max_length: 512,
      });
      const { logits } = await model(inputs);
      const rows = logits.tolist() as number[][];
      if (rows.length !== batch.length || rows.some(row => row.length !== 1 || !Number.isFinite(row[0]))) {
        throw new Error("The reranker returned invalid relevance logits.");
      }
      scored.push(...batch.map((chunk, j) => ({
        chunk,
        score: 1 / (1 + Math.exp(-rows[j]![0]!)),
        source: "reranker" as const,
      })));
    }

    scored.sort((a, b) => b.score - a.score);

    return scored.slice(0, topK);
  }

  /**
   * Truncates content to fit within the cross-encoder's token limit.
   * MiniLM models typically have a 512 token limit (~2000 chars).
   */
  private truncateForModel(content: string, maxChars: number = 1500): string {
    if (content.length <= maxChars) return content;

    const headChars = Math.floor(maxChars * 0.55);
    const tailChars = Math.floor(maxChars * 0.3);
    const middleChars = Math.max(0, maxChars - headChars - tailChars - 20);
    const middleStart = Math.max(headChars, Math.floor((content.length - middleChars) / 2));
    const middleEnd = middleStart + middleChars;

    return [
      content.slice(0, headChars),
      "\n... middle ...\n",
      content.slice(middleStart, middleEnd),
      "\n... tail ...\n",
      content.slice(-tailChars),
    ].join("");
  }
}
