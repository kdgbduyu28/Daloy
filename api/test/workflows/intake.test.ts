import type { Kysely } from 'kysely';
import type { DB } from '../../src/db/schema.js';
import { withScope } from '../../src/db/scope.js';
import { appDb, ownerDb, resetAndSeed, type SeedIds } from '../helpers/db.js';
import { canonical, intake } from '../helpers/flow.js';

let db: Kysely<DB>;
let owner: Kysely<DB>;
let ids: SeedIds;
beforeAll(() => {
  db = appDb();
  owner = ownerDb();
});
beforeEach(async () => {
  ids = await resetAndSeed(owner, db);
});
afterAll(async () => {
  await db.destroy();
  await owner.destroy();
});

test('the same channel order twice → one order, one run, one advance event', async () => {
  const o = canonical({ channelOrderId: '777' });
  const a = await intake(db, ids.tenants['kape-tayo'], o);
  const b = await intake(db, ids.tenants['kape-tayo'], o);
  expect(a.created).toBe(true);
  expect(b).toEqual({ orderId: a.orderId, runId: a.runId, created: false });
  const outbox = await withScope(db, { kind: 'system' }, (tx) => tx.selectFrom('outbox').select(['routing_key']).orderBy('id').execute());
  const t = ids.tenants['kape-tayo'];
  expect(outbox).toEqual([{ routing_key: `order.received.${t}` }, { routing_key: `workflow.advance.${t}` }]);
});

test('the same channel order id in two tenants is two orders', async () => {
  const o = canonical({ channelOrderId: '777' });
  const a = await intake(db, ids.tenants['kape-tayo'], o);
  const b = await intake(db, ids.tenants.lakad, o);
  expect(a.orderId).not.toBe(b.orderId);
});

test('a client sees only its own orders', async () => {
  await intake(db, ids.tenants['kape-tayo'], canonical());
  await intake(db, ids.tenants.lakad, canonical({ lines: [{ channelSku: 'LK-TOTE', qty: 1, unitPriceMinor: 59000 }] }));
  const seen = await withScope(db, { kind: 'client', userId: ids.users.kape, tenantId: ids.tenants['kape-tayo'] }, (tx) =>
    tx.selectFrom('orders').select('tenant_id').execute(),
  );
  expect(seen).toEqual([{ tenant_id: ids.tenants['kape-tayo'] }]);
  const runs = await withScope(db, { kind: 'client', userId: ids.users.kape, tenantId: ids.tenants['kape-tayo'] }, (tx) =>
    tx.selectFrom('workflow_runs').select('tenant_id').execute(),
  );
  expect(runs).toHaveLength(1);
});

test('a client cannot write orders', async () => {
  const scope = { kind: 'client' as const, userId: ids.users.kape, tenantId: ids.tenants['kape-tayo'] };
  await expect(withScope(db, scope, (tx) => tx.updateTable('orders').set({ status: 'cancelled' }).execute())).resolves.toBeDefined();
  const after = await withScope(db, { kind: 'system' }, (tx) => tx.selectFrom('orders').select('status').execute());
  expect(after.every((o) => o.status !== 'cancelled')).toBe(true);
});

test('an api order names warehouse SKUs: validate needs no mapping', async () => {
  const { pump } = await import('../helpers/flow.js');
  const { orderId } = await intake(db, ids.tenants['kape-tayo'], canonical({ channel: 'api', lines: [{ channelSku: 'KAPE-0001', qty: 1, unitPriceMinor: 45000 }] }));
  await withScope(db, { kind: 'system' }, (tx) => tx.deleteFrom('sku_mappings').where('tenant_id', '=', ids.tenants['kape-tayo']).execute());
  const cmds = await pump(db);
  expect(cmds.map((c: { type: string }) => c.type)).toContain('wms.submit');
  const run = await withScope(db, { kind: 'system' }, (tx) => tx.selectFrom('workflow_runs').select(['state', 'hold_reason']).where('subject_id', '=', orderId).executeTakeFirstOrThrow());
  expect(run.hold_reason).toBeNull();
});
