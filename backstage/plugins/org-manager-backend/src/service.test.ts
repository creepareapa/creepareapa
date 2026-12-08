import { TestDatabases } from '@backstage/backend-test-utils';
import { resolve } from 'node:path';
import { FactsProvider } from './catalogFacts';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import { orgManagerAdminPermission } from '@internal/backstage-plugin-org-manager-common';
import { orgGroupResourceType, orgGroupRules, parseOrgRef, requireOrgPermission } from './permissions';
import { createSnapshotCache } from './publicApi';
import { LeaverSafety, OrgService, leaverCap, parseLeaverSafety } from './service';
import { OrgStore } from './store';
import { UserFacts } from './types';

const databases = TestDatabases.create({ ids: ['SQLITE_3'] });

const u = (name: string, extra: Partial<UserFacts> = {}): UserFacts => ({
  name, displayName: name.toUpperCase(), enabled: true, ...extra,
});
const USERS = [
  u('ceo'), u('vp'), u('lead1', { manager: 'vp' }),
  u('alice', { manager: 'lead1', department: 'Eng', title: 'Dev' }),
  u('bob', { manager: 'lead1', department: 'Eng', title: 'Dev' }),
  u('carol', { manager: 'vp' }), u('dave', { enabled: false }), u('eve'),
];

async function setup(onChange?: (reason: string) => void) {
  const knex = await databases.init('SQLITE_3');
  await knex.migrate.latest({ directory: resolve(__dirname, '../migrations') });
  const changes: string[] = [];
  const facts: FactsProvider = {
    listUsers: async () => USERS,
    getUser: async n => USERS.find(x => x.name === n),
  };
  const service = new OrgService({
    store: new OrgStore(knex), facts, admins: [], onChange: r => { changes.push(r); onChange?.(r); },
  });
  const m = (user: string, team: string, role: any = 'member', primary = true) =>
    ({ user, team, role, allocation: 100, primary });
  // professions carry no allocation and no primary flag
  const pm = (user: string, team: string, role: any = 'member') =>
    ({ user, team, role, allocation: 0, primary: false });
  await service.seed({
    groups: [
      { name: 'acme', type: 'organization' },
      { name: 'grp', type: 'product-group', parent: 'acme' },
      { name: 'prod', type: 'product', parent: 'grp' },
      { name: 't1', type: 'team', parent: 'prod' },
      { name: 't2', type: 'team', parent: 'prod' },
      { name: 'swe', type: 'profession', parent: 'acme', displayName: 'Software Engineer' },
      { name: 'devops', type: 'profession', parent: 'acme', displayName: 'DevOps Engineer' },
    ],
    memberships: [
      m('ceo', 'acme', 'lead'), m('vp', 'grp', 'lead'), m('lead1', 't1', 'lead'),
      m('alice', 't1'),
      pm('carol', 'swe', 'lead'), pm('eve', 'devops', 'lead'),
    ],
  });
  changes.length = 0;
  return { service, changes };
}

describe('org API cache and org changes', () => {
  it('an org change is visible to the very next API call, because onChange drops the cache', async () => {
    const wiring: { invalidate?: () => void } = {};
    const { service } = await setup(() => wiring.invalidate?.());
    const cache = createSnapshotCache(() => service.publicSnapshot(), { ttlMs: 3_600_000 });
    wiring.invalidate = () => cache.invalidate();
    const teamsOf = async (id: string) => (await cache.get()).person(id).teams.map(t => t.group);
    expect(await teamsOf('bob')).toEqual([]);
    await service.addMember('lead1', { user: 'bob', team: 't1' });
    expect(await teamsOf('bob')).toEqual(['t1']); // despite a one-hour TTL
  });

  it('without the invalidation the same change would stay hidden for the whole TTL', async () => {
    const { service } = await setup();
    const cache = createSnapshotCache(() => service.publicSnapshot(), { ttlMs: 3_600_000 });
    await cache.get();
    await service.addMember('lead1', { user: 'bob', team: 't1' });
    expect((await cache.get()).person('bob').teams).toEqual([]);
  });
});

