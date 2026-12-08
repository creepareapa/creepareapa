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
  canRequestProfession,
  isAdmin,
  leadsGroup,
  lineage,
} from './authz';
import { FactsProvider } from './catalogFacts';
import { runChecks, userRef } from './checks';
import { ExceptionRow, Found, raise, reconcile } from './exceptions';
import { Draft, DraftOptions, draftProblems, proposeDraft } from './bootstrap';
import { OrgStore, StoredDraft, isLive } from './store';
import { suggestProfessions, suggestTeams } from './suggestions';
import {
  GROUP_TYPES,
  GroupRequest,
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
  /** Tell a person about something (Backstage notifications). Optional. */
  notify?(user: string, payload: { title: string; description: string; link?: string }): Promise<void>;
  /** Days an unplaced person waits before their AD manager is asked. Default 7. */
  escalateAfterDays?: number;
  /** Cap on how many leavers one nightly run may end without an admin's approval. */
  leaverSafety?: LeaverSafety;
  now?(): Date;
}

export interface LeaverSafety {
  /** Largest share of the people holding memberships that one run may end. 100 switches the cap off. */
  maxPercent: number;
  /** A run may always end this many, so small organisations are not blocked by a percentage. */
  minAbsolute: number;
}
export const DEFAULT_LEAVER_SAFETY: LeaverSafety = { maxPercent: 5, minAbsolute: 5 };

/** Reads and validates `orgManager.leaverSafety`; a typo must stop startup, not silently disable the cap. */
export function parseLeaverSafety(raw: { maxPercent?: unknown; minAbsolute?: unknown } | undefined): LeaverSafety {
  const maxPercent = raw?.maxPercent ?? DEFAULT_LEAVER_SAFETY.maxPercent;
  const minAbsolute = raw?.minAbsolute ?? DEFAULT_LEAVER_SAFETY.minAbsolute;
  if (typeof maxPercent !== 'number' || !(maxPercent > 0 && maxPercent <= 100)) {
    throw new Error('orgManager.leaverSafety.maxPercent must be a number above 0 and at most 100');
  }
  if (typeof minAbsolute !== 'number' || !Number.isInteger(minAbsolute) || minAbsolute < 0) {
    throw new Error('orgManager.leaverSafety.minAbsolute must be a whole number, 0 or more');
  }
  return { maxPercent, minAbsolute };
}

/** Would ending `leavers` people, out of `baseline` holding memberships, exceed the cap? */
export function leaverCap(baseline: number, leavers: number, cfg: LeaverSafety = DEFAULT_LEAVER_SAFETY) {
  const limit = Math.max(cfg.minAbsolute, Math.ceil((baseline * cfg.maxPercent) / 100));
  return { limit, exceeded: leavers > limit };
}

const isProfGroup = (ctx: AuthzContext, name: string) => ctx.groups.get(name)?.type === 'profession';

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

const LEAD_REQUIRED: OrgGroupType[] = ['product-group', 'product', 'profession'];

export class OrgService {
  constructor(private readonly o: ServiceOptions) {}

  // ---- permission-framework helpers -------------------------------------------

  /** The authorisation context the permission rules evaluate against. */
  async authzContext(): Promise<AuthzContext> {
    return (await this.context()).ctx;
  }

  async groupInfo(name: string): Promise<{ type: OrgGroupType; parent?: string }> {
    const g = (await this.context()).ctx.groups.get(name);
    if (!g) throw new NotFoundError(`group "${name}" not found`);
    return { type: g.type, ...(g.parent ? { parent: g.parent } : {}) };
  }

  async membershipTarget(id: number): Promise<{ team: string; user: string; requestedBy?: string }> {
    const m = (await this.o.store.listOpenMemberships()).find(x => x.id === id);
    if (!m) throw new NotFoundError(`membership ${id} not found`);
    return { team: m.team, user: m.user, ...(m.requestedBy ? { requestedBy: m.requestedBy } : {}) };
  }

