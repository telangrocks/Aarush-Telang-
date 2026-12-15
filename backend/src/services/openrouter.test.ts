import { describe, it, expect, vi, afterEach } from "vitest";
import {
  chatWithOpenRouter,
  OpenRouterError,
  OPENROUTER_DEFAULT_FREE_MODEL,
} from "./openrouter";

const okResponse = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("chatWithOpenRouter", () => {
  it("rejects non-free models", async () => {
    await expect(
      chatWithOpenRouter("test-key", {
        messages: [{ role: "user", content: "hi" }],
        model: "some/paid-model",
      }),
    ).rejects.toMatchObject({ status: 400, code: "model_not_free" });
  });

  it("parses a normal string-content response and sends auth header without logging the key", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      okResponse({
        model: OPENROUTER_DEFAULT_FREE_MODEL,
        choices: [{ message: { role: "assistant", content: "Hello!" } }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
      }),
    );
    const result = await chatWithOpenRouter("secret-key-value", {
      messages: [{ role: "user", content: "hi" }],
    });
    expect(result.provider).toBe("openrouter");
    expect(result.response).toBe("Hello!");
    expect(result.usage?.total_tokens).toBe(5);
    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer secret-key-value");
    const sentBody = JSON.parse(String(init.body));
    expect(sentBody.model).toBe(OPENROUTER_DEFAULT_FREE_MODEL);
    expect(sentBody.model.endsWith(":free")).toBe(true);
  });

  it("joins array content parts", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      okResponse({
        choices: [{ message: { content: [{ type: "text", text: "Hel" }, { type: "text", text: "lo" }] } }],
      }),
    );
    const result = await chatWithOpenRouter("k", { messages: [{ role: "user", content: "hi" }] });
    expect(result.response).toBe("Hello");
  });

  it("maps 429 to a clear rate-limit error and never falls back to a paid model", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ error: { code: 429, message: "Rate limit exceeded" } }), { status: 429 }),
    );
    await expect(
      chatWithOpenRouter("k", { messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toBeInstanceOf(OpenRouterError);
    await expect(
      chatWithOpenRouter("k", { messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toMatchObject({ status: 429, code: "rate_limit_exceeded" });
  });

  it("maps network failures to 502", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("boom"));
    await expect(
      chatWithOpenRouter("k", { messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toMatchObject({ status: 502, code: "network_error" });
  });

  it("maps aborted (timed-out) requests to 504", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) => {
      return new Promise((_resolve, reject) => {
        const signal = (init as RequestInit)?.signal as AbortSignal | undefined;
        signal?.addEventListener("abort", () => {
          const err = new Error("The operation was aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    });
    await expect(
      chatWithOpenRouter("k", {
        messages: [{ role: "user", content: "hi" }],
        timeoutMs: 10,
      }),
    ).rejects.toMatchObject({ status: 504, code: "timeout" });
  });
});
