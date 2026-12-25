import { readdirSync, readFileSync } from 'node:fs';
import type { Cause } from './causes.js';
import { isCause } from './causes.js';

export interface Runbook {
  /** "runbook:auth-expired": what an answer cites. */
  id: string;
  cause: Cause;
  title: string;
  body: string;
}

/** Inside api/, because Render deploys only that folder. */
const DIR = new URL('../../runbooks/', import.meta.url);

/** `# Title`, a blank line, then the text. The file is named after its cause. */
export function parseRunbook(file: string, text: string): Runbook {
  const name = file.replace(/\.md$/, '');
  const cause = name.replaceAll('-', '_');
  const m = /^# (.+)\n+([\s\S]+)$/.exec(text.replaceAll('\r\n', '\n'));
  if (!isCause(cause) || !m) throw new Error(`runbook ${file} needs a cause for its name and a "# Title" on its first line`);
  return { id: `runbook:${name}`, cause, title: m[1]!.trim(), body: m[2]!.trim() };
}

export const RUNBOOKS: Runbook[] = readdirSync(DIR)
  .filter((f) => f.endsWith('.md'))
  .sort()
  .map((f) => parseRunbook(f, readFileSync(new URL(f, DIR), 'utf8')));