  async requestTarget(id: number): Promise<{ parent: string; kind: 'team' | 'profession' }> {
    const r = await this.o.store.getGroupRequest(id);
    if (!r) throw new NotFoundError(`request ${id} not found`);
    return { parent: r.parent, kind: r.kind };
  }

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
  /** Teams whose lead is missing or no longer active in the directory (the composer's own rule). */
  private teamsWithoutLead(groups: OrgGroup[], live: Membership[], users: UserFacts[], types = ['team']): string[] {
    const enabled = new Set(users.filter(x => x.enabled).map(x => x.name));
    return groups
      .filter(g => types.includes(g.type) && !g.archived)
      .filter(g => !live.some(m => m.team === g.name && m.role !== 'member' && enabled.has(m.user)))
      .map(g => g.name);
  }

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
    const requests = (await this.o.store.listPendingGroupRequests())
      .filter(r => r.requestedBy === actor || this.canDecideRequest(ctx, actor, r))
      .map(r => ({ ...r, canDecide: this.canDecideRequest(ctx, actor, r) }));
    for (const r of requests) {
      for (const u of [r.requestedBy, r.proposedLead]) {
        const f = users.find(x => x.name === u);
        if (f && !people[u]) people[u] = { displayName: f.displayName, title: f.title, department: f.department };
      }
    }
    return {
      me: actor,
      admin: isAdmin(ctx, actor),
      groups,
      memberships: live,
      pending: open.filter(m => m.status === 'pending'),
      teamRequests: requests,
      teamsWithoutLead: this.teamsWithoutLead(groups, live, users),
      assignedToMe: (await this.o.store.listExceptions({ status: 'open' }))
        .filter(r => r.assignedTo === actor)
        .map(r => ({ id: r.id, code: r.code, subject: r.subject, detail: r.detail, team: r.team })),
      people,
      canManage,
    };
  }

  /** The exact shape the catalog composer consumes: active memberships only. */
  /** Groups, live active memberships and directory facts, for the read-only public API. */
  async publicSnapshot() {
    const { groups, open, users } = await this.context();
    return {
      groups,
      memberships: open
        .filter(m => m.status === 'active' && isLive(m))
        .map(m => ({ user: m.user, team: m.team, role: m.role, allocation: m.allocation, primary: m.primary })),
      users,
    };
  }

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
    if (!user) return { member: false, hasProfession: false, teams: [], professions: [] };
    const ctxGroups = new Map(groups.map(g => [g.name, g]));
    const isProf = (t: string) => ctxGroups.get(t)?.type === 'profession';
    const mine = open.filter(m => m.user === actor && (m.status === 'pending' || isLive(m)));
    const teamMine = mine.filter(m => !isProf(m.team));
    const profMine = mine.filter(m => isProf(m.team));
    return {
      member: teamMine.some(m => m.status === 'active'),
      pendingTeams: teamMine.filter(m => m.status === 'pending').map(m => m.team),
      teams: suggestTeams({ user, users, groups, memberships: open.filter(m => !isProf(m.team)) }),
      hasProfession: profMine.some(m => m.status === 'active'),
      pendingProfession: profMine.find(m => m.status === 'pending')?.team,
      professions: suggestProfessions({ user, users, groups, memberships: open }),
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

  async createGroup(actor: string, input: OrgGroup & { lead?: string }) {
    const { lead, ...g } = input;
    if (!NAME_RE.test(g.name) || g.name.length > 63) {
      throw new InputError('name must be lowercase letters, digits and dashes (max 63)');
    }
    if (!GROUP_TYPES.includes(g.type)) {
      throw new InputError(`type must be one of ${GROUP_TYPES.join(', ')}`);
    }
    if (g.type === 'team') {
      throw new InputError('create teams with the new-team flow so they always start with a lead');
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
      if (parent.type === 'team' || parent.type === 'profession') {
        throw new InputError(`a ${parent.type} cannot contain other groups`);
      }
      if (parent.archived) throw new InputError('the parent group is archived');
      const fam = g.type === 'profession' || g.type === 'profession-family';
      if (fam && parent.type !== 'organization' && parent.type !== 'profession-family') {
        throw new InputError('professions live directly under the organisation or a profession family');
      }
      if (!fam && parent.type === 'profession-family') {
        throw new InputError('only professions can live in a profession family');
      }
    } else if (!empty && [...ctx.groups.values()].some(x => x.type === 'organization' && !x.parent)) {
      throw new ConflictError('an organization already exists');
    }
    if (ctx.groups.has(g.name)) throw new ConflictError(`"${g.name}" already exists`);
    if (g.type === 'profession' && !isAdmin(ctx, actor)) {
      throw new NotAllowedError('only an org admin can create a profession; you can suggest one instead');
    }
    if (!canManageStructure(ctx, actor, g.parent) && !(empty && isAdmin(ctx, actor))) {
      throw new NotAllowedError('only a lead of the parent group may create groups under it');
    }
    if (LEAD_REQUIRED.includes(g.type)) {
      if (!lead) throw new InputError(`a ${g.type} needs a lead so it never starts ownerless`);
      await this.requireActivePerson(lead);
      await this.insertGroupWithLead(actor, g, lead);
    } else {
      await this.o.store.insertGroup(g);
      await this.o.store.audit({
        actor, action: 'group.create', subject: g.name, team: g.parent, details: g,
      });
    }
    await this.changed('group.create');
  }

  private async requireActivePerson(user: string) {
    const f = await this.o.facts.getUser(user);
    if (!f) throw new NotFoundError(`user "${user}" is not in the directory`);
    if (!f.enabled) throw new InputError(`"${user}" is disabled in the directory`);
  }

  /** Product groups, products and professions: the group and its lead/head, in one transaction. */
  private async insertGroupWithLead(actor: string, g: OrgGroup, lead: string) {
    await this.o.store.transaction(async s => {
      await s.insertGroup(g);
      await s.insertMembership({
        user: lead, team: g.name, role: 'lead', allocation: 0, primary: false,
        status: 'active', createdBy: actor,
      });
      await s.audit({
        actor, action: 'group.create', subject: g.name, team: g.parent, details: { ...g, lead },
      });
    });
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

  private async remainingAllocation(user: string, open: Membership[], ctx: AuthzContext): Promise<number> {
    const used = open
      .filter(m => m.user === user && m.status === 'active' && isLive(m) && !isProfGroup(ctx, m.team))
      .reduce((s, m) => s + m.allocation, 0);
    return Math.max(0, 100 - used);
  }

  private hasLivePrimary(user: string, open: Membership[]) {
    // professions never carry the primary flag, so a plain check is correct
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
    if (team.archived) throw new InputError(`"${input.team}" is archived`);
    const prof = team.type === 'profession';
    if (prof) {
      const have = open.find(m => m.user === input.user && isProfGroup(ctx, m.team));
      if (have) {
        throw new ConflictError(
          `"${input.user}" already has the profession "${have.team}"; the head of "${input.team}" can move them instead`,
        );
      }
    }
    const allocation = prof
      ? 0
      : validateAllocation(input.allocation ?? (await this.remainingAllocation(input.user, open, ctx)));
    const primary = prof ? false : (input.primary ?? !this.hasLivePrimary(input.user, open));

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
    if (team.archived) throw new InputError(`"${teamName}" is archived`);
    const person = await this.o.facts.getUser(actor);
    if (!person?.enabled) throw new NotAllowedError('your account is not active in the directory');
    if (open.some(m => m.user === actor && m.team === teamName)) {
      throw new ConflictError('you are already a member of, or have requested, this team');
    }
    const alloc = validateAllocation(allocation ?? (await this.remainingAllocation(actor, open, ctx)));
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
    const prof = isProfGroup(ctx, m.team);
    if (prof && open.some(x => x.id !== id && x.user === m.user && isProfGroup(ctx, x.team) && x.status === 'active' && isLive(x))) {
      throw new ConflictError(`"${m.user}" already has a profession; move them instead of approving a second one`);
    }
    const makePrimary = !prof && !this.hasLivePrimary(m.user, open);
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
    if (isProfGroup(ctx, m.team) && (patch.allocation !== undefined || patch.primary !== undefined)) {
      throw new InputError('professions have no allocation or primary flag; only the role can change');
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

  // ---- professions -----------------------------------------------------

  /** Propose a profession for yourself, a report, or a team member; its head decides. */
  async requestProfession(actor: string, profession: string, forUser?: string): Promise<Membership> {
    const { ctx, open } = await this.context();
    const group = ctx.groups.get(profession);
    if (!group || group.type !== 'profession') throw new NotFoundError(`profession "${profession}" not found`);
    if (group.archived) throw new InputError(`"${profession}" is archived`);
    const subject = forUser ?? actor;
    const person = await this.o.facts.getUser(subject);
    if (!person) throw new NotFoundError(`user "${subject}" is not in the directory`);
    if (!person.enabled) throw new InputError(`"${subject}" is disabled in the directory`);
    if (!canRequestProfession(ctx, actor, subject)) {
      throw new NotAllowedError('you can propose a profession for yourself, your reports, or your team members');
    }
    const have = open.find(m => m.user === subject && isProfGroup(ctx, m.team));
    if (have) {
      throw new ConflictError(
        have.status === 'pending'
          ? `a profession request for "${subject}" is already waiting for "${have.team}"'s head`
          : `"${subject}" already has the profession "${have.team}"`,
      );
    }
    const m = await this.o.store.insertMembership({
      user: subject, team: profession, role: 'member', allocation: 0, primary: false,
      status: 'pending', requestedBy: actor, createdBy: actor,
    });
    await this.o.store.audit({
      actor, action: 'request.create', subject, team: profession, details: { profession: true },
    });
    await this.changed('request.create');
    return m;
  }

  /** Head moves someone into their profession, ending any profession they had. */
  async moveProfession(actor: string, user: string, toProfession: string) {
    const { ctx, open } = await this.context();
    const to = ctx.groups.get(toProfession);
    if (!to || to.type !== 'profession') throw new NotFoundError(`profession "${toProfession}" not found`);
    if (to.archived) throw new InputError(`"${toProfession}" is archived`);
    if (!canManageMembers(ctx, actor, toProfession, user)) {
      throw new NotAllowedError('only the head of the profession can move people into it');
    }
    const person = await this.o.facts.getUser(user);
    if (!person?.enabled) throw new InputError(`"${user}" is not an active person in the directory`);
    const current = open.filter(m => m.user === user && isProfGroup(ctx, m.team));
    if (current.some(m => m.team === toProfession && m.status === 'active')) {
      throw new ConflictError(`"${user}" is already in "${toProfession}"`);
    }
    await this.o.store.transaction(async s => {
      for (const c of current) await s.updateMembership(c.id, { endDate: new Date().toISOString() });
      await s.insertMembership({
        user, team: toProfession, role: 'member', allocation: 0, primary: false,
        status: 'active', createdBy: actor,
      });
      await s.audit({
        actor, action: 'profession.move', subject: user, team: toProfession,
        details: { from: current.map(c => c.team), to: toProfession },
      });
    });
    await this.changed('profession.move');
  }

  // ---- creating, requesting and archiving teams -------------------------

  private async validateNewTeam(
    ctx: AuthzContext,
    input: { name: string; parent: string; lead: string; members?: string[] },
  ) {
    if (!NAME_RE.test(input.name) || input.name.length > 63) {
      throw new InputError('name must be lowercase letters, digits and dashes (max 63)');
    }
    if (ctx.groups.has(input.name)) throw new ConflictError(`"${input.name}" already exists`);
    const parent = ctx.groups.get(input.parent);
    if (!parent) throw new NotFoundError(`parent "${input.parent}" does not exist`);
    if (parent.type !== 'product' && parent.type !== 'product-group') {
      throw new InputError('a team goes under a product or a product group');
    }
    if (parent.archived) throw new InputError(`"${input.parent}" is archived`);
    const people = [input.lead, ...(input.members ?? [])];
    for (const u of people) {
      const f = await this.o.facts.getUser(u);
      if (!f) throw new NotFoundError(`user "${u}" is not in the directory`);
      if (!f.enabled) throw new InputError(`"${u}" is disabled in the directory`);
    }
  }

  /** Create the group, its lead and any first members in one transaction. */
  private async insertTeam(
    actor: string,
    open: Membership[],
    ctx: AuthzContext,
    input: { name: string; displayName?: string; description?: string; parent: string; lead: string; members?: string[] },
  ) {
    const members = [...new Set(input.members ?? [])].filter(u => u !== input.lead);
    await this.o.store.transaction(async s => {
      await s.insertGroup({
        name: input.name, type: 'team', parent: input.parent,
        ...(input.displayName ? { displayName: input.displayName } : {}),
        ...(input.description ? { description: input.description } : {}),
      });
      const placed = [...open];
      for (const [user, role] of [[input.lead, 'lead'], ...members.map(u => [u, 'member'])] as [string, 'lead' | 'member'][]) {
        const allocation = await this.remainingAllocation(user, placed, ctx);
        const primary = !this.hasLivePrimary(user, placed);
        const row = await s.insertMembership({
          user, team: input.name, role, allocation, primary, status: 'active', createdBy: actor,
        });
        placed.push(row);
      }
      await s.audit({
        actor, action: 'team.create', subject: input.name, team: input.parent,
        details: { lead: input.lead, members: members.length },
      });
    });
  }

  async createTeam(
    actor: string,
    input: { name: string; displayName?: string; description?: string; parent: string; lead: string; members?: string[] },
  ) {
    const { ctx, open } = await this.context();
    await this.validateNewTeam(ctx, input);
    if (!canManageStructure(ctx, actor, input.parent)) {
      throw new NotAllowedError('only a lead of the product can create teams in it; you can request one instead');
    }
    await this.insertTeam(actor, open, ctx, input);
    await this.changed('team.create');
  }

  async requestTeam(
    actor: string,
    input: { name: string; displayName: string; description?: string; parent: string; proposedLead: string; reason?: string },
  ): Promise<GroupRequest> {
    const { ctx } = await this.context();
    const me = await this.o.facts.getUser(actor);
    if (!me?.enabled) throw new NotAllowedError('your account is not active in the directory');
    await this.validateNewTeam(ctx, { name: input.name, parent: input.parent, lead: input.proposedLead });
    const pending = await this.o.store.listPendingGroupRequests();
    if (pending.some(r => r.name === input.name)) {
      throw new ConflictError(`a request for "${input.name}" is already waiting`);
    }
    const r = await this.o.store.insertGroupRequest({
      kind: 'team', name: input.name, displayName: input.displayName, parent: input.parent,
      proposedLead: input.proposedLead, requestedBy: actor,
      ...(input.description ? { description: input.description } : {}),
      ...(input.reason ? { reason: input.reason } : {}),
    });
    await this.o.store.audit({
      actor, action: 'team.request', subject: input.name, team: input.parent,
      details: { lead: input.proposedLead, reason: input.reason },
    });
    await this.changed('team.request');
    return r;
  }

  /** Teams: a lead of the parent product. Professions: an org admin. */
  private canDecideRequest(ctx: AuthzContext, actor: string, r: GroupRequest): boolean {
    return r.kind === 'profession' ? isAdmin(ctx, actor) : canManageStructure(ctx, actor, r.parent);
  }

  /** Anyone may suggest a profession; an org admin decides. */
  async requestProfessionGroup(
    actor: string,
    input: { name: string; displayName: string; description?: string; parent: string; proposedLead: string; reason?: string },
  ): Promise<GroupRequest> {
    const { ctx } = await this.context();
    await this.requireActivePerson(actor);
    this.validateNewProfession(ctx, input);
    await this.requireActivePerson(input.proposedLead);
    const pending = await this.o.store.listPendingGroupRequests();
    if (pending.some(r => r.name === input.name)) {
      throw new ConflictError(`a request for "${input.name}" is already waiting`);
    }
    const r = await this.o.store.insertGroupRequest({
      kind: 'profession', name: input.name, displayName: input.displayName, parent: input.parent,
      proposedLead: input.proposedLead, requestedBy: actor,
      ...(input.description ? { description: input.description } : {}),
      ...(input.reason ? { reason: input.reason } : {}),
    });
    await this.o.store.audit({
      actor, action: 'profession.request', subject: input.name, team: input.parent,
      details: { head: input.proposedLead, reason: input.reason },
    });
    await this.changed('profession.request');
    return r;
  }

  private validateNewProfession(ctx: AuthzContext, input: { name: string; parent: string }) {
    if (!NAME_RE.test(input.name) || input.name.length > 63) {
      throw new InputError('name must be lowercase letters, digits and dashes (max 63)');
    }
    if (ctx.groups.has(input.name)) throw new ConflictError(`"${input.name}" already exists`);
    const parent = ctx.groups.get(input.parent);
    if (!parent) throw new NotFoundError(`parent "${input.parent}" does not exist`);
    if (parent.type !== 'organization' && parent.type !== 'profession-family') {
      throw new InputError('professions live directly under the organisation or a profession family');
    }
    if (parent.archived) throw new InputError(`"${input.parent}" is archived`);
  }

  private async pendingTeamRequest(id: number): Promise<GroupRequest> {
    const r = await this.o.store.getGroupRequest(id);
    if (!r) throw new NotFoundError(`team request ${id} not found`);
    if (r.status !== 'pending') throw new ConflictError('request has already been decided');
    return r;
  }

  async approveTeamRequest(actor: string, id: number) {
    const r = await this.pendingTeamRequest(id);
    const { ctx, open } = await this.context();
    if (!this.canDecideRequest(ctx, actor, r)) {
      throw new NotAllowedError(
        r.kind === 'profession' ? 'only an org admin can approve a new profession' : 'only a lead of the product can approve a new team',
      );
    }
    // the world may have moved on since the request was made, so re-validate
    if (r.kind === 'profession') {
      this.validateNewProfession(ctx, r);
      await this.requireActivePerson(r.proposedLead);
      await this.insertGroupWithLead(actor, {
        name: r.name, type: 'profession', parent: r.parent, displayName: r.displayName,
        ...(r.description ? { description: r.description } : {}),
      }, r.proposedLead);
    } else {
      await this.validateNewTeam(ctx, { name: r.name, parent: r.parent, lead: r.proposedLead });
      await this.insertTeam(actor, open, ctx, {
        name: r.name, displayName: r.displayName, description: r.description, parent: r.parent, lead: r.proposedLead,
      });
    }
    await this.o.store.decideGroupRequest(id, 'approved', actor);
    await this.o.store.audit({ actor, action: 'team.request.approve', subject: r.name, team: r.parent });
    await this.changed('team.request.approve');
  }

  async rejectTeamRequest(actor: string, id: number) {
    const r = await this.pendingTeamRequest(id);
    const { ctx } = await this.context();
    const withdrawing = r.requestedBy === actor;
    if (!withdrawing && !this.canDecideRequest(ctx, actor, r)) {
      throw new NotAllowedError('you cannot decline this request');
    }
    await this.o.store.decideGroupRequest(id, 'rejected', actor);
    await this.o.store.audit({
      actor, action: withdrawing ? 'team.request.withdraw' : 'team.request.reject', subject: r.name, team: r.parent,
    });
    await this.changed('team.request.reject');
  }

  /** Retire a group: ends every membership, keeps history and ownership references. */
  async archiveGroup(actor: string, name: string) {
    const { ctx, groups, open } = await this.context();
    const g = ctx.groups.get(name);
    if (!g) throw new NotFoundError(`group "${name}" not found`);
    if (g.archived) throw new ConflictError(`"${name}" is already archived`);
    if (!g.parent) throw new InputError('the organisation cannot be archived');
    if (!canManageStructure(ctx, actor, g.parent)) throw new NotAllowedError('you cannot archive this group');
    if (groups.some(x => x.parent === name && !x.archived)) {
      throw new ConflictError('archive or move the groups inside it first');
    }
    const members = open.filter(m => m.team === name);
    await this.o.store.transaction(async s => {
      const now = new Date().toISOString();
      for (const m of members) await s.updateMembership(m.id, { endDate: now, primary: false });
      await s.updateGroup(name, { archived: true });
      await s.audit({
        actor, action: 'group.archive', subject: name, team: g.parent, details: { endedMemberships: members.length },
      });
    });
    await this.changed('group.archive');
  }

  // ---- bootstrap from the directory ----------------------------------------

  private async requireAdmin(actor: string) {
    const { ctx } = await this.context();
    if (!isAdmin(ctx, actor)) throw new NotAllowedError('only an org admin can do this');
    return ctx;
  }

  /** Propose teams, products and professions from the AD manager graph. Changes nothing until applied. */
  async generateDraft(actor: string, opts: Pick<DraftOptions, 'minReports' | 'minProfession'> = {}): Promise<StoredDraft> {
    const ctx = await this.requireAdmin(actor);
    const { open, users } = await this.context();
    const live = open.filter(m => m.status !== 'pending' && isLive(m));
    const root = [...ctx.groups.values()].find(g => g.type === 'organization' && !g.parent && !g.archived);
    const draft = proposeDraft(users, {
      ...opts,
      existingRoot: root?.name,
      placed: new Set(live.filter(m => !isProfGroup(ctx, m.team)).map(m => m.user)),
      professed: new Set(live.filter(m => isProfGroup(ctx, m.team)).map(m => m.user)),
      taken: new Set(ctx.groups.keys()),
    });
    const stored = await this.o.store.insertDraft(draft, actor);
    await this.o.store.audit({
      actor, action: 'bootstrap.draft', subject: String(stored.id),
      details: { groups: draft.groups.length, members: draft.members.length, unassigned: draft.unassigned.length },
    });
    return stored;
  }

  async listDrafts(actor: string) {
    await this.requireAdmin(actor);
    return this.o.store.listDrafts();
  }

  private async openDraft(id: number): Promise<StoredDraft> {
    const d = await this.o.store.getDraft(id);
    if (!d) throw new NotFoundError(`draft ${id} not found`);
    if (d.status !== 'draft') throw new ConflictError(`draft ${id} is already ${d.status}`);
    return d;
  }

  async getDraft(actor: string, id: number) {
    await this.requireAdmin(actor);
    const d = await this.o.store.getDraft(id);
    if (!d) throw new NotFoundError(`draft ${id} not found`);
    const { groups } = await this.context();
    return { ...d, problems: d.status === 'draft' ? draftProblems(d.draft, new Set(groups.map(g => g.name))) : [] };
  }

  async updateDraft(actor: string, id: number, draft: Draft) {
    await this.requireAdmin(actor);
    await this.openDraft(id);
    for (const g of draft.groups) {
      if (!NAME_RE.test(g.name) || g.name.length > 63) throw new InputError(`"${g.name}": name must be lowercase letters, digits and dashes`);
      if (!GROUP_TYPES.includes(g.type)) throw new InputError(`"${g.name}": invalid type`);
    }
    if (new Set(draft.groups.map(g => g.name)).size !== draft.groups.length) throw new InputError('group names must be unique');
    await this.o.store.updateDraft(id, { draft });
  }

  async discardDraft(actor: string, id: number) {
    await this.requireAdmin(actor);
    await this.openDraft(id);
    await this.o.store.updateDraft(id, { status: 'discarded' });
  }

  /** Create everything the draft still includes, in one transaction. All or nothing. */
  async applyDraft(actor: string, id: number) {
    const ctx = await this.requireAdmin(actor);
    const { open } = await this.context();
    const d = (await this.openDraft(id)).draft;
    const problems = draftProblems(d, new Set(ctx.groups.keys()));
    if (problems.length) throw new InputError(`the draft is not ready: ${problems.slice(0, 5).join('; ')}`);

    const included = d.groups.filter(g => g.include);
    const kind = new Map(included.map(g => [g.name, g.type]));
    for (const u of new Set([...included.map(g => g.lead!), ...d.members.map(m => m.user)])) {
      await this.requireActivePerson(u);
    }
    const used = new Map<string, number>();
    const primary = new Set<string>();
    const professed = new Set<string>();
    for (const m of open.filter(x => x.status === 'active' && isLive(x))) {
      if (isProfGroup(ctx, m.team)) professed.add(m.user);
      else used.set(m.user, (used.get(m.user) ?? 0) + m.allocation);
      if (m.primary) primary.add(m.user);
    }
    const rows: { user: string; team: string; role: 'lead' | 'member'; allocation: number; primary: boolean }[] = [];
    const add = (user: string, team: string, role: 'lead' | 'member') => {
      const type = kind.get(team)!;
      if (type === 'profession') {
        if (professed.has(user)) return; // exactly one profession per person
        professed.add(user);
        rows.push({ user, team, role, allocation: 0, primary: false });
      } else if (type === 'team') {
        const allocation = Math.max(0, 100 - (used.get(user) ?? 0));
        used.set(user, (used.get(user) ?? 0) + allocation);
        const isPrimary = !primary.has(user);
        primary.add(user);
        rows.push({ user, team, role, allocation, primary: isPrimary });
      } else {
        rows.push({ user, team, role, allocation: 0, primary: false });
      }
    };
    for (const g of included) add(g.lead!, g.name, 'lead');
    for (const m of d.members) {
      if (kind.has(m.team) && !rows.some(r => r.user === m.user && r.team === m.team)) add(m.user, m.team, 'member');
    }

    await this.o.store.transaction(async s => {
      const placed = new Set<string>(ctx.groups.keys());
      let pending = [...included];
      while (pending.length) {
        const next = pending.filter(g => !g.parent || placed.has(g.parent));
        if (next.length === 0) throw new InputError('the draft has an unresolvable parent');
        for (const g of next) {
          await s.insertGroup({
            name: g.name, type: g.type, ...(g.parent ? { parent: g.parent } : {}), displayName: g.displayName,
          });
          placed.add(g.name);
        }
        pending = pending.filter(g => !placed.has(g.name));
      }
      for (const r of rows) await s.insertMembership({ ...r, status: 'active', createdBy: actor });
      await s.updateDraft(id, { status: 'applied' });
      await s.audit({
        actor, action: 'bootstrap.apply', subject: String(id),
        details: { groups: included.length, memberships: rows.length },
      });
    });
    await this.changed('bootstrap.apply');
  }

  // ---- exceptions and the nightly job ---------------------------------------

  /** The composer reports every issue it found, after each sync. It owns closing its own rows. */
  async ingestIssues(issues: { severity: 'info' | 'warning' | 'error'; code: string; subject: string; message: string }[]) {
    const found: Found[] = issues.map(i => ({
      code: i.code, subject: i.subject, severity: i.severity, detail: i.message,
      ...(i.subject.startsWith('group:') ? { team: i.subject.split('/').pop() } : {}),
    }));
    const existing = await this.o.store.listExceptions({ source: 'composer' });
    await this.o.store.applyPlan(reconcile(existing, found, r => r.source === 'composer'), 'composer');
  }

  private now() {
    return this.o.now?.() ?? new Date();
  }

  private leadOf(ctxMemberships: Membership[], team: string | undefined) {
    return team ? ctxMemberships.find(m => m.team === team && m.role !== 'member')?.user : undefined;
  }

  private async tell(user: string | undefined, title: string, description: string) {
    if (!user || !this.o.notify) return;
    try {
      await this.o.notify(user, { title, description, link: '/org-manager/health' });
    } catch {
      /* a notification failure must never fail the job */
    }
  }

  /**
   * The nightly rules. Automatic: ending leavers' memberships. Everything else is surfaced as an
   * exception for a person to decide, and clears itself when the condition does.
   */
  async runNightly(
    opts: { approveLeavers?: boolean; approvedBy?: string } = {},
  ): Promise<{ leavers: number; leaversBlocked: number; movers: number; found: number; escalated: number }> {
    const { users, groups, open } = await this.context();
    const [snapshots, owned] = await Promise.all([
      this.o.store.listSnapshots(),
      this.o.facts.listOwnedEntities ? this.o.facts.listOwnedEntities() : Promise.resolve([]),
    ]);
    const now = this.now();
    const res = runChecks({ users, groups, memberships: open, snapshots, owned, now });
    const byName = new Map(users.map(x => [x.name, x]));
    const live = open.filter(m => m.status === 'active' && isLive(m, now));

    // Safety cap: if far more people than usual look like leavers, the directory data is more
    // likely wrong than the whole company leaving. End nobody and ask an admin instead.
    const state = [...res.state];
    const cap = leaverCap(new Set(live.map(m => m.user)).size, res.leavers.length, this.o.leaverSafety);
    const blocked = cap.exceeded && !opts.approveLeavers;
    const leavers = blocked ? [] : res.leavers;
    const existingJob = await this.o.store.listExceptions({ source: 'job' });
    if (blocked) {
      const root = groups.find(g => !g.parent);
      const detail =
        `${res.leavers.length} people are disabled in the directory and still hold memberships, above the cap of ${cap.limit}. ` +
        `Nobody was ended. Check the directory status mapping, then approve if it is right.`;
      state.push({
        code: 'leaver-cap-exceeded', subject: root ? `group:default/${root.name}` : 'org', team: root?.name,
        severity: 'error', detail,
      });
      if (!existingJob.some(r => r.code === 'leaver-cap-exceeded' && r.status !== 'resolved')) {
        await this.o.store.audit({
          actor: 'system', action: 'leaver.blocked', subject: 'org',
          details: { count: res.leavers.length, limit: cap.limit, users: res.leavers.map(l => l.user) },
        });
        const admins = new Set([
          ...this.o.admins,
          ...live.filter(m => groups.find(g => g.name === m.team && !g.parent) && m.role !== 'member').map(m => m.user),
        ]);
        for (const a of admins) await this.tell(a, 'Leaver clean-up paused', detail);
      }
    }

    // leavers: end their memberships (the only automatic change), then tell people
    for (const l of leavers) {
      await this.o.store.transaction(async s => {
        for (const m of l.memberships) await s.updateMembership(m.id, { endDate: now.toISOString(), primary: false });
        await s.audit({
          actor: 'system', action: 'member.leaver', subject: l.user,
          details: { teams: l.memberships.map(m => m.team), ...(opts.approvedBy ? { approvedBy: opts.approvedBy } : {}) },
        });
      });
    }
    const events: Found[] = [];
    for (const l of leavers) {
      const teams = [...new Set(l.memberships.map(m => m.team))];
      const others = live.filter(m => m.user !== l.user); // a leaver cannot be asked to follow up
      const f: Found = {
        code: 'leaver-ended', subject: userRef(l.user), team: teams[0], severity: 'info',
        detail: `${byName.get(l.user)?.displayName ?? l.user} is disabled in the directory; their membership of ${teams.join(', ')} was ended.`,
        assignTo: this.leadOf(others, teams[0]),
      };
      events.push(f);
      for (const t of teams) await this.tell(this.leadOf(others, t), 'A team member has left', f.detail);
    }
    for (const mv of res.movers) {
      const name = byName.get(mv.user)?.displayName ?? mv.user;
      const f: Found = {
        code: 'manager-changed', subject: userRef(mv.user), team: mv.team, severity: 'info',
        detail: `${name}'s manager changed from ${mv.from ?? 'nobody'} to ${mv.to ?? 'nobody'}. Confirm their team still fits.`,
        assignTo: mv.to ?? this.leadOf(live, mv.team),
      };
      events.push(f);
      await this.tell(mv.to, 'A new report may need a team move', f.detail);
      await this.tell(mv.from, 'A report changed manager', f.detail);
    }
    await this.o.store.applyPlan(raise(existingJob, events), 'job');

    // state findings: close what cleared (and any manager-changed whose manager is now on the person's team)
    const stateCodes = new Set(['team-manager-mismatch', 'title-profession-mismatch', 'owner-missing', 'leaver-cap-exceeded']);
    const current = await this.o.store.listExceptions({ source: 'job' });
    const plan = reconcile(current, state, r => stateCodes.has(r.code));
    const teamOf = (u: string) => new Set(live.filter(m => m.user === u && groups.find(g => g.name === m.team)?.type === 'team').map(m => m.team));
    for (const r of current.filter(x => x.code === 'manager-changed' && x.status === 'open')) {
      const u = r.subject.split('/').pop()!;
      const mgr = byName.get(u)?.manager;
      const shared = mgr ? [...teamOf(mgr)].some(t => teamOf(u).has(t)) : false;
      if (shared) plan.resolve.push(r.id);
    }
    await this.o.store.applyPlan(plan, 'job');

    // escalation: unplaced for too long -> the person's AD manager is asked
    const days = this.o.escalateAfterDays ?? 7;
    let escalated = 0;
    for (const r of await this.o.store.listExceptions({ status: 'open', source: 'composer' })) {
      if (!['no-team', 'no-profession'].includes(r.code) || r.assignedTo) continue;
      if (now.getTime() - new Date(r.firstSeen).getTime() < days * 86_400_000) continue;
      const person = byName.get(r.subject.split('/').pop()!);
      if (!person?.manager) continue;
      await this.o.store.updateException(r.id, { assignedTo: person.manager });
      await this.tell(person.manager, `${person.displayName} still needs a ${r.code === 'no-team' ? 'team' : 'profession'}`,
        `${person.displayName} has had no ${r.code === 'no-team' ? 'team' : 'profession'} for over ${days} days. Please help them choose one.`);
      escalated += 1;
    }

    await this.o.store.replaceSnapshots(res.snapshots);
    if (leavers.length) await this.changed('member.leaver');
    return {
      leavers: leavers.length, leaversBlocked: blocked ? res.leavers.length : 0,
      movers: res.movers.length, found: state.length, escalated,
    };
  }

  private async canActOn(actor: string, r: ExceptionRow) {
    const { ctx } = await this.context();
    return isAdmin(ctx, actor) || r.assignedTo === actor || (!!r.team && leadsGroup(ctx, actor, r.team));
  }

  async listExceptions(actor: string, opts: { status?: string; code?: string } = {}) {
    const { ctx, users } = await this.context();
    const all = await this.o.store.listExceptions({ status: opts.status ?? 'open', ...(opts.code ? { code: opts.code } : {}) });
    const rows = all.filter(r => isAdmin(ctx, actor) || r.assignedTo === actor || (!!r.team && leadsGroup(ctx, actor, r.team)));
    const names = new Map(users.map(x => [x.name, x.displayName]));
    return rows.map(r => ({ ...r, assignedToName: r.assignedTo ? names.get(r.assignedTo) ?? r.assignedTo : undefined }));
  }

  private async exception(id: number) {
    const r = await this.o.store.getException(id);
    if (!r) throw new NotFoundError(`exception ${id} not found`);
    return r;
  }

  async assignException(actor: string, id: number, to: string) {
    const r = await this.exception(id);
    if (!(await this.canActOn(actor, r))) throw new NotAllowedError('you cannot change this item');
    await this.requireActivePerson(to);
    await this.o.store.updateException(id, { assignedTo: to });
    await this.o.store.audit({ actor, action: 'exception.assign', subject: r.subject, team: r.team, details: { code: r.code, to } });
    await this.tell(to, 'An org data item was assigned to you', r.detail);
  }

  async dismissException(actor: string, id: number, reason: string) {
    const r = await this.exception(id);
    if (!(await this.canActOn(actor, r))) throw new NotAllowedError('you cannot change this item');
    if (!reason.trim()) throw new InputError('a reason is required to dismiss an item');
    await this.o.store.updateException(id, { status: 'dismissed', dismissedReason: reason.trim() });
    await this.o.store.audit({ actor, action: 'exception.dismiss', subject: r.subject, team: r.team, details: { code: r.code, reason } });
  }

  async resolveException(actor: string, id: number) {
    const r = await this.exception(id);
    if (!(await this.canActOn(actor, r))) throw new NotAllowedError('you cannot change this item');
    await this.o.store.updateException(id, { status: 'resolved' });
    await this.o.store.audit({ actor, action: 'exception.resolve', subject: r.subject, team: r.team, details: { code: r.code } });
  }

  /** Numbers for the health page, from the same rules the composer applies. */
  async getHealth() {
    const { groups, open, users } = await this.context();
    const live = open.filter(m => m.status === 'active' && isLive(m));
    const enabled = users.filter(x => x.enabled);
    const liveGroups = groups.filter(g => !g.archived);
    const typeOf = new Map(groups.map(g => [g.name, g.type]));
    const inTeam = new Set(live.filter(m => typeOf.get(m.team) === 'team').map(m => m.user));
    const professed = new Set(live.filter(m => typeOf.get(m.team) === 'profession').map(m => m.user));
    const exceptions = await this.o.store.listExceptions({ status: 'open' });
    const owned = this.o.facts.listOwnedEntities ? await this.o.facts.listOwnedEntities() : [];
    const ownerMissing = exceptions.filter(e => e.code === 'owner-missing').length;
    const pct = (n: number, d: number) => (d === 0 ? 100 : Math.round((n / d) * 100));

    const byGroup = liveGroups.filter(g => g.type === 'product-group').map(pg => {
      const below = new Set([pg.name]);
      for (let grew = true; grew; ) {
        grew = false;
        for (const g of liveGroups) {
          if (g.parent && below.has(g.parent) && !below.has(g.name)) { below.add(g.name); grew = true; }
        }
      }
      const people = new Set(live.filter(m => below.has(m.team) && typeOf.get(m.team) === 'team').map(m => m.user));
      const teams = liveGroups.filter(g => g.type === 'team' && below.has(g.name));
      return {
        name: pg.name, displayName: pg.displayName ?? pg.name, people: people.size,
        withProfession: [...people].filter(p => professed.has(p)).length,
        teams: teams.length,
        teamsWithoutLead: this.teamsWithoutLead(teams, live, users).length,
        openExceptions: exceptions.filter(e => (e.team && below.has(e.team))).length,
      };
    });

    return {
      people: enabled.length,
      withTeamPct: pct(enabled.filter(x => inTeam.has(x.name)).length, enabled.length),
      withProfessionPct: pct(enabled.filter(x => professed.has(x.name)).length, enabled.length),
      teams: liveGroups.filter(g => g.type === 'team').length,
      teamsWithoutLead: this.teamsWithoutLead(groups, live, users).length,
      groupsWithoutLead: this.teamsWithoutLead(groups, live, users, ['product', 'product-group']).length,
      professionsWithoutHead: this.teamsWithoutLead(groups, live, users, ['profession']).length,
      openExceptions: exceptions.length,
      bySeverity: {
        error: exceptions.filter(e => e.severity === 'error').length,
        warning: exceptions.filter(e => e.severity === 'warning').length,
        info: exceptions.filter(e => e.severity === 'info').length,
      },
      ownership: { total: owned.length, coveragePct: pct(owned.length - ownerMissing, owned.length) },
      byGroup,
    };
  }

  async runChecksNow(actor: string, opts: { approveLeavers?: boolean } = {}) {
    await this.requireAdmin(actor);
    return this.runNightly({ approveLeavers: opts.approveLeavers, approvedBy: opts.approveLeavers ? actor : undefined });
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
