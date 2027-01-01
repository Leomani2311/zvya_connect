import Anthropic from "@anthropic-ai/sdk";
import type { AiProvider } from "@zyva/database";

/**
 * Calls to AI providers: Zyva's own (Anthropic, the platform's ANTHROPIC_API_KEY) and a business's
 * own key for Anthropic, OpenAI or Google. Keys are passed in per call and never logged. OpenAI and
 * Google are called over their public REST APIs; Anthropic through its SDK.
 */
export type AiChoice = { source: "PLATFORM" } | { source: "OWN"; provider: AiProvider; apiKey: string; model: string };
export type AiRequest = { system: string; prompt: string; maxTokens: number };
export type AiResult = { text: string; model: string };
export type AiErrorKind = "auth" | "rate" | "refused" | "unavailable" | "bad_model";
export class AiError extends Error {
  constructor(readonly kind: AiErrorKind, message: string) { super(message); }
}

/** Replaced in tests. */
export type AiClient = {
  listModels: (provider: AiProvider, apiKey: string) => Promise<string[]>;
  complete: (choice: AiChoice, req: AiRequest) => Promise<AiResult>;
};

export const PLATFORM_MODEL = "claude-opus-5-5";
const TIMEOUT_MS = 30_000;
/** Models that accept `output_config.effort` and server-side fallbacks; others get a plain request. */
const CURRENT_CLAUDE = /^claude-(fable-5|mythos-5|opus-5|sonnet-5-5)/;

async function anthropicComplete(client: Anthropic, model: string, req: AiRequest): Promise<AiResult> {
  try {
    const current = CURRENT_CLAUDE.test(model);
    const response = current
      ? await client.beta.messages.create({
        model, max_tokens: req.maxTokens, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
        output_config: { effort: "low" }, system: req.system, messages: [{ role: "user", content: req.prompt }],
      })
      : await client.messages.create({ model, max_tokens: req.maxTokens, system: req.system, messages: [{ role: "user", content: req.prompt }] });
    if (response.stop_reason === "refusal") throw new AiError("refused", "The AI declined this request");
    const text = response.content.flatMap((b) => b.type === "text" ? [b.text] : []).join("").trim();
    return { text, model: response.model };
  } catch (e) {
    if (e instanceof AiError) throw e;
    if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) throw new AiError("auth", "The Anthropic key was rejected");
    if (e instanceof Anthropic.NotFoundError) throw new AiError("bad_model", "Anthropic doesn't offer that model to this key");
    if (e instanceof Anthropic.RateLimitError) throw new AiError("rate", "Anthropic is rate-limiting this key");
    if (e instanceof Anthropic.APIError) throw new AiError("unavailable", `Anthropic answered ${e.status ?? "with a network error"}`);
    throw e;
  }
}

let platformClient: Anthropic | undefined;

/** Maps a provider's HTTP answer to an AiError. */
function httpError(provider: string, status: number): AiError {
  if (status === 401 || status === 403) return new AiError("auth", `The ${provider} key was rejected`);
  if (status === 404) return new AiError("bad_model", `${provider} doesn't offer that model to this key`);
  if (status === 429) return new AiError("rate", `${provider} is rate-limiting this key`);
  return new AiError("unavailable", `${provider} answered ${status}`);
}
async function getJson(provider: string, url: string, init: RequestInit): Promise<unknown> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(() => { throw new AiError("unavailable", `${provider} couldn't be reached`); });
  if (!res.ok) throw httpError(provider, res.status);
  return res.json().catch(() => { throw new AiError("unavailable", `${provider} sent an unreadable answer`); });
}

/** OpenAI model IDs that are not chat models, left out of the picker. */
const OPENAI_NOT_CHAT = /embedding|whisper|tts|dall-e|moderation|audio|realtime|transcribe|image|search|davinci|babbage|computer-use/i;

export const realAiClient: AiClient = {
  async listModels(provider, apiKey) {
    if (provider === "ANTHROPIC") {
      const client = new Anthropic({ apiKey, timeout: TIMEOUT_MS, maxRetries: 1 });
      try {
        const ids: string[] = [];
        for await (const m of client.models.list()) ids.push(m.id);
        return ids;
      } catch (e) {
        if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) throw new AiError("auth", "The Anthropic key was rejected");
        if (e instanceof Anthropic.RateLimitError) throw new AiError("rate", "Anthropic is rate-limiting this key");
        if (e instanceof Anthropic.APIError) throw new AiError("unavailable", `Anthropic answered ${e.status ?? "with a network error"}`);
        throw e;
      }
    }
    if (provider === "OPENAI") {
      const json = await getJson("OpenAI", "https://api.openai.com/v1/models", { headers: { authorization: `Bearer ${apiKey}` } }) as { data?: Array<{ id?: string }> };
      return (json.data ?? []).map((m) => m.id ?? "").filter((id) => id && !OPENAI_NOT_CHAT.test(id)).sort();
    }
    const json = await getJson("Google", "https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", { headers: { "x-goog-api-key": apiKey } }) as { models?: Array<{ name?: string; supportedGenerationMethods?: string[] }> };
    return (json.models ?? []).filter((m) => m.supportedGenerationMethods?.includes("generateContent")).map((m) => (m.name ?? "").replace(/^models\//, "")).filter(Boolean).sort();
  },

  async complete(choice, req) {
    if (choice.source === "PLATFORM") {
      if (!process.env.ANTHROPIC_API_KEY) throw new AiError("unavailable", "Zyva's AI isn't set up on this server");
      platformClient ??= new Anthropic({ timeout: TIMEOUT_MS });
      return anthropicComplete(platformClient, PLATFORM_MODEL, req);
    }
    if (choice.provider === "ANTHROPIC") return anthropicComplete(new Anthropic({ apiKey: choice.apiKey, timeout: TIMEOUT_MS, maxRetries: 1 }), choice.model, req);
    if (choice.provider === "OPENAI") {
      const json = await getJson("OpenAI", "https://api.openai.com/v1/chat/completions", {
        method: "POST", headers: { authorization: `Bearer ${choice.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ model: choice.model, messages: [{ role: "system", content: req.system }, { role: "user", content: req.prompt }] }),
      }) as { model?: string; choices?: Array<{ message?: { content?: string | null; refusal?: string | null } }> };
      const message = json.choices?.[0]?.message;
      if (message?.refusal) throw new AiError("refused", "The AI declined this request");
      return { text: (message?.content ?? "").trim(), model: json.model ?? choice.model };
    }
    const json = await getJson("Google", `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(choice.model)}:generateContent`, {
      method: "POST", headers: { "x-goog-api-key": choice.apiKey, "content-type": "application/json" },
      body: JSON.stringify({ systemInstruction: { parts: [{ text: req.system }] }, contents: [{ role: "user", parts: [{ text: req.prompt }] }], generationConfig: { maxOutputTokens: req.maxTokens } }),
    }) as { candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string }> } }>; promptFeedback?: { blockReason?: string } };
    const candidate = json.candidates?.[0];
    if (json.promptFeedback?.blockReason || candidate?.finishReason === "SAFETY") throw new AiError("refused", "The AI declined this request");
    return { text: (candidate?.content?.parts ?? []).map((p) => p.text ?? "").join("").trim(), model: choice.model };
  },
};
