import { draftProblems, proposeDraft } from './bootstrap';
import { UserFacts } from './types';

const u = (name: string, extra: Partial<UserFacts> = {}): UserFacts => ({
  name, displayName: name.toUpperCase(), enabled: true, ...extra,
});

/** ceo > vp > (m1 with 4 reports, m2 with 2 reports) */
function company(): UserFacts[] {
  const people = [
    u('ceo', { title: 'CEO' }),
    u('vp', { manager: 'ceo', department: 'Eng', title: 'VP Eng' }),
    u('m1', { manager: 'vp', department: 'Eng', title: 'Engineering Manager' }),
    u('m2', { manager: 'vp', department: 'Eng', title: 'Engineering Manager' }),
  ];
  ['a', 'b', 'c', 'd'].forEach(n => people.push(u(n, { manager: 'm1', department: 'Eng', title: n === 'a' ? 'Senior Software Engineer' : 'Software Engineer' })));
  ['x', 'y'].forEach(n => people.push(u(n, { manager: 'm2', department: 'Eng', title: 'Designer' })));
  return people;
}

describe('proposeDraft', () => {
  it('proposes a team only for managers at or above the threshold', () => {
    const d = proposeDraft(company(), { minReports: 4 });
    const teams = d.groups.filter(g => g.type === 'team');
    expect(teams).toHaveLength(1);
    expect(teams[0]).toMatchObject({ lead: 'm1', displayName: "M1's team" });
    expect(d.members.filter(m => m.team === teams[0].name).map(m => m.user).sort()).toEqual(['a', 'b', 'c', 'd']);
    // m2 has only 2 reports: they and everyone else not in a team are unassigned
    expect(d.unassigned).toEqual(expect.arrayContaining(['x', 'y', 'm2']));
    expect(d.unassigned).not.toContain('a');
  });

  it('builds product and product group above the team from the manager chain and department', () => {
    const d = proposeDraft(company());
    const team = d.groups.find(g => g.type === 'team')!;
    const product = d.groups.find(g => g.name === team.parent)!;
    expect(product).toMatchObject({ type: 'product', lead: 'vp' });
    const group = d.groups.find(g => g.name === product.parent)!;
    expect(group).toMatchObject({ type: 'product-group', displayName: 'Eng group', lead: 'ceo' });
    const org = d.groups.find(g => g.name === group.parent)!;
    expect(org).toMatchObject({ type: 'organization', lead: 'ceo' });
  });

  it('proposes professions from normalised titles, without heads, and leaves lone titles unclassified', () => {
    const d = proposeDraft(company());
    const swe = d.groups.find(g => g.type === 'profession' && g.displayName === 'Software Engineer')!;
    expect(swe.lead).toBeUndefined();
    expect(d.members.filter(m => m.team === swe.name).map(m => m.user).sort()).toEqual(['a', 'b', 'c', 'd']); // senior folded in
    expect(d.groups.some(g => g.displayName === 'Designer')).toBe(true);
    expect(d.unclassified).toEqual(expect.arrayContaining(['ceo', 'vp'])); // one-off titles
  });

  it('ignores disabled people and does not count them toward a team', () => {
    const people = company().map(p => (p.name === 'd' ? { ...p, enabled: false } : p));
    expect(proposeDraft(people, { minReports: 4 }).groups.some(g => g.type === 'team')).toBe(false);
  });

  it('on a populated org leaves placed people alone, reuses the root and avoids taken names', () => {
    const d = proposeDraft(company(), {
      minReports: 3, existingRoot: 'acme', placed: new Set(['a']), professed: new Set(['a']),
      taken: new Set(['m1-team', 'eng-group']),
    });
    expect(d.groups.some(g => g.type === 'organization')).toBe(false);
    const team = d.groups.find(g => g.type === 'team')!;
    expect(team.name).toBe('m1-team-2');
    expect(d.members.filter(m => m.team === team.name).map(m => m.user)).toEqual(['b', 'c', 'd']);
    expect(d.groups.find(g => g.type === 'product-group')).toMatchObject({ parent: 'acme', name: 'eng-group-2' });
  });
});

describe('draftProblems', () => {
  it('requires leads, existing parents and fresh names for everything included', () => {
    const d = proposeDraft(company());
    const problems = draftProblems(d, new Set());
    expect(problems.some(p => /Software Engineer.*no head/.test(p))).toBe(true);
    d.groups.forEach((g, i) => { g.lead ??= g.type === 'profession' ? `head${i}` : 'ceo'; });
    expect(draftProblems(d, new Set())).toEqual([]);
    const prod = d.groups.find(g => g.type === 'product')!;
    prod.include = false;
    expect(draftProblems(d, new Set()).some(p => /excluded or missing/.test(p))).toBe(true);
    const profs = d.groups.filter(g => g.type === 'profession');
    profs.forEach(g => { g.lead = 'ceo'; });
    expect(draftProblems(d, new Set()).some(p => /one profession per person/.test(p))).toBe(true);
    expect(draftProblems(d, new Set([d.groups[0].name])).some(p => /already exists/.test(p))).toBe(true);
  });
});
