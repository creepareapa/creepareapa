import {
  ConflictError,
  InputError,
  NotAllowedError,
  NotFoundError,
} from '@backstage/errors';
import type { OrgStructure } from '@internal/backstage-plugin-catalog-backend-module-org-composer';
import {
  AuthzContext,
  canApprove,
  canManageMembers,
  canManageStructure,
  isAdmin,
  leadsGroup,
  lineage,
} from './authz';
import { FactsProvider } from './catalogFacts';
import { OrgStore, isLive } from './store';
import { suggestTeams } from './suggestions';
import {
  GROUP_TYPES,
  Membership,
  MemberRole,
  OrgGroup,
  OrgGroupType,
  ROLES,
  UserFacts,
} from './types';

const NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export interface ServiceOptions {
  store: OrgStore;
  facts: FactsProvider;
  admins: string[];
  /** Called after every committed change so the catalog can re-sync promptly. */
  onChange(reason: string): Promise<void> | void;
}

function validateAllocation(n: unknown): number {
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 100) {
    throw new InputError('allocation must be an integer between 0 and 100');
  }
  return n;
}

function validateRole(r: unknown): MemberRole {
  if (!ROLES.includes(r as MemberRole)) {
    throw new InputError(`role must be one of ${ROLES.join(', ')}`);
  }
  return r as MemberRole;
}

export class OrgService {
  constructor(private readonly o: ServiceOptions) {}

  // ---- context ---------------------------------------------------------

  private async context(): Promise<{
    ctx: AuthzContext;
    groups: OrgGroup[];
    open: Membership[];
    users: UserFacts[];
  }> {
    const [groups, open, users] = await Promise.all([
      this.o.store.listGroups(),
      this.o.store.listOpenMemberships(),
      this.o.facts.listUsers(),
    ]);
    const managers = new Map(users.map(u => [u.name, u.manager]));
    const ctx: AuthzContext = {
      groups: new Map(groups.map(g => [g.name, g])),
      memberships: open.filter(m => m.status === 'active' && isLive(m)),
      admins: this.o.admins,
      managerOf: u => managers.get(u),
    };
    return { ctx, groups, open, users };
  }

  private async changed(reason: string) {
    try {
      await this.o.onChange(reason);
    } catch {
      // The change is committed; a missed notification is healed by the scheduled sync.
    }
  }

  // ---- reads -----------------------------------------------------------

  /** Everything the UI needs, plus what the caller may do. */
  async getView(actor: string) {
    const { ctx, groups, open, users } = await this.context();
    const live = open.filter(m => m.status === 'active' && isLive(m));
    const involved = new Set([actor, ...open.map(m => m.user)]);
    const people = Object.fromEntries(
      users
        .filter(u => involved.has(u.name))
        .map(u => [u.name, { displayName: u.displayName, title: u.title, department: u.department }]),
    );
    const canManage = Object.fromEntries(
      groups.map(g => [g.name, leadsGroup(ctx, actor, g.name)]),
    );
    return {
      me: actor,
      admin: isAdmin(ctx, actor),
      groups,
      memberships: live,
      pending: open.filter(m => m.status === 'pending'),
      people,
      canManage,
    };
  }

  /** The exact shape the catalog composer consumes: active memberships only. */
  async getComposerStructure(): Promise<OrgStructure> {
    const [groups, open] = await Promise.all([
      this.o.store.listGroups(),
      this.o.store.listOpenMemberships(),
    ]);
    return {
      groups,
      memberships: open
        .filter(m => m.status === 'active' && isLive(m))
        .map(m => ({
          user: m.user,
          team: m.team,
          role: m.role,
          allocation: m.allocation,
          primary: m.primary,
          ...(m.startDate ? { startDate: m.startDate } : {}),
          ...(m.endDate ? { endDate: m.endDate } : {}),
        })),
    };
  }

  async suggestions(actor: string) {
    const [user, users, { groups, open }] = await Promise.all([
      this.o.facts.getUser(actor),
      this.o.facts.listUsers(),
      this.context(),
    ]);
    if (!user) return { member: false, teams: [] };
    const mine = open.filter(m => m.user === actor && (m.status === 'pending' || isLive(m)));
    return {
      member: mine.some(m => m.status === 'active'),
      pendingTeams: mine.filter(m => m.status === 'pending').map(m => m.team),
      teams: suggestTeams({ user, users, groups, memberships: open }),
    };
  }

