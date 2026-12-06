import { UserEntity } from '@backstage/catalog-model';
import { composeOrg } from './compose';
import { ORG_ANNOTATIONS as A, OrgGroup, OrgMembership } from './types';

const user = (
  name: string,
  opts: { enabled?: boolean; managerDn?: string } = {},
): UserEntity => ({
  apiVersion: 'backstage.io/v1alpha1',
  kind: 'User',
  metadata: {
    name,
    annotations: {
      'backstage.io/ldap-dn': `uid=${name},ou=People,dc=example,dc=com`,
      [A.adEnabled]: String(opts.enabled ?? true),
      ...(opts.managerDn ? { [A.managerDn]: opts.managerDn } : {}),
    },
  },
  spec: { memberOf: [] },
});

const dn = (n: string) => `uid=${n},ou=People,dc=example,dc=com`;

const groups: OrgGroup[] = [
  { name: 'acme', type: 'organization' },
  { name: 'payments-group', type: 'product-group', parent: 'acme' },
  { name: 'checkout', type: 'product', parent: 'payments-group' },
  { name: 'team-a', type: 'team', parent: 'checkout' },
  { name: 'team-b', type: 'team', parent: 'checkout' },
];

const m = (
  u: string,
  team: string,
  extra: Partial<OrgMembership> = {},
): OrgMembership => ({
  user: u,
  team,
  role: 'member',
  allocation: 100,
  primary: true,
  ...extra,
});

const codes = (r: ReturnType<typeof composeOrg>) => r.issues.map(i => i.code);
const find = (r: ReturnType<typeof composeOrg>, kind: string, name: string) =>
  r.entities.find(e => e.kind === kind && e.metadata.name === name) as any;

describe('composeOrg', () => {
  it('builds the group hierarchy with children and leads', () => {
    const r = composeOrg({
      users: [user('ann')],
      structure: { groups, memberships: [m('ann', 'team-a', { role: 'lead' })] },
    });
    expect(find(r, 'Group', 'checkout').spec.children.sort()).toEqual(['team-a', 'team-b']);
    expect(find(r, 'Group', 'team-a').spec.parent).toBe('checkout');
    expect(find(r, 'Group', 'team-a').metadata.annotations[A.leads]).toBe('user:default/ann');
    expect(codes(r).filter(c => c === 'team-no-lead')).toEqual(['team-no-lead']); // team-b only
    expect(codes(r).filter(c => c === 'group-no-lead')).toHaveLength(2); // the fixture's product and product group have no lead
  });

  it('supports a person in several teams with a single primary', () => {
    const r = composeOrg({
      users: [user('ann')],
      structure: {
        groups,
        memberships: [
          m('ann', 'team-a', { allocation: 70 }),
          m('ann', 'team-b', { allocation: 30, primary: false }),
        ],
      },
    });
    const ann = find(r, 'User', 'ann');
    expect(ann.spec.memberOf).toEqual(['team-a', 'team-b']);
    expect(ann.metadata.annotations[A.primaryTeam]).toBe('team-a');
    expect(codes(r)).not.toContain('allocation-out-of-range');
    expect(codes(r)).not.toContain('multiple-primary-teams');
  });

  it('flags allocation sums outside 90-110, missing and duplicate primaries', () => {
    const r = composeOrg({
      users: [user('a'), user('b'), user('c')],
      structure: {
        groups,
        memberships: [
          m('a', 'team-a', { allocation: 50 }),
          m('b', 'team-a', { primary: false }),
          m('c', 'team-a'),
          m('c', 'team-b'),
        ],
      },
    });
    expect(codes(r)).toEqual(
      expect.arrayContaining(['allocation-out-of-range', 'no-primary-team', 'multiple-primary-teams']),
    );
  });

  it('ignores memberships of leavers and reports them', () => {
    const r = composeOrg({
      users: [user('gone', { enabled: false })],
      structure: { groups, memberships: [m('gone', 'team-a')] },
    });
    expect(find(r, 'User', 'gone').spec.memberOf).toEqual([]);
    expect(codes(r)).toContain('leaver-membership');
    expect(codes(r)).not.toContain('no-team'); // leavers are not asked to join a team
  });

  it('reports enabled users with no team', () => {
    const r = composeOrg({ users: [user('new')], structure: { groups, memberships: [] } });
    expect(codes(r)).toContain('no-team');
  });

  it('respects membership start and end dates', () => {
    const now = new Date('2026-06-01');
    const r = composeOrg({
      now,
      users: [user('ann')],
      structure: {
        groups,
        memberships: [
          m('ann', 'team-a', { endDate: '2026-01-01', primary: false }),
          m('ann', 'team-b', { startDate: '2027-01-01', primary: false }),
          m('ann', 'checkout'),
        ],
      },
    });
    expect(find(r, 'User', 'ann').spec.memberOf).toEqual(['checkout']);
  });

  it('drops bad references instead of breaking the catalog', () => {
    const r = composeOrg({
      users: [user('ann')],
      structure: {
        groups: [
          ...groups,
          { name: 'orphan', type: 'team', parent: 'nope' },
          { name: 'x', type: 'team', parent: 'y' },
          { name: 'y', type: 'team', parent: 'x' },
          { name: 'team-a', type: 'team' }, // duplicate
        ],
        memberships: [m('ghost', 'team-a'), m('ann', 'missing')],
      },
    });
    expect(find(r, 'Group', 'orphan').spec.parent).toBeUndefined();
    expect(find(r, 'Group', 'x').spec.parent).toBeUndefined();
    expect(find(r, 'Group', 'team-a').spec.parent).toBe('checkout');
    expect(codes(r)).toEqual(
      expect.arrayContaining([
        'unknown-parent',
        'parent-cycle',
        'duplicate-group',
        'membership-unknown-user',
        'membership-unknown-team',
      ]),
    );
  });

  it('resolves managers from DNs case-insensitively and strips the raw DN', () => {
    const r = composeOrg({
      users: [
        user('boss'),
        user('ann', { managerDn: dn('boss').toUpperCase() }),
        user('bob', { managerDn: dn('nobody') }),
      ],
      structure: { groups, memberships: [] },
    });
    const ann = find(r, 'User', 'ann');
    expect(ann.metadata.annotations[A.manager]).toBe('user:default/boss');
    expect(ann.metadata.annotations[A.managerDn]).toBeUndefined();
    expect(codes(r)).toContain('manager-unresolved');
  });
});

