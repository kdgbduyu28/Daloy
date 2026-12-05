import { Kysely, PostgresDialect, type Transaction } from 'kysely';
import pg from 'pg';
import type { DB } from './schema.js';

// bigint identity columns (ids, counts) fit in a JS number for this app's lifetime.
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number(v));

export type Tx = Transaction<DB>;

export function createDb(url: string, max = 10): Kysely<DB> {
  return new Kysely<DB>({
    // A bounded wait for a free connection: a stuck pool fails requests (and retries messages)
    // instead of hanging them forever.
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max, connectionTimeoutMillis: 15_000 }) }),
  });
}
