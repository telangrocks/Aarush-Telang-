import type { Context } from "hono";
import type { Env } from "../index";
import { chatWithKimiK3 } from "../services/kimi";
import {
  chatWithOpenRouter,
  OpenRouterError,
  OPENROUTER_DEFAULT_FREE_MODEL,
} from "../services/openrouter";
import { reserveChatRequest } from "../services/chatRateLimit";

/**
 * AI chat handler, registered on the JWT-protected `api` router
 * (see backend/src/index.ts), so unauthenticated requests are rejected
 * with HTTP 401 by the existing auth middleware before reaching this code.
 *
 * Every valid request reserves quota against the D1-backed chat rate
 * limits (per-user daily, global daily, global per-minute) before any
 * upstream provider call, so unauthenticated or abusive traffic can never
 * consume the shared OpenRouter free-tier quota.
 *
 * Provider selection is unchanged: OpenRouter free models when
 * OPENROUTER_API_KEY is configured, otherwise the legacy Workers AI
 * Kimi K3 fallback. OpenRouter errors never fall back to a paid model.
 */
export async function handleChat(c: Context<{ Bindings: Env }>): Promise<Response> {
  const payload = c.get("jwtPayload") as { sub?: string } | undefined;
  const userId = payload?.sub;
  if (!userId) {
    c.status(401);
    return c.json({ error: "Authentication required", code: "unauthorized" });
  }

  try {
    let body: any;
    try {
      body = await c.req.json<any>();
    } catch {
      c.status(400);
      return c.json({ error: "Invalid JSON body" });
    }

    const rawMessages = body?.messages;
    if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
      c.status(400);
      return c.json({ error: "'messages' must be a non-empty array" });
    }
    if (rawMessages.length > 50) {
      c.status(400);
      return c.json({ error: "'messages' must contain at most 50 items" });
    }
    const allowedRoles = new Set(["system", "user", "assistant"]);
    const messages: { role: "system" | "user" | "assistant"; content: string }[] = [];
    for (const m of rawMessages) {
      if (!m || typeof m !== "object" || !allowedRoles.has(m.role) || typeof m.content !== "string") {
        c.status(400);
        return c.json({ error: "Each message must have a valid 'role' and string 'content'" });
      }
      if (m.content.length > 8000) {
        c.status(400);
        return c.json({ error: "Message content exceeds 8000 characters" });
      }
      messages.push({ role: m.role, content: m.content });
    }

    const system =
      typeof body?.system === "string" && body.system.length <= 2000 ? body.system : undefined;
    const temperature =
      typeof body?.temperature === "number" && Number.isFinite(body.temperature)
        ? Math.min(2, Math.max(0, body.temperature))
        : 0.7;
    const maxTokensRaw = body?.max_tokens ?? body?.maxTokens;
    const max_tokens =
      typeof maxTokensRaw === "number" && Number.isFinite(maxTokensRaw)
        ? Math.min(2048, Math.max(1, Math.floor(maxTokensRaw)))
        : 1024;

    let reservation;
    try {
      reservation = await reserveChatRequest(c.env.DB, userId);
    } catch (err) {
      console.error(
        JSON.stringify({
          event: "chat_rate_limit_error",
          errorName: err instanceof Error ? err.name : "Error",
        }),
      );
      c.status(503);
      return c.json({
        error: "Chat is temporarily unavailable. Please retry later.",
        code: "chat_rate_limit_unavailable",
        provider: "openrouter",
      });
    }

    if (!reservation.allowed) {
      const message =
        reservation.scope === "user_day"
          ? "Daily chat limit reached for your account. Please try again tomorrow."
          : reservation.scope === "global_day"
            ? "Daily chat limit reached for the application. Please try again tomorrow."
            : "Too many chat requests right now. Please retry in a moment.";
      c.header("Retry-After", String(reservation.retryAfterSeconds));
      c.header("X-RateLimit-Limit", String(reservation.limit));
      c.header("X-RateLimit-Remaining", "0");
      c.header("X-RateLimit-Reset", String(Math.floor(reservation.resetAt / 1000)));
      c.status(429);
      return c.json({
        error: message,
        code: "chat_rate_limit_exceeded",
        scope: reservation.scope,
        limit: reservation.limit,
        remaining: 0,
        resetAt: new Date(reservation.resetAt).toISOString(),
        retryAfterSeconds: reservation.retryAfterSeconds,
        provider: "openrouter",
      });
    }

    c.header("X-RateLimit-Limit", String(reservation.user.limit));
    c.header("X-RateLimit-Remaining", String(reservation.user.remaining));
    c.header("X-RateLimit-Reset", String(Math.floor(reservation.user.resetAt / 1000)));
    c.header("X-Chat-Global-Day-Remaining", String(reservation.globalDay.remaining));
    c.header("X-Chat-Global-Minute-Remaining", String(reservation.globalMinute.remaining));

    const rateLimitInfo = {
      user: {
        limit: reservation.user.limit,
        remaining: reservation.user.remaining,
        resetAt: new Date(reservation.user.resetAt).toISOString(),
      },
      globalDay: {
        limit: reservation.globalDay.limit,
        remaining: reservation.globalDay.remaining,
        resetAt: new Date(reservation.globalDay.resetAt).toISOString(),
      },
      globalMinute: {
        limit: reservation.globalMinute.limit,
        remaining: reservation.globalMinute.remaining,
        resetAt: new Date(reservation.globalMinute.resetAt).toISOString(),
      },
    };

    const openRouterKey = c.env.OPENROUTER_API_KEY?.trim();
    if (openRouterKey) {
      const result = await chatWithOpenRouter(openRouterKey, {
        messages,
        system,
        temperature,
        max_tokens,
        model: c.env.OPENROUTER_MODEL,
      });
      return c.json({ ...result, rateLimit: rateLimitInfo });
    }

    if (!c.env.AI) {
      c.status(503);
      return c.json({
        error: "AI service unavailable: configure OPENROUTER_API_KEY or Workers AI binding",
      });
    }
    const result = await chatWithKimiK3(c.env.AI, { messages, system, temperature, max_tokens });
    return c.json({ provider: "workers-ai", ...result, rateLimit: rateLimitInfo });
  } catch (err: any) {
    if (err instanceof OpenRouterError) {
      console.error(
        JSON.stringify({
          event: "openrouter_chat_error",
          status: err.status,
          code: err.code,
          model: c.env.OPENROUTER_MODEL?.trim() || OPENROUTER_DEFAULT_FREE_MODEL,
        }),
      );
      c.status(err.status as any);
      return c.json({ error: err.message, code: err.code, provider: "openrouter" });
    }
    console.error(
      JSON.stringify({
        event: "chat_error",
        errorName: err instanceof Error ? err.name : "Error",
      }),
    );
    c.status(500);
    return c.json({ error: err?.message || String(err) });
  }
}