describe('composeOrg professions', () => {
  const pg: OrgGroup[] = [
    ...groups,
    { name: 'swe', type: 'profession', parent: 'acme' },
    { name: 'devops', type: 'profession', parent: 'acme' },
  ];
  const prof = (u: string, p: string, role: any = 'member'): OrgMembership => ({
    user: u, team: p, role, allocation: 0, primary: false,
  });

  it('keeps one profession per person apart from team logic', () => {
    const r = composeOrg({
      users: [user('ann')],
      structure: {
        groups: pg,
        memberships: [m('ann', 'team-a', { role: 'lead' }), prof('ann', 'swe', 'lead')],
      },
    });
    const ann = find(r, 'User', 'ann');
    expect(ann.spec.memberOf).toEqual(['team-a', 'swe']);
    expect(ann.metadata.annotations[A.profession]).toBe('swe');
    expect(ann.metadata.annotations[A.primaryTeam]).toBe('team-a');
    // allocation 0 on the profession must not trip the team allocation rule
    expect(codes(r)).not.toContain('allocation-out-of-range');
    expect(find(r, 'Group', 'swe').metadata.annotations[A.leads]).toBe('user:default/ann');
  });

  it('reports missing and multiple professions, and headless ones', () => {
    const r = composeOrg({
      users: [user('a'), user('b')],
      structure: {
        groups: pg,
        memberships: [
          m('a', 'team-a'), m('b', 'team-a'),
          prof('b', 'swe'), prof('b', 'devops'),
        ],
      },
    });
    expect(codes(r)).toEqual(
      expect.arrayContaining(['no-profession', 'multiple-professions', 'profession-no-head']),
    );
  });

  it('does not ask for professions when none are defined', () => {
    const r = composeOrg({
      users: [user('a')],
      structure: { groups, memberships: [m('a', 'team-a')] },
    });
    expect(codes(r)).not.toContain('no-profession');
  });

  it('marks archived groups and stops flagging them for missing leads', () => {
    const r = composeOrg({
      users: [user('a')],
      structure: {
        groups: [...groups.filter(g => g.name !== 'team-b'), { name: 'team-b', type: 'team', parent: 'checkout', archived: true }],
        memberships: [m('a', 'team-a', { role: 'lead' })],
      },
    });
    expect(find(r, 'Group', 'team-b').metadata.annotations[A.archived]).toBe('true');
    expect(codes(r)).not.toContain('team-no-lead');
  });
});
