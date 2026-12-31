import { z } from "zod";
import { generateWithRetry, GenerateOptions } from "./llm";
import { GoogleGenAI } from "@google/genai";

export function extractJsonFromResponse(responseText: string): string {
  const trimmed = responseText.trim();
  try {
    JSON.parse(trimmed);
    return trimmed;
  } catch {
    // Continue to fenced block or balanced JSON extraction
  }

  const fenceRegex = /```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/g;
  let fenceMatch: RegExpExecArray | null;
  while ((fenceMatch = fenceRegex.exec(trimmed)) !== null) {
    const candidate = fenceMatch[1]?.trim();
    if (!candidate) continue;
    try {
      JSON.parse(candidate);
      return candidate;
    } catch {
      // Try next fenced block
    }
  }

  const firstObj = trimmed.indexOf("{");
  const firstArr = trimmed.indexOf("[");
  let start = -1;
  if (firstObj !== -1 && firstArr !== -1) {
    start = Math.min(firstObj, firstArr);
  } else {
    start = Math.max(firstObj, firstArr);
  }

  if (start === -1) {
    return trimmed;
  }

  const openChar = trimmed[start];
  const closeChar = openChar === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inString) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;

    if (ch === openChar) {
      depth++;
    } else if (ch === closeChar) {
      depth--;
      if (depth === 0) {
        return trimmed.slice(start, i + 1);
      }
    }
  }

  return trimmed;
}

export async function generateStructured<T>(
  client: GoogleGenAI | null,
  prompt: string,
  schema: z.ZodType<T>,
  options?: GenerateOptions & { maxValidationRetries?: number }
): Promise<T> {
  const maxRetries = options?.maxValidationRetries ?? 3;
  let currentPrompt = prompt;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const attemptOptions: GenerateOptions | undefined =
      attempt === 1
        ? options
        : {
            ...options,
            cache: {
              ...options?.cache,
              enabled: false,
            },
          };

    const responseText = await generateWithRetry(client, currentPrompt, attemptOptions);

    try {
      const cleanText = extractJsonFromResponse(responseText);
      const parsedJson = JSON.parse(cleanText);
      const result = schema.safeParse(parsedJson);

      if (result.success) {
        return result.data;
      }

      const errorMsg = result.error.issues.map((e) => `${e.path.join(".")}: ${e.message}`).join("\n");
      if (process.env.DEBUG) {
        console.warn(`[Structured LLM] Validation failed (Attempt ${attempt}/${maxRetries}):\n${errorMsg}`);
      }

      if (attempt === maxRetries) {
        throw new Error(`Failed to generate valid structured output after ${maxRetries} attempts. Last error: ${errorMsg}`);
      }

      currentPrompt += `\n\nYour previous JSON response was invalid. Please fix the following errors and try again:\n${errorMsg}\nMake sure to output ONLY valid JSON matching the exact schema requested.`;
    } catch (e: any) {
      if (process.env.DEBUG) {
        console.warn(`[Structured LLM] JSON Parsing failed (Attempt ${attempt}/${maxRetries}):\n${e.message}`);
      }

      if (attempt === maxRetries) {
        throw new Error(`Failed to parse JSON after ${maxRetries} attempts. Last response: ${responseText.slice(0, 200)}...`);
      }

      currentPrompt += `\n\nYour previous response was not valid JSON. Error: ${e.message}\nPlease output ONLY valid JSON.`;
    }
  }

  throw new Error("Unreachable");
}
