// Opaque keyset cursors: base64url of "<timestamp text>|<uuid>".
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PG_TS = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d{1,6})?([+-]\d{2}(:?\d{2})?|Z)$/;

export function encodeCursor(c: { at: string; id: string | number }): string {
  return Buffer.from(`${c.at}|${c.id}`, 'utf8').toString('base64url');
}

/** The cursor's position, or null when it is not one this API made. */
export function decodeCursor(raw: string, idKind: 'uuid' | 'int' = 'uuid'): { at: string; id: string } | null {
  let text: string;
  try {
    text = Buffer.from(raw, 'base64url').toString('utf8');
  } catch {
    return null;
  }
  const [at, id, ...rest] = text.split('|');
  if (rest.length || !at || !id || !PG_TS.test(at)) return null;
  if (idKind === 'uuid' ? !UUID.test(id) : !/^\d{1,18}$/.test(id)) return null;
  return { at, id };
}
