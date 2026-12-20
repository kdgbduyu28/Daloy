import type { Kysely } from 'kysely';
import { listConnections, markHealth, saveCursor, type Connection } from '../connections/store.js';
import * as palengke from '../connectors/palengke.js';
import * as shopify from '../connectors/shopify.js';
import type { DB } from '../db/schema.js';
import { withScope } from '../db/scope.js';
import type { TopologyNames } from '../messaging/topology.js';
import { savedRules } from './fields.js';
import { fromPalengke, fromShopifyGql } from './mapping.js';
import { receiveFromChannel } from './process.js';

export interface PollDeps {
  db: Kysely<DB>;
  names: TopologyNames;
  secretsKey: string;
}

const MAX_RANGE_S = 15 * 86_400 - 60;
/** Re-read a little of the last window, in case an update landed just as we polled. */
const OVERLAP_S = 60;

async function recordError(d: PollDeps, c: Connection, err: unknown) {
  await withScope(d.db, { kind: 'system' }, (tx) => markHealth(tx, c.id, (err as Error).message ?? String(err))).catch(() => undefined);
}

/** Palengke has no webhooks: list orders updated since the cursor and take them in. */
export async function pollPalengke(d: PollDeps, c: Connection, now = new Date()): Promise<number> {
  try {
    return await withScope(d.db, { kind: 'system' }, async (tx) => {
      const rules = savedRules('palengke', c.config);
      const to = Math.floor(now.getTime() / 1000);
      const since = typeof c.cursor.since === 'number' ? c.cursor.since : to - 86_400;
      const from = Math.max(since - OVERLAP_S, to - MAX_RANGE_S);
      const sns: string[] = [];
      let cursor = '';
      do {
        const page = await palengke.orderList(tx, d.secretsKey, c.id, from, to, cursor);
        sns.push(...page.order_list.map((o) => o.order_sn));
        cursor = page.more ? page.next_cursor : '';
      } while (cursor);
      let n = 0;
      for (let i = 0; i < sns.length; i += 50) {
        for (const o of await palengke.orderDetails(tx, d.secretsKey, c.id, sns.slice(i, i + 50))) {
          await receiveFromChannel(tx, d.names, c.tenantId!, fromPalengke(o, rules), o.order_status === 'CANCELLED');
          n++;
        }
      }
      await saveCursor(tx, c.id, { since: to });
      await markHealth(tx, c.id, null, now);
      return n;
    });
  } catch (err) {
    await recordError(d, c, err);
    throw err;
  }
}

/** Backup for missed Shopify webhooks (spec §6.3): intake dedupes, so overlap is safe. */
export async function pollShopify(d: PollDeps, c: Connection, now = new Date()): Promise<number> {
  try {
    return await withScope(d.db, { kind: 'system' }, async (tx) => {
      const rules = savedRules('shopify', c.config);
      const since = typeof c.cursor.updatedAtMin === 'string' ? c.cursor.updatedAtMin : new Date(now.getTime() - 86_400_000).toISOString();
      let after: string | null = null;
      let newest = since;
      let n = 0;
      do {
        const page = await shopify.ordersSince(c, new Date(Date.parse(since) - OVERLAP_S * 1000).toISOString(), after);
        for (const o of page.nodes) {
          await receiveFromChannel(tx, d.names, c.tenantId!, fromShopifyGql(o, rules), !!o.cancelledAt);
          if (o.updatedAt > newest) newest = o.updatedAt;
          n++;
        }
        after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
      } while (after);
      await saveCursor(tx, c.id, { updatedAtMin: newest });
      await markHealth(tx, c.id, null, now);
      return n;
    });
  } catch (err) {
    await recordError(d, c, err);
    throw err;
  }
}

export async function pollAll(d: PollDeps, onError: (what: string, err: unknown) => void = () => undefined) {
  const conns = await withScope(d.db, { kind: 'system' }, (tx) => listConnections(tx, d.secretsKey, ['palengke', 'shopify']));
  for (const c of conns) {
    try {
      if (c.system === 'palengke') await pollPalengke(d, c);
      else await pollShopify(d, c);
    } catch (err) {
      onError(`${c.name} poll`, err);
    }
  }
}
