export interface TriageAiConfig {
  provider: 'openai' | 'claude';
  model: string;
  baseUrl: string;
  apiKey: string | null;
  /** US dollars per million tokens. */
  price: { input: number; output: number };
  timeoutMs: number;
  /** Over any 24 hours. */
  dailyUsd: number;
  dailyCalls: number;
}

type Env = Record<string, string | undefined>;

export const DEFAULT_CLAUDE_MODEL = 'claude-opus-5-6';
/** From platform.claude.com/docs/en/models, checked 2026-12-25. Another model needs its price set. */
const CLAUDE_PRICES: Record<string, { input: number; output: number }> = {
  'claude-opus-5-6': { input: 4, output: 20 },
  'claude-sonnet-5-6': { input: 2, output: 10 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5 },
};

function amount(env: Env, name: string, fallback: number | null, min = 0): number {
  const raw = env[name]?.trim();
  if (!raw) {
    if (fallback === null) throw new Error(`${name} is required for this TRIAGE_AI_MODEL, or the spend cap could not be kept`);
    return fallback;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min) throw new Error(`${name} must be a number of at least ${min}, got "${raw}"`);
  return n;
}

/** https, or plain http to this machine (Ollama and the like). */
function endpoint(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('TRIAGE_AI_BASE_URL is not a URL');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) throw new Error('TRIAGE_AI_BASE_URL must use https, except on localhost');
  return raw.replace(/\/+$/, '');
}

/** Null unless TRIAGE_AI asks for one: triage then uses the rules alone and nothing leaves Daloy. */
export function loadTriageAi(env: Env): TriageAiConfig | null {
  const provider = env.TRIAGE_AI?.trim() || 'off';
  if (provider === 'off') return null;
  if (provider !== 'openai' && provider !== 'claude') throw new Error(`TRIAGE_AI must be off, openai or claude, got "${provider}"`);

  const apiKey = env.TRIAGE_AI_API_KEY?.trim() || null;
  const limits = {
    timeoutMs: amount(env, 'TRIAGE_AI_TIMEOUT_MS', 30_000, 1000),
    dailyUsd: amount(env, 'TRIAGE_AI_DAILY_USD', 0.5),
    dailyCalls: amount(env, 'TRIAGE_AI_DAILY_CALLS', 50),
  };
  const price = (known: { input: number; output: number } | undefined) => ({
    input: amount(env, 'TRIAGE_AI_INPUT_USD_PER_MTOK', known?.input ?? null),
    output: amount(env, 'TRIAGE_AI_OUTPUT_USD_PER_MTOK', known?.output ?? null),
  });
  const model = env.TRIAGE_AI_MODEL?.trim();

  if (provider === 'claude') {
    if (!apiKey) throw new Error('TRIAGE_AI_API_KEY is required when TRIAGE_AI=claude');
    const m = model || DEFAULT_CLAUDE_MODEL;
    return { provider, model: m, baseUrl: 'https://api.anthropic.com', apiKey, price: price(CLAUDE_PRICES[m]), ...limits };
  }
  if (!model) throw new Error('TRIAGE_AI_MODEL is required when TRIAGE_AI=openai');
  const baseUrl = endpoint(env.TRIAGE_AI_BASE_URL?.trim() || 'http://localhost:11434/v1');
  // A model on this machine is free. Anywhere else the price must be stated, even if it is 0.
  const local = baseUrl.startsWith('http:');
  return { provider, model, baseUrl, apiKey, price: price(local ? { input: 0, output: 0 } : undefined), ...limits };
}
