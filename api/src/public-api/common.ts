import type { FastifyRequest } from 'fastify';

declare module 'fastify' {
  interface FastifyRequest {
    apiKey: { id: string; tenantId: string } | null;
  }
}

/** An error a /v1 route answers with: `{ error: code, message }` and the status. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export const SECURITY = [{ apiKey: [] }];

/** For handlers inside the /v1 plugin: the auth hook has always set these. */
export function apiCaller(req: FastifyRequest): { keyId: string; tenantId: string; scope: { kind: 'apikey'; keyId: string; tenantId: string } } {
  if (!req.apiKey) throw new Error('route is outside the /v1 plugin');
  const { id, tenantId } = req.apiKey;
  return { keyId: id, tenantId, scope: { kind: 'apikey', keyId: id, tenantId } };
}

