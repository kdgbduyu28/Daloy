import { loadSimConfig, type SimConfig } from './sim/config.js';
import { loadTriageAi, type TriageAiConfig } from './triage/config.js';

export interface Config {
  port: number;
  databaseUrl: string;
  migrationDatabaseUrl: string;
  amqpUrl: string;
  amqpPrefix: string;
  sessionSecret: string;
  webOrigin: string;
  retryDelaysMs: number[];
  demoMode: boolean;
  /** Seals connector credentials at rest (SECRETS_KEY; demo fallback: derived from SESSION_SECRET). */
  secretsKey: string;
  /** Optional Slack incoming webhook for alerts. */
  slackWebhookUrl: string | null;
  commit: string;
  sim: SimConfig;
  publicApi: {
    /** Requests per API key per minute on /v1. */
    rateLimitPerMinute: number;
    /** Allow webhook URLs on private addresses and plain http (dev and tests only). */
    webhookAllowPrivate: boolean;
  };
  tracing: {
    /** TRACING_ENABLED, default false: send OpenTelemetry traces to OTEL_EXPORTER_OTLP_ENDPOINT. */
    enabled: boolean;
    /** TRACING_SAMPLE_RATIO, default 1: share of traces to keep. */
    sampleRatio: number;
  };
  /** TRIAGE_AI, default off: a model that may summarise failures for staff (docs/triage.md). */
  triageAi: TriageAiConfig | null;
}

type Env = Record<string, string | undefined>;

function required(env: Env, name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new Error(`${name} is required`);
  return v;
}

function parseDelays(raw: string): number[] {
  const parts = raw.split(',').map((s) => s.trim());
  const nums = parts.map(Number);
  if (parts.length === 0 || nums.some((n) => !Number.isInteger(n) || n <= 0)) {
    throw new Error(`RETRY_DELAYS_MS must be a comma-separated list of positive integers, got "${raw}"`);
  }
  return nums;
}

function positiveInt(raw: string, name: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer, got "${raw}"`);
  return n;
}

function ratio(raw: string, name: string): number {
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(n) || n < 0 || n > 1) throw new Error(`${name} must be a number between 0 and 1, got "${raw}"`);
  return n;
}

export function secretsKey(env: Env, sessionSecret: string): string {
  const k = env.SECRETS_KEY?.trim();
  if (k && k.length < 32) throw new Error('SECRETS_KEY must be at least 32 characters');
  return k || `derived:${sessionSecret}`;
}

export function loadConfig(env: Env): Config {
  const sessionSecret = required(env, 'SESSION_SECRET');
  if (sessionSecret.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters');

  const port = Number(env.PORT ?? 8030);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`PORT is invalid: "${env.PORT}"`);

  return {
    port,
    databaseUrl: required(env, 'DATABASE_URL'),
    migrationDatabaseUrl: required(env, 'MIGRATION_DATABASE_URL'),
    amqpUrl: required(env, 'AMQP_URL'),
    amqpPrefix: env.AMQP_PREFIX?.trim() || 'daloy',
    sessionSecret,
    webOrigin: env.WEB_ORIGIN?.trim() || 'http://localhost:5190',
    retryDelaysMs: parseDelays(env.RETRY_DELAYS_MS ?? '30000,120000,600000,3600000'),
    demoMode: env.DEMO_MODE === 'true',
    secretsKey: secretsKey(env, sessionSecret),
    slackWebhookUrl: env.SLACK_WEBHOOK_URL?.trim() || null,
    commit: env.COMMIT?.trim() || env.RENDER_GIT_COMMIT?.trim() || 'dev',
    sim: loadSimConfig(env),
    publicApi: {
      rateLimitPerMinute: positiveInt(env.PUBLIC_API_RATE_LIMIT ?? '120', 'PUBLIC_API_RATE_LIMIT'),
      webhookAllowPrivate: env.WEBHOOK_ALLOW_PRIVATE === 'true',
    },
    tracing: {
      enabled: env.TRACING_ENABLED === 'true',
      sampleRatio: ratio(env.TRACING_SAMPLE_RATIO ?? '1', 'TRACING_SAMPLE_RATIO'),
    },
    triageAi: loadTriageAi(env),
  };
}
