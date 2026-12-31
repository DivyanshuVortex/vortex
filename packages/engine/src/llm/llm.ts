import { GoogleGenAI } from "@google/genai";
import { Groq } from "groq-sdk";
import OpenAI from "openai";
import { setTimeout as delay } from "node:timers/promises";
import { abortable } from "../abortable";
import { LLMCacheManager } from "./cache";
import { recordLLMCall, recordLLMCacheHit } from "./llm-usage";
import { isManualLLMMode, runManualLLMRelay } from "./manual-relay";

export interface GenerateOptions {
  retries?: number;
  rootDir?: string;
  signal?: AbortSignal;
  /** Label for log messages (e.g., agent name) */
  label?: string;
  /** Optional system instructions sent natively when supported by the provider */
  systemPrompt?: string;
  cache?: {
    enabled: boolean;
    commitHash?: string;
    retrievalContextHash?: string;
  };
}

export const DEFAULT_MODEL_PRIORITY = [
  // Gemini
  "gemini-2.5-flash",
  "gemini-3.1-flash-lite",
  "gemini-2.5-flash-lite",

  // Groq
  "llama-3.3-70b-versatile",
  "llama-3.1-8b-instant",
  "allam-2-7b",

  // OpenRouter
  "nvidia/nemotron-3-ultra-550b-a55b:free",
  "nex-agi/nex-n2-pro:free",
  "openrouter/owl-alpha",
  "nvidia/nemotron-3-super-120b-a12b:free",
  "openai/gpt-oss-20b:free",
  "openai/gpt-oss-120b:free",
  "openai/gpt-oss-120b",
  "qwen/qwen3.6-27b",
  "qwen/qwen3-32b",
];

const REQUEST_TIMEOUT_MS = 120_000;
const openRouterClients = new Map<string, OpenAI>();
const groqClients = new Map<string, Groq>();

const getApiKeys = (prefix: string): string[] => {
  const keys: string[] = [];
  if (process.env[prefix]) {
    keys.push(...process.env[prefix]!.split(",").map((k) => k.trim()).filter(Boolean));
  }
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith(`${prefix}_`) && typeof value === "string" && value) {
      keys.push(...value.split(",").map((k) => k.trim()).filter(Boolean));
    }
  }
  return [...new Set(keys)];
};

export function hasAnyLLMApiKey(explicitGeminiKey?: string): boolean {
  if (isManualLLMMode()) {
    return true;
  }
  if (explicitGeminiKey || getApiKeys("GEMINI_API_KEY").length > 0) {
    return true;
  }
  return getApiKeys("GROQ_API_KEY").length > 0 || getApiKeys("OPENROUTER_API_KEY").length > 0;
}

export function createGeminiClient(apiKey?: string): GoogleGenAI | null {
  if (isManualLLMMode()) {
    return null;
  }
  const key = apiKey || getApiKeys("GEMINI_API_KEY")[0];
  if (!key) {
    if (!hasAnyLLMApiKey(apiKey)) {
      throw new Error("No LLM API key is set. Set GEMINI_API_KEY, GROQ_API_KEY, or OPENROUTER_API_KEY.");
    }
    return null;
  }
  return new GoogleGenAI({ apiKey: key });
}

function getOpenRouterClient(apiKey: string): OpenAI {
  let client = openRouterClients.get(apiKey);
  if (!client) {
    client = new OpenAI({ baseURL: "https://openrouter.ai/api/v1", apiKey });
    openRouterClients.set(apiKey, client);
  }
  return client;
}

function getGroqClient(apiKey: string): Groq {
  let client = groqClients.get(apiKey);
  if (!client) {
    client = new Groq({ apiKey });
    groqClients.set(apiKey, client);
  }
  return client;
}

/**
 * Shared API call utility with exponential backoff retry and dynamic model fallbacks.
 *
 * This is the single source of truth for LLM API interactions across Vortex.
 * Used by both IntelligenceAgent (direct prompting) and BaseAgent (agent pipeline).
 *
 * Features:
 * - 120s timeout per request with AbortController cancellation
 * - Exponential backoff on 503/429 (overloaded/rate-limited)
 * - Iterates through a configurable priority list of models
 */
