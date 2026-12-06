import { TestDatabases } from '@backstage/backend-test-utils';
import { resolve } from 'node:path';
import { FactsProvider } from './catalogFacts';
import { OrgService } from './service';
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

async function setup() {
  const knex = await databases.init('SQLITE_3');
  await knex.migrate.latest({ directory: resolve(__dirname, '../migrations') });
  const changes: string[] = [];
  const facts: FactsProvider = {
    listUsers: async () => USERS,
    getUser: async n => USERS.find(x => x.name === n),
  };
  const service = new OrgService({
    store: new OrgStore(knex), facts, admins: [], onChange: r => { changes.push(r); },
  });
  const m = (user: string, team: string, role: any = 'member', primary = true) =>
    ({ user, team, role, allocation: 100, primary });
  await service.seed({
    groups: [
      { name: 'acme', type: 'organization' },
      { name: 'grp', type: 'product-group', parent: 'acme' },
      { name: 'prod', type: 'product', parent: 'grp' },
      { name: 't1', type: 'team', parent: 'prod' },
      { name: 't2', type: 'team', parent: 'prod' },
    ],
    memberships: [
      m('ceo', 'acme', 'lead'), m('vp', 'grp', 'lead'), m('lead1', 't1', 'lead'),
      m('alice', 't1'),
    ],
  });
  changes.length = 0;
  return { service, changes };
}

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
      expect((await service.getComposerStructure()).memberships.some(m => m.user === 'eve')).toBe(false);

      await expect(service.approve('carol', req.id)).rejects.toThrow(/lead/);
      await service.approve('lead1', req.id);
      const live = (await service.getComposerStructure()).memberships.find(m => m.user === 'eve');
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
      await expect(service.createGroup('vp', { name: 'x', type: 'team' })).rejects.toThrow(/parent/);
      await expect(service.createGroup('vp', { name: 'x', type: 'team', parent: 't1' })).rejects.toThrow(/teams cannot/);
      await expect(service.createGroup('vp', { name: 't1', type: 'team', parent: 'prod' })).rejects.toThrow(/exists/);
      await service.createGroup('vp', { name: 't3', type: 'team', parent: 'prod', displayName: 'T3' });
    });

    it('scopes structure rights to the lead\'s own subtree', async () => {
      const { service } = await setup();
      await expect(service.createGroup('lead1', { name: 't4', type: 'team', parent: 'prod' })).rejects.toThrow(/lead of the parent/);
      await expect(service.createGroup('eve', { name: 't4', type: 'team', parent: 'prod' })).rejects.toThrow();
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
