export interface SimConfig {
  /** SIM_ENABLED, default true: mount the simulators under /sim and run the simulator clock. */
  enabled: boolean;
  /** SIM_SPEED, default 1: multiplies how fast simulated partners progress. */
  speed: number;
  /** SIM_GENERATOR, default on: place demo orders while someone watches the dashboard. */
  generator: 'on' | 'off';
  /** DALOY_BASE_URL: where simulators send webhooks. */
  daloyBaseUrl: string;
  /** PUBLIC_BASE_URL: base of the /sim/* URLs Daloy calls. */
  publicBaseUrl: string;
}

type Env = Record<string, string | undefined>;

const trimSlash = (s: string) => s.replace(/\/+$/, '');

export function loadSimConfig(env: Env): SimConfig {
  const speed = Number(env.SIM_SPEED ?? 1);
  if (!Number.isFinite(speed) || speed <= 0 || speed > 1000) {
    throw new Error(`SIM_SPEED must be a number between 0 and 1000, got "${env.SIM_SPEED}"`);
  }
  const generator = env.SIM_GENERATOR?.trim() || 'on';
  if (generator !== 'on' && generator !== 'off') throw new Error(`SIM_GENERATOR must be on or off, got "${generator}"`);
  const port = env.PORT?.trim() || '8030';
  const local = `http://localhost:${port}`;
  return {
    enabled: (env.SIM_ENABLED?.trim() || 'true') !== 'false',
    speed,
    generator,
    daloyBaseUrl: trimSlash(env.DALOY_BASE_URL?.trim() || local),
    publicBaseUrl: trimSlash(env.PUBLIC_BASE_URL?.trim() || local),
  };
}
