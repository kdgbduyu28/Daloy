import { loadConfig } from '../../src/config.js';

const base = {
  DATABASE_URL: 'postgres://a',
  MIGRATION_DATABASE_URL: 'postgres://b',
  AMQP_URL: 'amqp://c',
  SESSION_SECRET: 'x'.repeat(32),
};

test('defaults', () => {
  const c = loadConfig(base);
  expect(c.port).toBe(8030);
  expect(c.retryDelaysMs).toEqual([30000, 120000, 600000, 3600000]);
  expect(c.amqpPrefix).toBe('daloy');
  expect(c.webOrigin).toBe('http://localhost:5190');
  expect(c.demoMode).toBe(false);
  expect(c.commit).toBe('dev');
});

test('short session secret fails with a clear message', () => {
  expect(() => loadConfig({ ...base, SESSION_SECRET: 'short' })).toThrow(
    'SESSION_SECRET must be at least 32 characters',
  );
});

test('missing DATABASE_URL names the variable', () => {
  const { DATABASE_URL: _omit, ...rest } = base;
  expect(() => loadConfig(rest)).toThrow('DATABASE_URL is required');
});

test('RETRY_DELAYS_MS must be positive integers', () => {
  expect(() => loadConfig({ ...base, RETRY_DELAYS_MS: '100,abc' })).toThrow('RETRY_DELAYS_MS');
});

test('DEMO_MODE=true turns demo mode on', () => {
  expect(loadConfig({ ...base, DEMO_MODE: 'true' }).demoMode).toBe(true);
});

test('tracing is off unless asked for, and its ratio is checked', () => {
  expect(loadConfig(base).tracing).toEqual({ enabled: false, sampleRatio: 1 });
  expect(loadConfig({ ...base, TRACING_ENABLED: 'true', TRACING_SAMPLE_RATIO: '0.1' }).tracing).toEqual({ enabled: true, sampleRatio: 0.1 });
  for (const bad of ['2', '-1', 'half', '']) expect(() => loadConfig({ ...base, TRACING_SAMPLE_RATIO: bad })).toThrow('TRACING_SAMPLE_RATIO');
});

test('failure triage uses no model unless asked for', () => {
  expect(loadConfig(base).triageAi).toBeNull();
  expect(() => loadConfig({ ...base, TRIAGE_AI: 'claude' })).toThrow('TRIAGE_AI_API_KEY is required');
});

test('commit falls back to the commit Render is deploying', () => {
  expect(loadConfig({ ...base, RENDER_GIT_COMMIT: 'abc123' }).commit).toBe('abc123');
  expect(loadConfig({ ...base, COMMIT: 'x', RENDER_GIT_COMMIT: 'abc123' }).commit).toBe('x');
});