  async searchUsers(q: string, limit = 20) {
    const needle = q.trim().toLowerCase();
    if (!needle) return [];
    return (await this.o.facts.listUsers())
      .filter(
        u =>
          u.enabled &&
          (u.name.toLowerCase().includes(needle) ||
            u.displayName.toLowerCase().includes(needle) ||
            (u.email ?? '').toLowerCase().includes(needle)),
      )
      .slice(0, limit);
  }

  audit(opts: { team?: string; user?: string; limit?: number }) {
    return this.o.store.listAudit(opts);
  }

  // ---- groups ----------------------------------------------------------

  async createGroup(actor: string, g: OrgGroup) {
    if (!NAME_RE.test(g.name) || g.name.length > 63) {
      throw new InputError('name must be lowercase letters, digits and dashes (max 63)');
    }
    if (!GROUP_TYPES.includes(g.type)) {
      throw new InputError(`type must be one of ${GROUP_TYPES.join(', ')}`);
    }
    const { ctx } = await this.context();
    const empty = ctx.groups.size === 0;
    if (g.type === 'organization' ? !!g.parent : !g.parent) {
      throw new InputError(
        g.type === 'organization'
          ? 'an organization cannot have a parent'
          : `a ${g.type} needs a parent`,
      );
    }
    if (g.parent) {
      const parent = ctx.groups.get(g.parent);
      if (!parent) throw new NotFoundError(`parent "${g.parent}" does not exist`);
      if (parent.type === 'team') throw new InputError('teams cannot contain other groups');
    } else if (!empty && [...ctx.groups.values()].some(x => x.type === 'organization' && !x.parent)) {
      throw new ConflictError('an organization already exists');
    }
    if (ctx.groups.has(g.name)) throw new ConflictError(`"${g.name}" already exists`);
    if (!canManageStructure(ctx, actor, g.parent) && !(empty && isAdmin(ctx, actor))) {
      throw new NotAllowedError('only a lead of the parent group may create groups under it');
    }
    await this.o.store.insertGroup(g);
    await this.o.store.audit({
      actor, action: 'group.create', subject: g.name, team: g.parent, details: g,
    });
    await this.changed('group.create');
  }

  async updateGroup(
    actor: string,
    name: string,
    patch: { displayName?: string; description?: string; parent?: string; type?: OrgGroupType },
  ) {
    const { ctx, groups, open } = await this.context();
    const g = ctx.groups.get(name);
    if (!g) throw new NotFoundError(`group "${name}" not found`);
    if (!canManageStructure(ctx, actor, g.parent)) {
      throw new NotAllowedError('you cannot edit this group');
    }
    const next: Partial<OrgGroup> = {};
    if (patch.displayName !== undefined) next.displayName = patch.displayName;
    if (patch.description !== undefined) next.description = patch.description;
    if (patch.type !== undefined && patch.type !== g.type) {
      if (!GROUP_TYPES.includes(patch.type)) throw new InputError('invalid type');
      if (patch.type === 'team' && groups.some(x => x.parent === name)) {
        throw new InputError('a group with children cannot become a team');
      }
      next.type = patch.type;
    }
    if (patch.parent !== undefined && patch.parent !== g.parent) {
      const np = ctx.groups.get(patch.parent);
      if (!np) throw new NotFoundError(`parent "${patch.parent}" does not exist`);
      if (np.type === 'team') throw new InputError('teams cannot contain other groups');
      if (lineage(ctx.groups, patch.parent).includes(name)) {
        throw new InputError('a group cannot be moved under itself');
      }
      if (!canManageStructure(ctx, actor, patch.parent)) {
        throw new NotAllowedError('you cannot move groups under that parent');
      }
      next.parent = patch.parent;
    }
    void open;
    if (Object.keys(next).length === 0) return;
    await this.o.store.updateGroup(name, next);
    await this.o.store.audit({
      actor, action: 'group.update', subject: name, team: name, details: { from: g, patch: next },
    });
    await this.changed('group.update');
  }

