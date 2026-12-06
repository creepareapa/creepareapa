export type ExceptionStatus = 'open' | 'resolved' | 'dismissed';

export interface ExceptionRow {
  id: number;
  code: string;
  subject: string;
  team?: string;
  severity: 'info' | 'warning' | 'error';
  detail: string;
  source: 'composer' | 'job';
  status: ExceptionStatus;
  firstSeen: string;
  lastSeen: string;
  assignedTo?: string;
  dismissedReason?: string;
  resolvedAt?: string;
}

export interface Found {
  code: string;
  subject: string;
  team?: string;
  severity: 'info' | 'warning' | 'error';
  detail: string;
  assignTo?: string;
}

export interface Plan {
  insert: Found[];
  /** Still true: refresh what we know about it (a dismissed one stays dismissed). */
  touch: { id: number; found: Found }[];
  /** Was resolved but the condition is back. */
  reopen: { id: number; found: Found }[];
  /** No longer true. */
  resolve: number[];
}

const key = (c: { code: string; subject: string }) => `${c.code}\u0000${c.subject}`;

/**
 * Compare what is true now with what is on file. `owns` says which existing rows this source is
 * responsible for closing: a row is only auto-resolved by the source that opened it, and only
 * for codes that source reports as a complete set.
 */
export function reconcile(
  existing: ExceptionRow[],
  found: Found[],
  owns: (row: ExceptionRow) => boolean,
): Plan {
  const rows = new Map(existing.map(r => [key(r), r]));
  const now = new Set(found.map(key));
  const plan: Plan = { insert: [], touch: [], reopen: [], resolve: [] };
  for (const f of found) {
    const row = rows.get(key(f));
    if (!row) plan.insert.push(f);
    else if (row.status === 'resolved') plan.reopen.push({ id: row.id, found: f });
    else plan.touch.push({ id: row.id, found: f });
  }
  for (const r of existing) {
    if (r.status !== 'resolved' && owns(r) && !now.has(key(r))) plan.resolve.push(r.id);
  }
  return plan;
}

/** Event-like findings (a manager changed, a leaver was cleaned up): raised once, closed by a person. */
export function raise(existing: ExceptionRow[], found: Found[]): Plan {
  const rows = new Map(existing.map(r => [key(r), r]));
  const plan: Plan = { insert: [], touch: [], reopen: [], resolve: [] };
  for (const f of found) {
    const row = rows.get(key(f));
    if (!row) plan.insert.push(f);
    else if (row.status === 'resolved') plan.reopen.push({ id: row.id, found: f });
  }
  return plan;
}
