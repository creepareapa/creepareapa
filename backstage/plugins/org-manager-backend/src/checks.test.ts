import { Snapshot, runChecks } from './checks';
import { Membership, OrgGroup, UserFacts } from './types';

const u = (name: string, extra: Partial<UserFacts> = {}): UserFacts => ({
  name, displayName: name.toUpperCase(), enabled: true, ...extra,
});
let id = 0;
const m = (user: string, team: string, extra: Partial<Membership> = {}): Membership => ({
  id: ++id, user, team, role: 'member', allocation: 100, primary: true, status: 'active', ...extra,
});
const groups: OrgGroup[] = [
  { name: 'acme', type: 'organization' },
  { name: 'ta', type: 'team', parent: 'acme' },
  { name: 'tb', type: 'team', parent: 'acme' },
  { name: 'old', type: 'team', parent: 'acme', archived: true },
  { name: 'swe', type: 'profession', parent: 'acme', displayName: 'Software Engineer' },
  { name: 'devops', type: 'profession', parent: 'acme', displayName: 'DevOps' },
];
const base = (over: Partial<Parameters<typeof runChecks>[0]> = {}) =>
  runChecks({ users: [], groups, memberships: [], snapshots: new Map(), owned: [], ...over });

describe('runChecks', () => {
  it('finds leavers still holding live memberships, but not ended ones', () => {
    const r = base({
      users: [u('gone', { enabled: false }), u('gone2', { enabled: false }), u('here')],
      memberships: [m('gone', 'ta'), m('gone', 'swe', { primary: false }), m('gone2', 'ta', { endDate: '2000-01-01T00:00:00Z' }), m('here', 'ta')],
    });
    expect(r.leavers.map(l => [l.user, l.memberships.length])).toEqual([['gone', 2]]);
  });

  it('detects a manager change against the previous snapshot, and stays quiet on the first run', () => {
    const users = [u('a', { manager: 'm2' }), u('m1'), u('m2')];
    const snap = new Map<string, Snapshot>([['a', { manager: 'm1', enabled: true }]]);
    const r = base({ users, snapshots: snap, memberships: [m('a', 'ta')] });
    expect(r.movers).toEqual([{ user: 'a', from: 'm1', to: 'm2', team: 'ta' }]);
    expect(base({ users }).movers).toEqual([]);
    expect(r.snapshots.get('a')?.manager).toBe('m2');
  });

  it("flags a person whose primary team does not include their manager, using the primary team only", () => {
    const users = [u('boss'), u('a', { manager: 'boss' }), u('b', { manager: 'boss' })];
    const r = base({
      users,
      memberships: [m('boss', 'ta', { role: 'lead' }), m('a', 'tb'), m('b', 'tb', { allocation: 70 }), m('b', 'ta', { allocation: 30, primary: false })],
    });
    const f = r.state.filter(x => x.code === 'team-manager-mismatch');
    expect(f.map(x => x.subject)).toEqual(['user:default/a']); // b also sits on the manager's team
    expect(f[0]).toMatchObject({ team: 'tb', assignTo: 'boss' });
  });

  it('does not judge people whose manager is on no team', () => {
    const r = base({ users: [u('boss'), u('a', { manager: 'boss' })], memberships: [m('a', 'ta')] });
    expect(r.state).toEqual([]);
  });

  it('flags a profession that contradicts what peers with the same title hold', () => {
    const users = ['a', 'b', 'c', 'd'].map(n => u(n, { title: n === 'd' ? 'SRE' : 'Senior SRE' }));
    const memberships = [
      m('a', 'devops', { allocation: 0, primary: false }), m('b', 'devops', { allocation: 0, primary: false }),
      m('c', 'devops', { allocation: 0, primary: false }), m('d', 'swe', { allocation: 0, primary: false }),
      m('a', 'swe', { role: 'lead', allocation: 0, primary: false, user: 'head' }), // head of swe... a different person
    ];
    const r = base({ users: [...users, u('head')], memberships });
    const f = r.state.filter(x => x.code === 'title-profession-mismatch');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ subject: 'user:default/d' });
    expect(f[0].detail).toMatch(/3 of 3.*DevOps/);
  });

  it('needs at least three peers before judging a title', () => {
    const users = ['a', 'b', 'c'].map(n => u(n, { title: 'SRE' }));
    const ms = [m('a', 'devops', { allocation: 0, primary: false }), m('b', 'devops', { allocation: 0, primary: false }), m('c', 'swe', { allocation: 0, primary: false })];
    expect(base({ users, memberships: ms }).state).toEqual([]);
  });

  it('flags catalog entities with a missing, unknown, retired or inactive owner', () => {
    const r = base({
      users: [u('x'), u('off', { enabled: false })],
      owned: [
        { ref: 'component:default/ok', owner: 'group:default/ta' },
        { ref: 'component:default/bare', owner: 'ta' },
        { ref: 'component:default/none' },
        { ref: 'component:default/ghost', owner: 'group:default/nope' },
        { ref: 'component:default/retired', owner: 'old' },
        { ref: 'component:default/person', owner: 'user:default/x' },
        { ref: 'component:default/leaver', owner: 'user:default/off' },
      ],
    });
    expect(r.state.map(f => f.subject).sort()).toEqual([
      'component:default/ghost', 'component:default/leaver', 'component:default/none', 'component:default/retired',
    ]);
  });
});
