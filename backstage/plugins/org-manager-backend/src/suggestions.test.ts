import { normalizeTitle, suggestProfessions, suggestTeams } from './suggestions';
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


describe('normalizeTitle', () => {
  it('strips seniority and punctuation', () => {
    expect(normalizeTitle('Senior Software Engineer')).toBe('software engineer');
    expect(normalizeTitle('Staff  Principal Engineer')).toBe('engineer');
    expect(normalizeTitle('SRE')).toBe('sre');
    expect(normalizeTitle(undefined)).toBe('');
  });
});

describe('suggestProfessions', () => {
  const prof = (name: string, displayName: string): OrgGroup => ({ name, displayName, type: 'profession', parent: 'org' });
  const groups: OrgGroup[] = [g('t'), prof('swe', 'Software Engineer'), prof('devops', 'DevOps Engineer')];
  const users = [
    u('me', { title: 'Senior Software Engineer' }),
    u('a', { title: 'Software Engineer' }), u('b', { title: 'SRE' }), u('c', { title: 'SRE' }),
    u('sre', { title: 'SRE' }),
  ];
  const memberships = [
    m('a', 'swe'), m('b', 'devops'), m('c', 'devops'),
    m('me', 't'), m('b', 't'),
  ];

  it('matches on title, then on others with the same title, then on teammates', () => {
    const r = suggestProfessions({ user: users[0], users, groups, memberships });
    expect(r[0]).toMatchObject({ profession: 'swe' });
    expect(r[0].reasons[0]).toMatch(/job title/);
    // devops only appears through teammate b
    expect(r.find(x => x.profession === 'devops')?.reasons.join()).toMatch(/teammate/);
  });

  it('learns from data when the title does not name the profession', () => {
    const r = suggestProfessions({ user: users[4], users, groups, memberships });
    expect(r[0].profession).toBe('devops');
    expect(r[0].reasons.join()).toMatch(/2 others titled "SRE" are DevOps Engineer/);
  });

  it('suggests nothing to someone who already has or awaits a profession', () => {
    expect(suggestProfessions({ user: users[0], users, groups, memberships: [...memberships, m('me', 'swe', 'pending')] })).toEqual([]);
  });
});