describe('OrgService', () => {
  it('seeds only into an empty database', async () => {
    const { service } = await setup();
    expect(await service.seed({ groups: [], memberships: [] })).toBe(false);
  });

  describe('adding members', () => {
    it('lets a team lead (and their ancestors) add members', async () => {
      const { service, changes } = await setup();
      await service.addMember('lead1', { user: 'bob', team: 't1' });
      await service.addMember('vp', { user: 'carol', team: 't2' }); // lead of an ancestor group
      expect(changes).toEqual(['member.add', 'member.add']);
    });

    it("lets a person's manager place them in a team they don't lead, but not grant roles", async () => {
      const { service } = await setup();
      // lead1 manages bob but leads only t1, so t2 is reachable only via the manager rule
      await expect(
        service.addMember('lead1', { user: 'bob', team: 't2', role: 'lead' }),
      ).rejects.toThrow(/only a lead can grant/);
      await service.addMember('lead1', { user: 'bob', team: 't2' });
      // not bob's manager, not a lead of t2: refused
      await expect(service.addMember('lead1', { user: 'carol', team: 't2' })).rejects.toThrow(/lead|manager/);
    });

    it('rejects strangers, disabled users and duplicates', async () => {
      const { service } = await setup();
      await expect(service.addMember('eve', { user: 'bob', team: 't1' })).rejects.toThrow(/lead|manager/);
      await expect(service.addMember('lead1', { user: 'dave', team: 't1' })).rejects.toThrow(/disabled/);
      await expect(service.addMember('lead1', { user: 'alice', team: 't1' })).rejects.toThrow(/already/);
      await expect(service.addMember('lead1', { user: 'nobody', team: 't1' })).rejects.toThrow(/directory/);
    });

    it('keeps exactly one primary membership per person', async () => {
      const { service } = await setup();
      await service.addMember('vp', { user: 'alice', team: 't2', allocation: 30, primary: true });
      const view = await service.getView('ceo');
      const primaries = view.memberships.filter(m => m.user === 'alice' && m.primary);
      expect(primaries.map(p => p.team)).toEqual(['t2']);
    });

    it('defaults allocation to what is left and primary to the first team', async () => {
      const { service } = await setup();
      const m1 = await service.addMember('lead1', { user: 'bob', team: 't1' });
      expect(m1).toMatchObject({ allocation: 100, primary: true });
      const m2 = await service.addMember('vp', { user: 'bob', team: 't2' });
      expect(m2).toMatchObject({ allocation: 0, primary: false });
    });
  });

  describe('join requests', () => {
    it('stay out of the catalog until a lead approves', async () => {
      const { service } = await setup();
      const req = await service.requestJoin('eve', 't1');
      expect(req.status).toBe('pending');
      expect((await service.getComposerStructure()).memberships.some(m => m.user === 'eve' && m.team === 't1')).toBe(false);

      await expect(service.approve('carol', req.id)).rejects.toThrow(/lead/);
      await service.approve('lead1', req.id);
      const live = (await service.getComposerStructure()).memberships.find(m => m.user === 'eve' && m.team === 't1');
      expect(live).toMatchObject({ team: 't1', primary: true });
    });

    it('can be rejected by a lead or withdrawn by the requester, and never twice', async () => {
      const { service } = await setup();
      const a = await service.requestJoin('eve', 't1');
      await service.reject('lead1', a.id);
      const b = await service.requestJoin('eve', 't1'); // allowed again after rejection
      await service.reject('eve', b.id);
      await expect(service.approve('lead1', b.id)).rejects.toThrow(/not found/);
    });

    it('refuses duplicates and non-team targets', async () => {
      const { service } = await setup();
      await expect(service.requestJoin('alice', 't1')).rejects.toThrow(/already/);
      await expect(service.requestJoin('eve', 'prod')).rejects.toThrow(/team or guild/);
    });
  });

  describe('editing and removing', () => {
    it('ends memberships instead of deleting them, and records who did it', async () => {
      const { service } = await setup();
      const view = await service.getView('lead1');
      const alice = view.memberships.find(m => m.user === 'alice')!;
      await service.removeMember('lead1', alice.id);
      expect((await service.getView('ceo')).memberships.some(m => m.user === 'alice')).toBe(false);
      expect((await service.audit({ team: 't1' }))[0]).toMatchObject({
        actor: 'lead1', action: 'member.remove', subject: 'alice',
      });
    });

    it('lets people leave, but not remove others', async () => {
      const { service } = await setup();
      const alice = (await service.getView('alice')).memberships.find(m => m.user === 'alice')!;
      await expect(service.removeMember('eve', alice.id)).rejects.toThrow(/lead|manager/);
      await service.removeMember('alice', alice.id);
    });

    it('only lets leads change roles and validates allocation', async () => {
      const { service } = await setup();
      const alice = (await service.getView('alice')).memberships.find(m => m.user === 'alice')!;
      await expect(service.updateMember('lead1', alice.id, { allocation: 150 })).rejects.toThrow(/allocation/);
      await service.updateMember('lead1', alice.id, { role: 'lead' });
      await expect(service.updateMember('eve', alice.id, { allocation: 50 })).rejects.toThrow();
    });
  });

  describe('groups', () => {
    it('validates names, parents and hierarchy', async () => {
      const { service } = await setup();
      await expect(service.createGroup('vp', { name: 'Bad Name', type: 'team', parent: 'prod' })).rejects.toThrow(/lowercase/);
      await expect(service.createGroup('vp', { name: 'x', type: 'product' })).rejects.toThrow(/parent/);
      await expect(service.createGroup('vp', { name: 'x', type: 'product', parent: 't1' })).rejects.toThrow(/cannot contain/);
      await expect(service.createGroup('vp', { name: 'prod', type: 'product', parent: 'grp' })).rejects.toThrow(/exists/);
      await service.createGroup('vp', { name: 'prod2', type: 'product', parent: 'grp', displayName: 'Prod 2', lead: 'bob' });
    });

    it('creates products, product groups and professions only together with a lead', async () => {
      const { service } = await setup();
      await expect(service.createGroup('vp', { name: 'p2', type: 'product', parent: 'grp' })).rejects.toThrow(/needs a lead/);
      await expect(service.createGroup('vp', { name: 'p2', type: 'product', parent: 'grp', lead: 'dave' })).rejects.toThrow(/disabled/);
      await expect(service.createGroup('vp', { name: 'p2', type: 'product', parent: 'grp', lead: 'nobody' })).rejects.toThrow(/not in the directory/);
      await service.createGroup('vp', { name: 'p2', type: 'product', parent: 'grp', lead: 'bob' });
      const view = await service.getView('vp');
      expect(view.memberships.find(m => m.team === 'p2')).toMatchObject({ user: 'bob', role: 'lead', allocation: 0, primary: false });
      // the new product's lead can now create teams in it
      await service.createTeam('bob', { name: 'tx', parent: 'p2', lead: 'alice' });
      // a product group is for admins only (it sits under the organisation)
      await expect(service.createGroup('vp', { name: 'g2', type: 'product-group', parent: 'acme', lead: 'bob' })).rejects.toThrow(/lead of the parent/);
      await service.createGroup('ceo', { name: 'g2', type: 'product-group', parent: 'acme', lead: 'bob' });
    });

    it('lets only an org admin create a profession; anyone can suggest one for an admin to decide', async () => {
      const { service } = await setup();
      await expect(service.createGroup('vp', { name: 'qa', type: 'profession', parent: 'acme', lead: 'bob' })).rejects.toThrow(/org admin/);
      await service.createGroup('ceo', { name: 'qa', type: 'profession', parent: 'acme', lead: 'bob', displayName: 'QA' });

      const r = await service.requestProfessionGroup('alice', {
        name: 'design', displayName: 'Designer', parent: 'acme', proposedLead: 'carol', reason: 'we have designers',
      });
      expect(r.kind).toBe('profession');
      const seenByAlice = (await service.getView('alice')).teamRequests;
      expect(seenByAlice).toMatchObject([{ name: 'design', canDecide: false }]);
      await expect(service.approveTeamRequest('vp', r.id)).rejects.toThrow(/org admin/); // a product-group lead is not enough
      await service.approveTeamRequest('ceo', r.id);
      const view = await service.getView('ceo');
      expect(view.groups.find(g => g.name === 'design')?.type).toBe('profession');
      expect(view.memberships.find(m => m.team === 'design')).toMatchObject({ user: 'carol', role: 'lead' });
      expect(view.teamRequests).toEqual([]);
    });

    it('refuses to create a leaderless team through the generic path', async () => {
      const { service } = await setup();
      await expect(
        service.createGroup('vp', { name: 't3', type: 'team', parent: 'prod' }),
      ).rejects.toThrow(/new-team flow/);
    });

    it('scopes structure rights to the lead\'s own subtree', async () => {
      const { service } = await setup();
      await expect(service.createGroup('lead1', { name: 'p4', type: 'product', parent: 'grp' })).rejects.toThrow(/lead of the parent/);
      await expect(service.createGroup('eve', { name: 'p4', type: 'product', parent: 'grp' })).rejects.toThrow();
    });

    it('refuses to move a group under itself or delete a non-empty one', async () => {
      const { service } = await setup();
      await expect(service.updateGroup('ceo', 'grp', { parent: 'prod' })).rejects.toThrow(/itself/);
      await expect(service.deleteGroup('ceo', 'prod')).rejects.toThrow(/child/);
      await expect(service.deleteGroup('ceo', 't1')).rejects.toThrow(/members/);
      await service.deleteGroup('ceo', 't2');
    });
  });

  it('suggests the manager\'s team first', async () => {
    const { service } = await setup();
    const s = await service.suggestions('bob');
    expect(s.teams[0]).toMatchObject({ team: 't1' });
    expect(s.teams[0].reasons[0]).toMatch(/manager/);
    expect(s.member).toBe(false);
  });
});


