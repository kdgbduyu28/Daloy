import type { TriageAiConfig } from './config.js';
import { ModelError, type ModelReply, type TriageModel } from './model.js';

/** Thinking counts towards this limit, so it is well above the few hundred tokens of an answer. */
const MAX_OUTPUT_TOKENS = 4000;

async function postJson(fetchImpl: typeof fetch, url: string, headers: Record<string, string>, body: object, signal: AbortSignal): Promise<Record<string, unknown>> {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal,
    // The key goes to the configured server only.
    redirect: 'error',
  });
  // The body is not repeated: an error could quote the request.
  if (!res.ok) throw new ModelError(`HTTP ${res.status}`, false);
  const json: unknown = await res.json().catch(() => null);
  if (typeof json !== 'object' || json === null) throw new ModelError('the answer was not JSON', true);
  return json as Record<string, unknown>;
}

const count = (n: unknown) => (typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : null);

/** POST /chat/completions, as served by Ollama, llama.cpp, LM Studio, vLLM and several free tiers. */
export function openAiCompatible(c: TriageAiConfig, fetchImpl: typeof fetch = fetch): TriageModel {
  return {
    provider: c.provider,
    model: c.model,
    price: c.price,
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    async ask(p, signal): Promise<ModelReply> {
      const r = (await postJson(
        fetchImpl,
        `${c.baseUrl}/chat/completions`,
        c.apiKey ? { authorization: `Bearer ${c.apiKey}` } : {},
        {
          model: c.model,
          max_tokens: MAX_OUTPUT_TOKENS,
          stream: false,
          messages: [
            { role: 'system', content: p.system },
            { role: 'user', content: p.user },
          ],
          // The widest-supported form. The prompt states the schema, and the answer is checked against it anyway.
          response_format: { type: 'json_object' },
        },
        signal,
      )) as { choices?: { finish_reason?: string; message?: { content?: unknown } }[]; usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } };
      const choice = r.choices?.[0];
      const text = choice?.message?.content;
      if (choice?.finish_reason !== 'stop' || typeof text !== 'string') throw new ModelError('the answer was cut short', true);
      return { text, inputTokens: count(r.usage?.prompt_tokens), outputTokens: count(r.usage?.completion_tokens) };
    },
  };
}

/**
 * Claude's Messages API with structured outputs
 * (platform.claude.com/docs/en/build-with-claude/structured-outputs). One plain request, so it uses
 * fetch like Daloy's other partners rather than adding the SDK.
 */
export function claude(c: TriageAiConfig, fetchImpl: typeof fetch = fetch): TriageModel {
  return {
    provider: c.provider,
    model: c.model,
    price: c.price,
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    async ask(p, signal): Promise<ModelReply> {
      const r = (await postJson(
        fetchImpl,
        `${c.baseUrl}/v1/messages`,
        { 'x-api-key': c.apiKey ?? '', 'anthropic-version': '2026-10-21' },
        {
          model: c.model,
          max_tokens: MAX_OUTPUT_TOKENS,
          system: p.system,
          messages: [{ role: 'user', content: p.user }],
          output_config: { effort: 'low', format: { type: 'json_schema', schema: p.schema } },
        },
        signal,
      )) as { stop_reason?: string; content?: { type: string; text?: string }[]; usage?: { input_tokens?: unknown; output_tokens?: unknown } };
      // A refusal, the token limit or a schema failure also answers 200; only end_turn is whole.
      const text = r.content?.findLast((b) => b.type === 'text')?.text;
      if (r.stop_reason !== 'end_turn' || typeof text !== 'string') throw new ModelError(`stopped early (${String(r.stop_reason).slice(0, 40)})`, true);
      return { text, inputTokens: count(r.usage?.input_tokens), outputTokens: count(r.usage?.output_tokens) };
    },
  };
}

export const triageModel = (c: TriageAiConfig | null): TriageModel | null => c && (c.provider === 'claude' ? claude(c) : openAiCompatible(c));
