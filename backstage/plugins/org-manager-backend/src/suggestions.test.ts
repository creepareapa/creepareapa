import { suggestTeams } from './suggestions';
import { Membership, OrgGroup, UserFacts } from './types';

const u = (name: string, extra: Partial<UserFacts> = {}): UserFacts => ({
  name, displayName: name, enabled: true, ...extra,
});
const g = (name: string): OrgGroup => ({ name, type: 'team', parent: 'p' });
const m = (user: string, team: string, status: any = 'active', role: any = 'member'): Membership => ({
  id: Math.random(), user, team, role, allocation: 100, primary: true, status,
});

describe('suggestTeams', () => {
  const users = [
    u('me', { manager: 'boss', department: 'Eng', title: 'Dev' }),
    u('boss'), u('p1', { department: 'Eng', title: 'Dev' }), u('p2', { department: 'Eng' }),
    u('s1', { department: 'Sales' }),
  ];
  const groups = [g('mgr'), g('eng'), g('sales'), g('empty')];
  const memberships = [
    m('boss', 'mgr', 'active', 'lead'),
    m('p1', 'eng'), m('p2', 'eng'), m('s1', 'sales'),
  ];

  it('ranks manager team > department > unrelated, with reasons', () => {
    const r = suggestTeams({ user: users[0], users, groups, memberships });
    expect(r.map(x => x.team)).toEqual(['mgr', 'eng']);
    expect(r[0].reasons[0]).toMatch(/your manager, leads/);
    expect(r[1].reasons.join()).toMatch(/2 colleagues from Eng/);
    expect(r[1].reasons.join()).toMatch(/1 other titled "Dev"/);
  });

  it('excludes teams already joined or requested, and unrelated teams', () => {
    const r = suggestTeams({
      user: users[0], users, groups,
      memberships: [...memberships, m('me', 'mgr', 'pending')],
    });
    expect(r.map(x => x.team)).toEqual(['eng']);
  });

  it('ignores disabled colleagues', () => {
    const us = users.map(x => (x.name === 'p1' || x.name === 'p2' ? { ...x, enabled: false } : x));
    expect(suggestTeams({ user: us[0], users: us, groups, memberships }).map(x => x.team)).toEqual(['mgr']);
  });
});
