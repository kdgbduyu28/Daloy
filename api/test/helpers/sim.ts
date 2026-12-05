import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Kysely } from 'kysely';
import type { DB, SimSystem } from '../../src/db/schema.js';
import type { SimCustomer } from '../../src/sim/channels.js';

export async function simAccount(db: Kysely<DB>, system: SimSystem, tenant: string | null = null) {
  let q = db.selectFrom('sim.accounts').selectAll().where('system', '=', system);
  q = tenant ? q.where('tenant_slug', '=', tenant) : q.where('tenant_slug', 'is', null);
  return q.executeTakeFirstOrThrow();
}

export const webhooksFor = (db: Kysely<DB>, topic: string) =>
  db.selectFrom('sim.webhook_deliveries').selectAll().where('topic', '=', topic).orderBy('id').execute();

export interface Received {
  path: string;
  headers: IncomingMessage['headers'];
  body: string;
  at: number;
}

/** A local HTTP server recording what it receives. `handle` decides the response (default 200). */
export async function receiver(handle: (r: Received, res: ServerResponse) => void = (_r, res) => res.end('ok')) {
  const got: Received[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      const r = { path: req.url ?? '', headers: req.headers, body, at: Date.now() };
      got.push(r);
      handle(r, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    got,
    async close() {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

export const minutes = (m: number, from = Date.now()) => new Date(from + m * 60_000);

export const customer: SimCustomer = {
  name: 'Andrea Santos',
  phone: '+63 9170000000',
  email: 'andrea.santos@example.test',
  address: { line1: '12 Mabini St.', city: 'Quezon City', province: 'Metro Manila', postalCode: '1100', country: 'PH' },
};