describe('OrgService professions', () => {
  it('lets only the head decide, not team leads or line managers', async () => {
    const { service } = await setup();
    await expect(service.addMember('lead1', { user: 'alice', team: 'swe' })).rejects.toThrow(/lead|manager/);
    await expect(service.addMember('vp', { user: 'alice', team: 'devops' })).rejects.toThrow(/lead|manager/);
    const added = await service.addMember('carol', { user: 'alice', team: 'swe' });
    expect(added).toMatchObject({ allocation: 0, primary: false });
  });

  it('allows exactly one profession per person; a head can move them', async () => {
    const { service } = await setup();
    await service.addMember('carol', { user: 'alice', team: 'swe' });
    await expect(service.addMember('eve', { user: 'alice', team: 'devops' })).rejects.toThrow(/already has the profession/);
    await service.moveProfession('eve', 'alice', 'devops');
    const live = (await service.getComposerStructure()).memberships.filter(x => x.user === 'alice');
    expect(live.map(x => x.team).sort()).toEqual(['devops', 't1']);
    await expect(service.moveProfession('carol', 'alice', 'swe')).resolves.toBeUndefined(); // carol heads swe
    await expect(service.moveProfession('lead1', 'alice', 'devops')).rejects.toThrow(/head/);
  });

  it('keeps professions out of allocation and primary-team logic', async () => {
    const { service } = await setup();
    await service.addMember('carol', { user: 'alice', team: 'swe' });
    const view = await service.getView('ceo');
    const alice = view.memberships.filter(x => x.user === 'alice');
    expect(alice.filter(x => x.primary).map(x => x.team)).toEqual(['t1']);
    // joining a second team gets the remaining 0%, unaffected by the profession row
    const b = await service.addMember('lead1', { user: 'bob', team: 't1' });
    expect(b).toMatchObject({ allocation: 100, primary: true });
  });

  it('lets a person, their manager or their team lead propose, and only the head approve', async () => {
    const { service } = await setup();
    const own = await service.requestProfession('alice', 'swe');
    expect(own.status).toBe('pending');
    await expect(service.approve('lead1', own.id)).rejects.toThrow(/lead/); // team lead cannot approve
    await service.approve('carol', own.id);
    expect((await service.getComposerStructure()).memberships.some(x => x.user === 'alice' && x.team === 'swe')).toBe(true);

    await service.requestProfession('lead1', 'devops', 'bob'); // manager proposes for a report
    await expect(service.requestProfession('vp', 'devops', 'lead1')).resolves.toBeDefined(); // vp manages lead1
    await expect(service.requestProfession('eve', 'swe', 'alice')).rejects.toThrow(/propose|already/);
  });

  it('refuses a second pending or active profession and allocation edits on one', async () => {
    const { service } = await setup();
    await service.requestProfession('alice', 'swe');
    await expect(service.requestProfession('alice', 'devops')).rejects.toThrow(/already waiting/);
    const row = (await service.getView('carol')).pending.find(x => x.user === 'alice')!;
    await service.approve('carol', row.id);
    await expect(service.updateMember('carol', row.id, { allocation: 50 })).rejects.toThrow(/no allocation/);
  });
});