  async deleteGroup(actor: string, name: string) {
    const { ctx, groups, open } = await this.context();
    const g = ctx.groups.get(name);
    if (!g) throw new NotFoundError(`group "${name}" not found`);
    if (!canManageStructure(ctx, actor, g.parent)) {
      throw new NotAllowedError('you cannot delete this group');
    }
    if (groups.some(x => x.parent === name)) {
      throw new ConflictError('group still has child groups; move or delete them first');
    }
    if (open.some(m => m.team === name)) {
      throw new ConflictError('group still has members; remove them first');
    }
    await this.o.store.deleteGroup(name);
    await this.o.store.audit({ actor, action: 'group.delete', subject: name, team: g.parent, details: g });
    await this.changed('group.delete');
  }

  // ---- memberships -----------------------------------------------------

  private async remainingAllocation(user: string, open: Membership[]): Promise<number> {
    const used = open
      .filter(m => m.user === user && m.status === 'active' && isLive(m))
      .reduce((s, m) => s + m.allocation, 0);
    return Math.max(0, 100 - used);
  }

  private hasLivePrimary(user: string, open: Membership[]) {
    return open.some(m => m.user === user && m.primary && m.status === 'active' && isLive(m));
  }

  async addMember(
    actor: string,
    input: { user: string; team: string; role?: MemberRole; allocation?: number; primary?: boolean },
  ): Promise<Membership> {
    const { ctx, open } = await this.context();
    const team = ctx.groups.get(input.team);
    if (!team) throw new NotFoundError(`group "${input.team}" not found`);
    const person = await this.o.facts.getUser(input.user);
    if (!person) throw new NotFoundError(`user "${input.user}" is not in the directory`);
    if (!person.enabled) throw new InputError(`"${input.user}" is disabled in the directory`);
    const role = input.role === undefined ? 'member' : validateRole(input.role);
    if (!canManageMembers(ctx, actor, input.team, input.user)) {
      throw new NotAllowedError('only a team lead or the person\'s manager can add members');
    }
    if (role !== 'member' && !leadsGroup(ctx, actor, input.team)) {
      throw new NotAllowedError('only a lead can grant the lead or product-owner role');
    }
    if (open.some(m => m.user === input.user && m.team === input.team)) {
      throw new ConflictError(`"${input.user}" already has a membership in "${input.team}"`);
    }
    const allocation = validateAllocation(
      input.allocation ?? (await this.remainingAllocation(input.user, open)),
    );
    const primary = input.primary ?? !this.hasLivePrimary(input.user, open);

    const created = await this.o.store.transaction(async s => {
      if (primary) await s.clearPrimary(input.user);
      const m = await s.insertMembership({
        user: input.user, team: input.team, role, allocation, primary,
        status: 'active', createdBy: actor,
      });
      await s.audit({
        actor, action: 'member.add', subject: input.user, team: input.team,
        details: { role, allocation, primary },
      });
      return m;
    });
    await this.changed('member.add');
    return created;
  }

  /** A person asks to join a team; a lead must approve. */
  async requestJoin(actor: string, teamName: string, allocation?: number): Promise<Membership> {
    const { ctx, open } = await this.context();
    const team = ctx.groups.get(teamName);
    if (!team) throw new NotFoundError(`group "${teamName}" not found`);
    if (team.type !== 'team' && team.type !== 'guild') {
      throw new InputError('you can only request to join a team or guild');
    }
    const person = await this.o.facts.getUser(actor);
    if (!person?.enabled) throw new NotAllowedError('your account is not active in the directory');
    if (open.some(m => m.user === actor && m.team === teamName)) {
      throw new ConflictError('you are already a member of, or have requested, this team');
    }
    const alloc = validateAllocation(allocation ?? (await this.remainingAllocation(actor, open)));
    const m = await this.o.store.insertMembership({
      user: actor, team: teamName, role: 'member', allocation: alloc, primary: false,
      status: 'pending', requestedBy: actor, createdBy: actor,
    });
    await this.o.store.audit({
      actor, action: 'request.create', subject: actor, team: teamName, details: { allocation: alloc },
    });
    await this.changed('request.create');
    return m;
  }

  private async pendingOrThrow(id: number): Promise<Membership> {
    const m = await this.o.store.getMembership(id);
    if (!m || m.endDate) throw new NotFoundError(`membership ${id} not found`);
    if (m.status !== 'pending') throw new ConflictError('request is not pending');
    return m;
  }

