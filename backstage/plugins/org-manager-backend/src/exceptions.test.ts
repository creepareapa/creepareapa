import { ExceptionRow, Found, raise, reconcile } from './exceptions';

let n = 0;
const row = (code: string, subject: string, extra: Partial<ExceptionRow> = {}): ExceptionRow => ({
  id: ++n, code, subject, severity: 'warning', detail: 'd', source: 'job', status: 'open',
  firstSeen: '2026-01-01T00:00:00Z', lastSeen: '2026-01-01T00:00:00Z', ...extra,
});
const f = (code: string, subject: string): Found => ({ code, subject, severity: 'warning', detail: 'now' });
const ownsAll = () => true;

describe('reconcile', () => {
  it('inserts new findings, refreshes known ones and resolves the ones that cleared', () => {
    const a = row('x', 'a'); const b = row('x', 'b');
    const p = reconcile([a, b], [f('x', 'a'), f('x', 'c')], ownsAll);
    expect(p.insert.map(i => i.subject)).toEqual(['c']);
    expect(p.touch.map(t => t.id)).toEqual([a.id]);
    expect(p.resolve).toEqual([b.id]);
  });

  it('leaves a dismissed finding dismissed while the condition lasts, and resolves it when it clears', () => {
    const d = row('x', 'a', { status: 'dismissed', dismissedReason: 'known' });
    expect(reconcile([d], [f('x', 'a')], ownsAll)).toMatchObject({ touch: [{ id: d.id }], resolve: [] });
    expect(reconcile([d], [], ownsAll).resolve).toEqual([d.id]);
  });

  it('reopens a resolved finding when the condition returns', () => {
    const r = row('x', 'a', { status: 'resolved' });
    expect(reconcile([r], [f('x', 'a')], ownsAll).reopen.map(x => x.id)).toEqual([r.id]);
  });

  it('only closes rows its own source owns', () => {
    const mine = row('x', 'a', { source: 'job' }); const theirs = row('y', 'a', { source: 'composer' });
    const p = reconcile([mine, theirs], [], r => r.source === 'job');
    expect(p.resolve).toEqual([mine.id]);
  });
});

describe('raise', () => {
  it('raises an event once and never auto-resolves it', () => {
    const open = row('manager-changed', 'u');
    expect(raise([open], [f('manager-changed', 'u')])).toEqual({ insert: [], touch: [], reopen: [], resolve: [] });
    expect(raise([], [f('manager-changed', 'u')]).insert).toHaveLength(1);
    const done = row('manager-changed', 'u', { status: 'resolved' });
    expect(raise([done], [f('manager-changed', 'u')]).reopen).toHaveLength(1);
  });
});

describe('one row per (code, subject)', () => {
  it('collapses a person tripping the same rule in several teams instead of inserting twice', () => {
    const p = reconcile([], [f('leaver-membership', 'u'), f('leaver-membership', 'u'), f('leaver-membership', 'u')], ownsAll);
    expect(p.insert).toHaveLength(1);
    expect(p.insert[0].detail).toBe('now (+2 more)');
    expect(raise([], [f('x', 'u'), f('x', 'u')]).insert).toHaveLength(1);
  });
});