describe('OrgService team creation', () => {
  it('creates a team with its lead and members in one step', async () => {
    const { service, changes } = await setup();
    await service.createTeam('vp', {
      name: 'team-new', displayName: 'New Team', parent: 'prod', lead: 'bob', members: ['eve', 'bob'],
    });
    const view = await service.getView('ceo');
    expect(view.groups.find(g => g.name === 'team-new')).toMatchObject({ type: 'team', parent: 'prod' });
    const ms = view.memberships.filter(x => x.team === 'team-new');
    expect(ms.map(x => `${x.user}:${x.role}`).sort()).toEqual(['bob:lead', 'eve:member']);
    expect(changes).toContain('team.create');
  });

  it('validates before writing anything', async () => {
    const { service } = await setup();
    await expect(service.createTeam('vp', { name: 'tx', parent: 'prod', lead: 'dave' })).rejects.toThrow(/disabled/);
    await expect(service.createTeam('vp', { name: 'tx', parent: 'prod', lead: 'bob', members: ['nobody'] })).rejects.toThrow(/directory/);
    await expect(service.createTeam('vp', { name: 'tx', parent: 't1', lead: 'bob' })).rejects.toThrow(/product/);
    await expect(service.createTeam('vp', { name: 't1', parent: 'prod', lead: 'bob' })).rejects.toThrow(/exists/);
    expect((await service.getView('ceo')).groups.some(g => g.name === 'tx')).toBe(false);
  });

  it('is limited to leads of the product or above', async () => {
    const { service } = await setup();
    await expect(service.createTeam('lead1', { name: 'tx', parent: 'prod', lead: 'bob' })).rejects.toThrow(/request one/);
    await expect(service.createTeam('eve', { name: 'tx', parent: 'prod', lead: 'bob' })).rejects.toThrow();
  });

  it('lets anyone request a team and the product lead decide', async () => {
    const { service } = await setup();
    const req = await service.requestTeam('alice', {
      name: 'team-req', displayName: 'Requested', parent: 'prod', proposedLead: 'bob', reason: 'new squad',
    });
    await expect(service.approveTeamRequest('lead1', req.id)).rejects.toThrow(/lead of the product/);
    await expect(service.requestTeam('eve', { name: 'team-req', displayName: 'X', parent: 'prod', proposedLead: 'bob' })).rejects.toThrow(/already waiting/);
    expect((await service.getView('vp')).teamRequests).toHaveLength(1);
    expect((await service.getView('carol')).teamRequests).toHaveLength(0); // unrelated people do not see it
    await service.approveTeamRequest('vp', req.id);
    const view = await service.getView('ceo');
    expect(view.memberships.find(x => x.team === 'team-req')).toMatchObject({ user: 'bob', role: 'lead' });
    await expect(service.approveTeamRequest('vp', req.id)).rejects.toThrow(/decided/);
  });

  it('lets the requester withdraw, and a lead decline', async () => {
    const { service } = await setup();
    const a = await service.requestTeam('alice', { name: 'ta', displayName: 'A', parent: 'prod', proposedLead: 'bob' });
    await service.rejectTeamRequest('alice', a.id);
    const b = await service.requestTeam('alice', { name: 'tb', displayName: 'B', parent: 'prod', proposedLead: 'bob' });
    await expect(service.rejectTeamRequest('eve', b.id)).rejects.toThrow();
    await service.rejectTeamRequest('vp', b.id);
    expect((await service.getView('vp')).teamRequests).toHaveLength(0);
  });
});