  async approve(actor: string, id: number) {
    const m = await this.pendingOrThrow(id);
    const { ctx, open } = await this.context();
    if (!canApprove(ctx, actor, m.team)) throw new NotAllowedError('only a team lead can approve');
    const makePrimary = !this.hasLivePrimary(m.user, open);
    await this.o.store.transaction(async s => {
      await s.updateMembership(id, { status: 'active', primary: makePrimary });
      await s.audit({
        actor, action: 'request.approve', subject: m.user, team: m.team,
        details: { primary: makePrimary },
      });
    });
    await this.changed('request.approve');
  }

  async reject(actor: string, id: number) {
    const m = await this.pendingOrThrow(id);
    const { ctx } = await this.context();
    // The requester may withdraw their own request.
    const withdrawing = m.user === actor;
    if (!withdrawing && !canApprove(ctx, actor, m.team)) {
      throw new NotAllowedError('only a team lead can reject');
    }
    await this.o.store.updateMembership(id, { endDate: new Date().toISOString() });
    await this.o.store.audit({
      actor, action: withdrawing ? 'request.withdraw' : 'request.reject', subject: m.user, team: m.team,
    });
    await this.changed('request.reject');
  }

  async updateMember(
    actor: string,
    id: number,
    patch: { role?: MemberRole; allocation?: number; primary?: boolean },
  ) {
    const m = await this.o.store.getMembership(id);
    if (!m || m.endDate) throw new NotFoundError(`membership ${id} not found`);
    const { ctx } = await this.context();
    if (!canManageMembers(ctx, actor, m.team, m.user)) {
      throw new NotAllowedError('only a team lead or the person\'s manager can edit memberships');
    }
    const next: Partial<Membership> = {};
    if (patch.role !== undefined && patch.role !== m.role) {
      next.role = validateRole(patch.role);
      if (!leadsGroup(ctx, actor, m.team)) {
        throw new NotAllowedError('only a lead can change roles');
      }
    }
    if (patch.allocation !== undefined) next.allocation = validateAllocation(patch.allocation);
    if (patch.primary !== undefined && patch.primary !== m.primary) {
      if (m.status !== 'active') throw new InputError('only active memberships can be primary');
      next.primary = patch.primary;
    }
    if (Object.keys(next).length === 0) return;
    await this.o.store.transaction(async s => {
      if (next.primary) await s.clearPrimary(m.user, id);
      await s.updateMembership(id, next);
      await s.audit({
        actor, action: 'member.update', subject: m.user, team: m.team,
        details: { from: { role: m.role, allocation: m.allocation, primary: m.primary }, to: next },
      });
    });
    await this.changed('member.update');
  }

  async removeMember(actor: string, id: number) {
    const m = await this.o.store.getMembership(id);
    if (!m || m.endDate) throw new NotFoundError(`membership ${id} not found`);
    const { ctx } = await this.context();
    const leaving = m.user === actor;
    if (!leaving && !canManageMembers(ctx, actor, m.team, m.user)) {
      throw new NotAllowedError('only a team lead or the person\'s manager can remove members');
    }
    await this.o.store.transaction(async s => {
      await s.updateMembership(id, { endDate: new Date().toISOString(), primary: false });
      await s.audit({
        actor, action: leaving ? 'member.leave' : 'member.remove', subject: m.user, team: m.team,
      });
    });
    await this.changed('member.remove');
  }

  // ---- seeding ---------------------------------------------------------

  /** Import a structure (sample data / first run) into an empty database. */
  async seed(structure: OrgStructure): Promise<boolean> {
    if ((await this.o.store.countGroups()) > 0) return false;
    await this.o.store.transaction(async s => {
      // parents before children, so references are valid at every step
      const placed = new Set<string>();
      let pending = [...structure.groups];
      while (pending.length) {
        const next = pending.filter(g => !g.parent || placed.has(g.parent));
        if (next.length === 0) throw new InputError('seed data has an unresolvable parent');
        for (const g of next) {
          await s.insertGroup(g);
          placed.add(g.name);
        }
        pending = pending.filter(g => !placed.has(g.name));
      }
      for (const m of structure.memberships) {
        await s.insertMembership({ ...m, status: 'active', createdBy: 'seed' });
      }
      await s.audit({
        actor: 'seed', action: 'seed', subject: 'org',
        details: { groups: structure.groups.length, memberships: structure.memberships.length },
      });
    });
    await this.changed('seed');
    return true;
  }
}
