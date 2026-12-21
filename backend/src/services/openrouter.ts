/**
 * OpenRouter chat integration (OpenAI-compatible Chat Completions).
 *
 * Uses only explicitly free models (ids ending in `:free`) so no credits are
 * required. The API key is supplied via the `OPENROUTER_API_KEY` environment
 * variable (Worker secret locally: `backend/.dev.vars`); it is never hardcoded
 * or logged here.
 *
 * Free-tier limits (per OpenRouter docs, accounts with <10 credits purchased):
 * 20 requests/minute and 50 requests/day across all `:free` models.
 */

export const OPENROUTER_DEFAULT_FREE_MODEL = "google/gemma-4-31b-it:free";
export const OPENROUTER_CHAT_COMPLETIONS_URL = "https://openrouter.ai/api/v1/chat/completions";

const DEFAULT_TIMEOUT_MS = 30_000;

export interface OpenRouterMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface OpenRouterChatOptions {
  messages: OpenRouterMessage[];
  system?: string;
  temperature?: number;
  max_tokens?: number;
  model?: string;
  timeoutMs?: number;
}

export interface OpenRouterChatResult {
  provider: "openrouter";
  model: string;
  response: string;
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | null;
}

export class OpenRouterError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "OpenRouterError";
    this.status = status;
    this.code = code;
  }
}

function isFreeModel(model: string): boolean {
  return model.endsWith(":free");
}

function extractContent(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const text = (part as { text?: unknown }).text;
          return typeof text === "string" ? text : "";
        }
        return "";
      })
      .join("");
  }
  return "";
}

/**
 * Send a chat request to OpenRouter using a free model.
 * Throws OpenRouterError with a sanitized message on failure (never includes the API key).
 */
export async function chatWithOpenRouter(
  apiKey: string,
  options: OpenRouterChatOptions,
): Promise<OpenRouterChatResult> {
  const model = (options.model?.trim() || OPENROUTER_DEFAULT_FREE_MODEL) as string;
  if (!isFreeModel(model)) {
    throw new OpenRouterError(
      "Only OpenRouter free models (ids ending in ':free') are permitted",
      400,
      "model_not_free",
    );
  }

  const messages: OpenRouterMessage[] = [];
  if (options.system) messages.push({ role: "system", content: options.system });
  messages.push(...options.messages);

  const timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let res: Response;
  try {
    res = await fetch(OPENROUTER_CHAT_COMPLETIONS_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "X-Title": "CryptoPulse",
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: options.temperature,
        max_tokens: options.max_tokens,
        stream: false,
      }),
      signal: controller.signal,
    });
  } catch (err) {
    const isAbort = err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
    throw new OpenRouterError(
      isAbort ? "OpenRouter request timed out" : "Failed to reach OpenRouter",
      isAbort ? 504 : 502,
      isAbort ? "timeout" : "network_error",
    );
  } finally {
    clearTimeout(timer);
  }

  const rawText = await res.text().catch(() => "");
  let payload: any = null;
  try {
    payload = rawText ? JSON.parse(rawText) : null;
  } catch {
    payload = null;
  }

  if (!res.ok) {
    const upstreamMessage =
      typeof payload?.error?.message === "string" ? payload.error.message.slice(0, 200) : null;
    const upstreamCode =
      typeof payload?.error?.code === "number" || typeof payload?.error?.code === "string"
        ? String(payload.error.code)
        : null;
    if (res.status === 429) {
      throw new OpenRouterError(
        upstreamMessage || "Free model rate limit exceeded (20/min, 50/day without purchased credits). Please retry later.",
        429,
        "rate_limit_exceeded",
      );
    }
    if (res.status === 401 || res.status === 403) {
      throw new OpenRouterError("OpenRouter authentication failed. Check OPENROUTER_API_KEY configuration.", 502, "upstream_auth_error");
    }
    if (res.status === 402) {
      throw new OpenRouterError(
        upstreamMessage || "OpenRouter credits required for this model; free models do not require credits.",
        402,
        "credits_required",
      );
    }
    throw new OpenRouterError(
      upstreamMessage || `OpenRouter request failed with status ${res.status}`,
      res.status >= 500 ? 502 : res.status,
      upstreamCode || "upstream_error",
    );
  }

  const choice = Array.isArray(payload?.choices) ? payload.choices[0] : undefined;
  const response = extractContent(choice?.message);
  if (!response) {
    throw new OpenRouterError("OpenRouter returned an empty response", 502, "empty_response");
  }

  const usageRaw = payload?.usage;
  const usage =
    usageRaw && typeof usageRaw === "object"
      ? {
          prompt_tokens: typeof usageRaw.prompt_tokens === "number" ? usageRaw.prompt_tokens : 0,
          completion_tokens: typeof usageRaw.completion_tokens === "number" ? usageRaw.completion_tokens : 0,
          total_tokens: typeof usageRaw.total_tokens === "number" ? usageRaw.total_tokens : 0,
        }
      : null;

  return {
    provider: "openrouter",
    model: typeof payload?.model === "string" && payload.model ? payload.model : model,
    response,
    usage,
  };
}