describe('OrgService archiving', () => {
  it('ends memberships, keeps the group flagged, and blocks new members', async () => {
    const { service } = await setup();
    await expect(service.archiveGroup('lead1', 't1')).rejects.toThrow(/cannot archive/);
    await service.archiveGroup('vp', 't1');
    const structure = await service.getComposerStructure();
    expect(structure.groups.find(g => g.name === 't1')?.archived).toBe(true);
    expect(structure.memberships.some(x => x.team === 't1')).toBe(false);
    await expect(service.addMember('vp', { user: 'bob', team: 't1' })).rejects.toThrow(/archived/);
    await expect(service.requestJoin('bob', 't1')).rejects.toThrow(/archived/);
    expect((await service.audit({ team: 't1' }))[0]).toMatchObject({ action: 'group.archive' });
  });

  it('refuses to archive a group that still contains live groups', async () => {
    const { service } = await setup();
    await expect(service.archiveGroup('ceo', 'prod')).rejects.toThrow(/first/);
  });
  describe('bootstrap draft', () => {
    async function emptyOrg(admins: string[]) {
      const knex = await databases.init('SQLITE_3');
      await knex.migrate.latest({ directory: resolve(__dirname, '../migrations') });
      const people = [
        u('boss', { title: 'CEO', department: 'Eng' }),
        u('mgr', { manager: 'boss', department: 'Eng', title: 'Engineering Manager' }),
        ...['p1', 'p2', 'p3', 'p4'].map(n => u(n, { manager: 'mgr', department: 'Eng', title: 'Software Engineer' })),
      ];
      const facts: FactsProvider = { listUsers: async () => people, getUser: async n => people.find(x => x.name === n) };
      return new OrgService({ store: new OrgStore(knex), facts, admins, onChange: () => undefined });
    }

    it('is admin only', async () => {
      const service = await emptyOrg(['boss']);
      await expect(service.generateDraft('p1')).rejects.toThrow(/org admin/);
      await expect(service.listDrafts('p1')).rejects.toThrow(/org admin/);
    });

    it('proposes, refuses until every group has a lead, then applies atomically', async () => {
      const service = await emptyOrg(['boss']);
      const { id, draft } = await service.generateDraft('boss', { minReports: 4 });
      expect(draft.groups.map(g => g.type)).toEqual(expect.arrayContaining(['organization', 'product-group', 'product', 'team', 'profession']));
      await expect(service.applyDraft('boss', id)).rejects.toThrow(/no head yet/);

      // human review: choose the head of the profession
      draft.groups.forEach(g => { if (g.type === 'profession') g.lead = 'p1'; });
      await service.updateDraft('boss', id, draft);
      expect((await service.getDraft('boss', id)).problems).toEqual([]);
      await service.applyDraft('boss', id);

      const view = await service.getView('boss');
      expect(view.groups).toHaveLength(draft.groups.length);
      const team = draft.groups.find(g => g.type === 'team')!;
      const inTeam = view.memberships.filter(m => m.team === team.name);
      expect(inTeam.map(m => m.user).sort()).toEqual(['mgr', 'p1', 'p2', 'p3', 'p4']);
      expect(inTeam.every(m => m.allocation === 100 && m.primary)).toBe(true);
      const swe = draft.groups.find(g => g.type === 'profession')!;
      expect(view.memberships.filter(m => m.team === swe.name)).toHaveLength(4);
      expect(view.memberships.find(m => m.team === swe.name && m.role === 'lead')?.user).toBe('p1');

      // an applied draft cannot be applied twice
      await expect(service.applyDraft('boss', id)).rejects.toThrow(/already applied/);
      // and a second proposal on a populated org finds nobody left to place
      const again = await service.generateDraft('boss');
      expect(again.draft.groups.filter(g => g.type === 'team')).toEqual([]);
    });

    it('excluding a group excludes what hangs from it', async () => {
      const service = await emptyOrg(['boss']);
      const { id, draft } = await service.generateDraft('boss');
      draft.groups.forEach(g => { g.lead ??= 'boss'; });
      draft.groups.find(g => g.type === 'product')!.include = false;
      await service.updateDraft('boss', id, draft);
      await expect(service.applyDraft('boss', id)).rejects.toThrow(/excluded or missing/);
    });
  });
  describe('exceptions and the nightly job', () => {
    async function world(leaverSafety?: LeaverSafety) {
      const knex = await databases.init('SQLITE_3');
      await knex.migrate.latest({ directory: resolve(__dirname, '../migrations') });
      let people: UserFacts[] = [
        u('boss', { displayName: 'Boss' }),
        u('lead', { manager: 'boss' }),
        u('ann', { manager: 'lead' }), u('ben', { manager: 'lead' }),
        u('newbie', { manager: 'lead' }),
      ];
      const sent: { user: string; title: string }[] = [];
      let clock = new Date(); // rows are stamped by the database clock, so start from the real time
      const facts: FactsProvider = {
        listUsers: async () => people,
        getUser: async n => people.find(x => x.name === n),
        listOwnedEntities: async () => [{ ref: 'component:default/svc', owner: 'group:default/ghost' }],
      };
      const service = new OrgService({
        store: new OrgStore(knex), facts, admins: [], onChange: () => undefined, leaverSafety,
        notify: async (user, p) => { sent.push({ user, title: p.title }); }, now: () => clock,
      });
      await service.seed({
        groups: [
          { name: 'acme', type: 'organization' },
          { name: 'prod', type: 'product', parent: 'acme' },
          { name: 'ta', type: 'team', parent: 'prod' },
        ],
        memberships: [
          { user: 'boss', team: 'acme', role: 'lead', allocation: 0, primary: false },
          { user: 'lead', team: 'ta', role: 'lead', allocation: 100, primary: true },
          { user: 'ann', team: 'ta', role: 'member', allocation: 100, primary: true },
          { user: 'ben', team: 'ta', role: 'member', allocation: 100, primary: true },
        ],
      });
      return {
        service, sent,
        setPeople: (p: UserFacts[]) => { people = p; },
        people: () => people,
        advance: (days: number) => { clock = new Date(clock.getTime() + days * 86_400_000); },
      };
    }

    it('stores composer issues, and closes the ones that stop being reported', async () => {
      const w = await world();
      await w.service.ingestIssues([
        { severity: 'warning', code: 'no-team', subject: 'user:default/newbie', message: 'newbie has no team' },
        { severity: 'warning', code: 'team-no-lead', subject: 'group:default/ta', message: 'ta has no lead' },
      ]);
      expect((await w.service.listExceptions('boss')).map(r => r.code).sort()).toEqual(['no-team', 'team-no-lead']);
      await w.service.ingestIssues([]);
      expect(await w.service.listExceptions('boss')).toEqual([]);
      expect((await w.service.listExceptions('boss', { status: 'resolved' })).length).toBe(2);
    });

    it('ends a leaver\'s memberships automatically and tells their lead', async () => {
      const w = await world();
      await w.service.runNightly(); // first run records snapshots
      w.setPeople(w.people().map(p => (p.name === 'ben' ? { ...p, enabled: false } : p)));
      expect(await w.service.runNightly()).toMatchObject({ leavers: 1 });
      const view = await w.service.getView('boss');
      expect(view.memberships.some(m => m.user === 'ben')).toBe(false);
      expect((await w.service.listExceptions('boss')).find(r => r.code === 'leaver-ended')).toMatchObject({ team: 'ta', assignedTo: 'lead' });
      expect(w.sent.some(s => s.user === 'lead' && /left/.test(s.title))).toBe(true);
      expect((await w.service.audit({ user: 'ben' })).some(e => e.action === 'member.leaver' && e.actor === 'system')).toBe(true);
      await w.service.runNightly(); // nothing new the second night
      expect((await w.service.listExceptions('boss')).filter(r => r.code === 'leaver-ended')).toHaveLength(1);
    });

    describe('leaver safety cap', () => {
      // 4 people hold memberships; 25% of 4 is 1, so two leavers in one night is "too many"
      const strict: LeaverSafety = { maxPercent: 25, minAbsolute: 0 };
      const disable = (w: Awaited<ReturnType<typeof world>>, ...names: string[]) =>
        w.setPeople(w.people().map(p => (names.includes(p.name) ? { ...p, enabled: false } : p)));
      const holds = async (w: Awaited<ReturnType<typeof world>>, user: string) =>
        (await w.service.getView('boss')).memberships.some(m => m.user === user);

      it('ends nobody when too many people look like leavers, raises one error and tells the admin once', async () => {
        const w = await world(strict);
        disable(w, 'ann', 'ben');
        expect(await w.service.runNightly()).toMatchObject({ leavers: 0, leaversBlocked: 2 });
        expect(await holds(w, 'ann')).toBe(true);
        expect(await holds(w, 'ben')).toBe(true);
        const item = (await w.service.listExceptions('boss')).find(r => r.code === 'leaver-cap-exceeded')!;
        expect(item).toMatchObject({ severity: 'error', team: 'acme' });
        expect(item.detail).toMatch(/2 people .* above the cap of 1/);
        expect(w.sent.filter(s => s.user === 'boss' && /paused/.test(s.title))).toHaveLength(1);
        const blocked = (await w.service.audit({})).filter(e => e.action === 'leaver.blocked');
        expect(blocked).toHaveLength(1);
        expect(blocked[0]).toMatchObject({ actor: 'system', details: { count: 2, limit: 1 } });
        // the next night: still blocked, but not another notification, audit row or duplicate item
        await w.service.runNightly();
        expect(w.sent.filter(s => /paused/.test(s.title))).toHaveLength(1);
        expect((await w.service.audit({})).filter(e => e.action === 'leaver.blocked')).toHaveLength(1);
        expect((await w.service.listExceptions('boss')).filter(r => r.code === 'leaver-cap-exceeded')).toHaveLength(1);
      });

      it('closes the item by itself and proceeds once the number is back under the cap', async () => {
        const w = await world(strict);
        disable(w, 'ann', 'ben');
        await w.service.runNightly();
        w.setPeople(w.people().map(p => (p.name === 'ann' ? { ...p, enabled: true } : p)));
        expect(await w.service.runNightly()).toMatchObject({ leavers: 1, leaversBlocked: 0 });
        expect(await holds(w, 'ben')).toBe(false);
        expect((await w.service.listExceptions('boss')).some(r => r.code === 'leaver-cap-exceeded')).toBe(false);
      });

      it('lets an admin approve: ends them regardless, recording who approved', async () => {
        const w = await world(strict);
        disable(w, 'ann', 'ben');
        await w.service.runNightly();
        expect(await w.service.runChecksNow('boss', { approveLeavers: true })).toMatchObject({ leavers: 2, leaversBlocked: 0 });
        expect(await holds(w, 'ann')).toBe(false);
        expect(await holds(w, 'ben')).toBe(false);
        const ended = (await w.service.audit({ user: 'ann' })).find(e => e.action === 'member.leaver')!;
        expect(ended.details).toMatchObject({ approvedBy: 'boss' });
        expect((await w.service.listExceptions('boss')).some(r => r.code === 'leaver-cap-exceeded')).toBe(false);
      });

      it('refuses approval from anyone who is not an admin', async () => {
        const w = await world(strict);
        disable(w, 'ann', 'ben');
        await expect(w.service.runChecksNow('lead', { approveLeavers: true })).rejects.toThrow(/org admin/);
        expect(await holds(w, 'ann')).toBe(true);
      });

      it('always lets a few through (minAbsolute), and can be switched off (100%)', async () => {
        const small = await world({ maxPercent: 25, minAbsolute: 2 });
        disable(small, 'ann', 'ben');
        expect(await small.service.runNightly()).toMatchObject({ leavers: 2, leaversBlocked: 0 });
        const off = await world({ maxPercent: 100, minAbsolute: 0 });
        disable(off, 'ann', 'ben');
        expect(await off.service.runNightly()).toMatchObject({ leavers: 2, leaversBlocked: 0 });
      });

      it('the default cap does not stop a normal single departure', async () => {
        const w = await world();
        disable(w, 'ben');
        expect(await w.service.runNightly()).toMatchObject({ leavers: 1, leaversBlocked: 0 });
      });
    });

    it("never assigns a leaver's own cleanup to the leaver", async () => {
      const w = await world();
      await w.service.runNightly();
      w.setPeople(w.people().map(p => (p.name === 'lead' ? { ...p, enabled: false } : p)));
      await w.service.runNightly();
      const item = (await w.service.listExceptions('boss')).find(r => r.code === 'leaver-ended')!;
      expect(item.assignedTo).toBeUndefined();
    });

    it('raises a mover item for old and new managers when a manager changes', async () => {
      const w = await world();
      await w.service.runNightly();
      w.setPeople(w.people().map(p => (p.name === 'ann' ? { ...p, manager: 'boss' } : p)));
      expect(await w.service.runNightly()).toMatchObject({ movers: 1 });
      const item = (await w.service.listExceptions('boss')).find(r => r.code === 'manager-changed')!;
      expect(item).toMatchObject({ subject: 'user:default/ann', assignedTo: 'boss', team: 'ta' });
      expect(w.sent.map(s => s.user).sort()).toEqual(['boss', 'lead']);
    });

    it('flags a team/manager mismatch, and the item clears when the condition does', async () => {
      const w = await world();
      w.setPeople(w.people().map(p => (p.name === 'ann' ? { ...p, manager: 'boss' } : p)));
      // boss is on no team, so nothing to judge; give them one that is not ann's
      await w.service.createTeam('boss', { name: 'tb', parent: 'prod', lead: 'boss' });
      await w.service.runNightly();
      expect((await w.service.listExceptions('boss')).filter(r => r.code === 'team-manager-mismatch').map(r => r.subject)).toContain('user:default/ann');
      await w.service.addMember('boss', { user: 'ann', team: 'tb' });
      await w.service.runNightly();
      expect((await w.service.listExceptions('boss')).filter(r => r.code === 'team-manager-mismatch').map(r => r.subject)).not.toContain('user:default/ann');
    });

    it('summarises health from the composed rules, counting a lead who left as no lead', async () => {
      const w = await world();
      let h = await w.service.getHealth();
      expect(h).toMatchObject({ people: 5, withTeamPct: 60, withProfessionPct: 0, teams: 1, teamsWithoutLead: 0 });
      expect(h.byGroup).toEqual([]); // the fixture has no product group
      w.setPeople(w.people().map(p => (p.name === 'lead' ? { ...p, enabled: false } : p)));
      h = await w.service.getHealth();
      expect(h.teamsWithoutLead).toBe(1);
      expect((await w.service.getView('boss')).teamsWithoutLead).toEqual(['ta']);
    });

    it('lists open items assigned to a person in their own view', async () => {
      const w = await world();
      await w.service.ingestIssues([{ severity: 'warning', code: 'no-team', subject: 'user:default/newbie', message: 'x' }]);
      const [item] = await w.service.listExceptions('boss');
      await w.service.assignException('boss', item.id, 'lead');
      expect((await w.service.getView('lead')).assignedToMe).toMatchObject([{ code: 'no-team' }]);
      expect((await w.service.getView('ann')).assignedToMe).toEqual([]);
    });

    it('reports ownerless catalog entities', async () => {
      const w = await world();
      await w.service.runNightly();
      expect((await w.service.listExceptions('boss')).find(r => r.code === 'owner-missing')?.subject).toBe('component:default/svc');
    });

    it('escalates a person who stays unplaced, to their AD manager, once', async () => {
      const w = await world();
      await w.service.ingestIssues([{ severity: 'warning', code: 'no-team', subject: 'user:default/newbie', message: 'no team' }]);
      w.advance(3);
      expect(await w.service.runNightly()).toMatchObject({ escalated: 0 });
      w.advance(5);
      expect(await w.service.runNightly()).toMatchObject({ escalated: 1 });
      expect((await w.service.listExceptions('lead')).map(r => r.subject)).toEqual(['user:default/newbie']);
      expect(w.sent.some(s => s.user === 'lead' && /still needs a team/.test(s.title))).toBe(true);
      expect(await w.service.runNightly()).toMatchObject({ escalated: 0 });
    });

    it('lets an admin, the assignee or a team lead act on an item; nobody else', async () => {
      const w = await world();
      await w.service.ingestIssues([{ severity: 'warning', code: 'team-no-lead', subject: 'group:default/ta', message: 'x' }]);
      const [item] = await w.service.listExceptions('boss');
      await expect(w.service.dismissException('ann', item.id, 'because')).rejects.toThrow(/cannot change/);
      await expect(w.service.dismissException('lead', item.id, ' ')).rejects.toThrow(/reason/);
      await w.service.assignException('lead', item.id, 'ann');
      await w.service.dismissException('ann', item.id, 'known gap'); // now the assignee
      expect(await w.service.listExceptions('boss')).toEqual([]);
      expect((await w.service.listExceptions('boss', { status: 'dismissed' }))[0]).toMatchObject({ dismissedReason: 'known gap' });
    });
  });
  describe('permission rules', () => {
    it('expose the same authorisation logic the service uses inline', async () => {
      const { service } = await setup();
      const ctx = await service.authzContext();
      const apply = (rule: keyof typeof orgGroupRules, group: string, user: string, subject?: string) =>
        orgGroupRules[rule].apply({ group, subject, ctx }, { user });
      expect(apply('leadsGroup', 't1', 'lead1')).toBe(true);
      expect(apply('leadsGroup', 't2', 'lead1')).toBe(false);
      expect(apply('leadsGroup', 't1', 'vp')).toBe(true); // lead of an ancestor
      expect(apply('leadsGroup', 't1', 'eve')).toBe(false);
      expect(apply('isAdmin', '@org', 'ceo')).toBe(true);
      expect(apply('isAdmin', '@org', 'vp')).toBe(false);
      // a line manager may place a report, but a team lead may not touch a profession
      expect(apply('canManageMembers', 't2', 'lead1', 'bob')).toBe(true);
      expect(apply('canManageMembers', 'swe', 'lead1', 'bob')).toBe(false);
      expect(apply('canManageMembers', 'swe', 'carol', 'bob')).toBe(true); // the head
      expect(apply('canApprove', 't1', 'lead1')).toBe(true);
      expect(apply('canApprove', 't1', 'eve')).toBe(false);
    });

    it('loads resources from refs, and treats unknown groups as missing', async () => {
      const { service } = await setup();
      const [a, b, c] = await orgGroupResourceType(() => service.authzContext()).getResources(['t1#alice', '@org', 'nope']);
      expect(a).toMatchObject({ group: 't1', subject: 'alice' });
      expect(b).toMatchObject({ group: '@org' });
      expect(c).toBeUndefined();
      expect(parseOrgRef('t1#alice')).toEqual({ group: 't1', subject: 'alice' });
    });

    it('requireOrgPermission refuses unless the policy allows', async () => {
      const decide = (result: AuthorizeResult) => ({ authorize: async () => [{ result }] });
      await expect(requireOrgPermission(decide(AuthorizeResult.DENY), {}, orgManagerAdminPermission, '@org')).rejects.toThrow(/permission policy/);
      await expect(requireOrgPermission(decide(AuthorizeResult.CONDITIONAL), {}, orgManagerAdminPermission, '@org')).rejects.toThrow(/permission policy/);
      await expect(requireOrgPermission(decide(AuthorizeResult.ALLOW), {}, orgManagerAdminPermission, '@org')).resolves.toBeUndefined();
    });
  });
});

describe('leaver cap arithmetic and config', () => {
  it('uses the larger of the percentage and the absolute floor', () => {
    expect(leaverCap(1000, 50)).toEqual({ limit: 50, exceeded: false });
    expect(leaverCap(1000, 51)).toEqual({ limit: 50, exceeded: true });
    expect(leaverCap(40, 5)).toEqual({ limit: 5, exceeded: false });
    expect(leaverCap(40, 6)).toEqual({ limit: 5, exceeded: true });
    expect(leaverCap(0, 0).exceeded).toBe(false);
  });
  it('defaults sensibly and rejects values that would silently disable the cap', () => {
    expect(parseLeaverSafety(undefined)).toEqual({ maxPercent: 5, minAbsolute: 5 });
    expect(parseLeaverSafety({ maxPercent: 10 })).toEqual({ maxPercent: 10, minAbsolute: 5 });
    for (const bad of [{ maxPercent: 0 }, { maxPercent: 101 }, { maxPercent: '5' }, { minAbsolute: -1 }, { minAbsolute: 1.5 }]) {
      expect(() => parseLeaverSafety(bad as any)).toThrow(/leaverSafety/);
    }
  });
});