export async function generateWithRetry(
  client: GoogleGenAI | null,
  prompt: string,
  options?: GenerateOptions
): Promise<string> {
  const signal = options?.signal;
  const root = options?.rootDir ?? process.cwd();
  signal?.throwIfAborted();
  const maxRetriesPerModel = options?.retries ?? 3;
  const label = options?.label ?? "API";
  const useCache = options?.cache?.enabled && process.env.VORTEX_DISABLE_CACHE !== "true";

  const manualMode = isManualLLMMode();
  const priorityString = process.env.VORTEX_MODEL_PRIORITY;
  const models = manualMode
    ? ["manual"]
    : priorityString
      ? priorityString.split(",").map((s) => s.trim()).filter(Boolean)
      : [...DEFAULT_MODEL_PRIORITY];

  const workingModel = manualMode ? null : await LLMCacheManager.getWorkingModel(root);
  if (workingModel && models.includes(workingModel)) {
    models.splice(models.indexOf(workingModel), 1);
    models.unshift(workingModel);
  }

  let lastError: any;

  for (const model of models) {
    signal?.throwIfAborted();
    const isManual = model === "manual";
    const isGemini = !isManual && model.toLowerCase().startsWith("gemini");
    const isOpenRouter = !isManual && model.includes("/");
    const provider = isManual ? "manual" : isGemini ? "gemini" : isOpenRouter ? "openrouter" : "groq";

    const geminiKeys = isGemini ? getApiKeys("GEMINI_API_KEY") : [];
    if (isGemini && !client && geminiKeys.length === 0) {
      continue;
    }

    let cacheInfo: ReturnType<typeof LLMCacheManager.generateCacheKey> | null = null;
    if (useCache && !isManual) {
      cacheInfo = LLMCacheManager.generateCacheKey({
        provider,
        model,
        systemPrompt: options?.systemPrompt,
        userPrompt: prompt,
        commitHash: options?.cache?.commitHash,
        retrievalContextHash: options?.cache?.retrievalContextHash,
      });
      const cachedResponse = await abortable(signal, () => LLMCacheManager.getCache(cacheInfo!.key, root));
      if (cachedResponse) {
        recordLLMCacheHit();
        return cachedResponse;
      }
    }

    let modelSuccess = false;
    let responseText = "";
    let inputTokens = 0;
    let outputTokens = 0;

    for (let i = 0; i < maxRetriesPerModel; i++) {
      signal?.throwIfAborted();
      const controller = new AbortController();
      const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      const timeoutId = setTimeout(() => controller.abort(new Error("API Request Timeout")), REQUEST_TIMEOUT_MS);

      try {
        const systemPrompt = options?.systemPrompt?.trim();
        const chatMessages = [
          ...(systemPrompt ? [{ role: "system" as const, content: systemPrompt }] : []),
          { role: "user" as const, content: prompt },
        ];

        if (isManual) {
          responseText = await runManualLLMRelay({ label, systemPrompt, prompt }, requestSignal);
        } else if (isGemini) {
          const keyToUse = geminiKeys.length > 0 ? geminiKeys[i % geminiKeys.length] : undefined;
          const currentClient = (i > 0 && keyToUse) || !client ? new GoogleGenAI({ apiKey: keyToUse }) : client;

          const response: any = await abortable(requestSignal, () =>
            currentClient.models.generateContent({
              model,
              contents: prompt,
              config: {
                abortSignal: requestSignal,
                ...(systemPrompt ? { systemInstruction: systemPrompt } : {}),
              },
            })
          );
          responseText = response.text || "";
          inputTokens = response.usageMetadata?.promptTokenCount ?? 0;
          outputTokens = response.usageMetadata?.candidatesTokenCount ?? 0;
        } else if (isOpenRouter) {
          const openRouterKeys = getApiKeys("OPENROUTER_API_KEY");
          const keyToUse = openRouterKeys.length > 0 ? openRouterKeys[i % openRouterKeys.length] : process.env.OPENROUTER_API_KEY;

          if (!keyToUse) {
            throw new Error(`OPENROUTER_API_KEY not set for model ${model}`);
          }
          const openRouterClient = getOpenRouterClient(keyToUse);
          const response: any = await abortable(requestSignal, () =>
            openRouterClient.chat.completions.create(
              {
                model,
                max_tokens: 4096,
                messages: chatMessages,
              },
              { signal: requestSignal }
            )
          );
          responseText = response.choices[0]?.message?.content || "";
          inputTokens = response.usage?.prompt_tokens ?? 0;
          outputTokens = response.usage?.completion_tokens ?? 0;
        } else {
          const groqKeys = getApiKeys("GROQ_API_KEY");
          const keyToUse = groqKeys.length > 0 ? groqKeys[i % groqKeys.length] : process.env.GROQ_API_KEY;

          if (!keyToUse) {
            throw new Error(`GROQ_API_KEY not set for model ${model}`);
          }
          const groqClient = getGroqClient(keyToUse);
          const response: any = await abortable(requestSignal, () =>
            groqClient.chat.completions.create(
              {
                model,
                max_tokens: 6000,
                messages: chatMessages,
              },
              { signal: requestSignal }
            )
          );
          responseText = response.choices[0]?.message?.content || "";
          inputTokens = response.usage?.prompt_tokens ?? 0;
          outputTokens = response.usage?.completion_tokens ?? 0;
        }

        if (!responseText.trim()) {
          throw new Error(`Model ${model} returned an empty string. Context filter or failure suspected.`);
        }

        modelSuccess = true;
        break;
      } catch (err: any) {
        signal?.throwIfAborted();
        lastError = err;
        if (err?.status === 503 || err?.status === 429) {
          if (i + 1 === maxRetriesPerModel) break;
          const backoffMs = Math.pow(2, i) * 2000;
          if (process.env.DEBUG) console.warn(`\n[${label}] API Busy (${model}). Retrying in ${backoffMs / 1000}s...`);
          await delay(backoffMs, undefined, { signal }).catch(error => {
            signal?.throwIfAborted();
            throw error;
          });
        } else {
          if (process.env.DEBUG) console.warn(`\n[${label}] Model ${model} failed/unavailable. Shifting to next...`);
          break;
        }
      } finally {
        clearTimeout(timeoutId);
      }
    }

    signal?.throwIfAborted();
    if (modelSuccess) {
      recordLLMCall(inputTokens, outputTokens);
      await LLMCacheManager.setWorkingModel(model, root);
      if (useCache && cacheInfo) {
        const { key, promptHash, contextHash } = cacheInfo;
        await abortable(signal, () => LLMCacheManager.setCache({
          key,
          model,
          response: responseText,
          promptHash,
          contextHash,
          commitHash: options?.cache?.commitHash,
        }, root));
      }
      signal?.throwIfAborted();
      return responseText;
    }

    if (!modelSuccess && lastError?.status && (lastError.status === 503 || lastError.status === 429)) {
      if (process.env.DEBUG) console.warn(`\n[${label}] Exhausted retries for ${model}. Shifting to next...`);
    }
  }

  throw new Error(
    `[${label}] All models in the priority list failed. Please check your API keys or rate limits.`
  );
}
