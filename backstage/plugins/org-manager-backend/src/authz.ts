import { Membership, OrgGroup } from './types';

/**
 * Who may do what, derived from the org data itself:
 *  - org admin:       lead of a root group (no parent), or listed in config
 *  - group lead:      lead / product-owner of a group; authority extends to every descendant
 *  - line manager:    may place their direct reports into teams
 *  - anyone:          may request to join a team (needs approval)
 */
export interface AuthzContext {
  groups: Map<string, OrgGroup>;
  /** Live, active memberships only. */
  memberships: Membership[];
  /** Entity names that are admins regardless of structure (bootstrap / break-glass). */
  admins: string[];
  /** Line manager of a user, from the directory. */
  managerOf(user: string): string | undefined;
}

const LEAD_ROLES = new Set(['lead', 'product-owner']);

/** Group name followed by its ancestors, nearest first. Cycle-safe. */
export function lineage(groups: Map<string, OrgGroup>, name: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  let cur: string | undefined = name;
  while (cur && !seen.has(cur) && groups.has(cur)) {
    out.push(cur);
    seen.add(cur);
    cur = groups.get(cur)!.parent;
  }
  return out;
}

export function isAdmin(ctx: AuthzContext, actor: string): boolean {
  if (ctx.admins.includes(actor)) return true;
  return ctx.memberships.some(
    m =>
      m.user === actor &&
      LEAD_ROLES.has(m.role) &&
      ctx.groups.get(m.team) !== undefined &&
      !ctx.groups.get(m.team)!.parent,
  );
}

/** Lead of this group or any ancestor. */
export function leadsGroup(ctx: AuthzContext, actor: string, group: string): boolean {
  if (isAdmin(ctx, actor)) return true;
  const chain = new Set(lineage(ctx.groups, group));
  return ctx.memberships.some(
    m => m.user === actor && LEAD_ROLES.has(m.role) && chain.has(m.team),
  );
}

/** Create/rename/move/delete a group whose (new) parent is `parent`. */
export function canManageStructure(
  ctx: AuthzContext,
  actor: string,
  parent: string | undefined,
): boolean {
  if (!parent) return isAdmin(ctx, actor); // only admins create roots
  return leadsGroup(ctx, actor, parent);
}

export function canManageMembers(
  ctx: AuthzContext,
  actor: string,
  team: string,
  subjectUser?: string,
): boolean {
  // Professions are decided by their head alone: not by team leads, not by line managers.
  if (ctx.groups.get(team)?.type === 'profession') return leadsGroup(ctx, actor, team);
  if (leadsGroup(ctx, actor, team)) return true;
  return subjectUser !== undefined && ctx.managerOf(subjectUser) === actor;
}

/**
 * Who may *propose* a profession for `subject`: the person, their line manager, or a
 * lead of one of their teams. Proposing never grants it; the profession's head decides.
 */
export function canRequestProfession(ctx: AuthzContext, actor: string, subject: string): boolean {
  if (actor === subject) return true;
  if (ctx.managerOf(subject) === actor) return true;
  return ctx.memberships.some(
    m =>
      m.user === subject &&
      ctx.groups.get(m.team)?.type !== 'profession' &&
      leadsGroup(ctx, actor, m.team),
  );
}

/** Approve or reject a pending request into `team`. */
export function canApprove(ctx: AuthzContext, actor: string, team: string): boolean {
  return leadsGroup(ctx, actor, team);
}

/** Summary used by the UI to show/hide controls. */
export function capabilitiesFor(ctx: AuthzContext, actor: string, team?: string) {
  return {
    admin: isAdmin(ctx, actor),
    manageMembers: team ? leadsGroup(ctx, actor, team) : false,
    manageStructure: team ? leadsGroup(ctx, actor, team) : isAdmin(ctx, actor),
  };
}
