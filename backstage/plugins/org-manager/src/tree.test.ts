import { Group, Membership } from './api';
import { buildTree, lineage, professionBreakdown } from './tree';

const g = (name: string, parent?: string, type: Group['type'] = 'team'): Group => ({ name, parent, type });
const m = (user: string, team: string, role: Membership['role'] = 'member'): Membership => ({
  id: 1, user, team, role, allocation: 100, primary: true, status: 'active',
});

describe('buildTree', () => {
  const groups = [g('org', undefined, 'organization'), g('grp', 'org', 'product-group'), g('t1', 'grp'), g('t2', 'grp')];

  it('nests groups and counts distinct people in each subtree', () => {
    const [root] = buildTree(groups, [
      m('a', 't1', 'lead'), m('b', 't1'), m('b', 't2'), m('c', 'org', 'lead'),
    ]);
    expect(root.people).toBe(3); // a, b (counted once across two teams), c
    const grp = root.children[0];
    expect(grp.people).toBe(2);
    expect(grp.children.map(c => c.group.name)).toEqual(['t1', 't2']);
    expect(grp.children[0].leads).toEqual(['a']);
  });

  it('shows orphans at the root and survives cycles', () => {
    const tree = buildTree([g('x', 'x'), g('y', 'missing'), g('p', 'q'), g('q', 'p')], []);
    expect(tree.map(n => n.group.name).sort()).toEqual(['y']);
  });
});

describe('lineage', () => {
  it('returns root-first ancestry and stops on cycles', () => {
    const gs = [g('a', 'b'), g('b', 'a'), g('r'), g('c', 'r')];
    expect(lineage(gs, 'c').map(x => x.name)).toEqual(['r', 'c']);
    expect(lineage(gs, 'a').length).toBe(2);
  });
});

describe('professionBreakdown', () => {
  const groups = [
    g('org', undefined, 'organization'), g('prod', 'org', 'product'), g('t1', 'prod'), g('t2', 'prod'),
    g('other', 'org', 'product'), g('t3', 'other'),
    g('swe', 'org', 'profession'), g('devops', 'org', 'profession'),
  ];
  it('counts distinct people per profession beneath a group, ignoring other products', () => {
    const r = professionBreakdown(groups, [
      m('a', 't1'), m('b', 't1'), m('c', 't2'), m('b', 't2'), m('z', 't3'),
      m('a', 'swe'), m('b', 'swe'), m('c', 'devops'), m('z', 'devops'),
    ], 'prod');
    expect(r.counts).toEqual([{ profession: 'swe', people: 2 }, { profession: 'devops', people: 1 }]);
    expect(r.unclassified).toBe(0);
  });
  it('reports people with no profession', () => {
    const r = professionBreakdown(groups, [m('a', 't1'), m('b', 't1'), m('a', 'swe')], 't1');
    expect(r).toEqual({ counts: [{ profession: 'swe', people: 1 }], unclassified: 1 });
  });
});
