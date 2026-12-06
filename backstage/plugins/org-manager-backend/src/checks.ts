import { isLive } from './store';
import { normalizeTitle } from './suggestions';
import { Membership, OrgGroup, UserFacts } from './types';

export interface Snapshot {
  manager?: string;
  department?: string;
  title?: string;
  enabled: boolean;
}

export interface OwnedEntity {
  ref: string;
  /** spec.owner exactly as written in the catalog. */
  owner?: string;
}

export interface Finding {
  code: string;
  subject: string;
  team?: string;
  severity: 'info' | 'warning' | 'error';
  detail: string;
  assignTo?: string;
}

export interface CheckInput {
  users: UserFacts[];
  groups: OrgGroup[];
  /** Open memberships (active and pending). */
  memberships: Membership[];
  snapshots: Map<string, Snapshot>;
  owned: OwnedEntity[];
  now?: Date;
}

export interface CheckResult {
  /** Disabled people who still hold live memberships: these are ended automatically. */
  leavers: { user: string; memberships: Membership[] }[];
  /** Manager changed in the directory since the last run. */
  movers: { user: string; from?: string; to?: string; team?: string }[];
  /** Conditions that hold right now; they auto-resolve when the condition clears. */
  state: Finding[];
  snapshots: Map<string, Snapshot>;
}

export const userRef = (name: string) => `user:default/${name}`;

/**
 * The nightly rules, as a pure function so every one is testable. It never changes anything
 * itself: the service ends leaver memberships and records the findings. Only leaver cleanup is
 * automatic; everything else is surfaced for a person to decide.
 */
export function runChecks(input: CheckInput): CheckResult {
  const now = input.now ?? new Date();
  const groups = new Map(input.groups.map(g => [g.name, g]));
  const users = new Map(input.users.map(u => [u.name, u]));
  const live = input.memberships.filter(m => m.status === 'active' && isLive(m, now));
  const isProf = (team: string) => groups.get(team)?.type === 'profession';

  const teamsOf = new Map<string, Membership[]>();
  const professionOf = new Map<string, Membership>();
  for (const m of live) {
    const g = groups.get(m.team);
    if (!g || g.archived) continue;
    if (isProf(m.team)) professionOf.set(m.user, m);
    else if (g.type === 'team') teamsOf.set(m.user, [...(teamsOf.get(m.user) ?? []), m]);
  }
  const primaryTeam = (u: string) => (teamsOf.get(u) ?? []).find(m => m.primary)?.team;
  const headOf = (prof: string) => live.find(m => m.team === prof && m.role !== 'member')?.user;

  // ---- leavers ----------------------------------------------------------------
  const leavers = input.users
    .filter(u => !u.enabled)
    .map(u => ({ user: u.name, memberships: live.filter(m => m.user === u.name) }))
    .filter(l => l.memberships.length > 0);

  // ---- movers -----------------------------------------------------------------
  const movers: CheckResult['movers'] = [];
  for (const u of input.users.filter(x => x.enabled)) {
    const before = input.snapshots.get(u.name);
    if (before && before.enabled && (before.manager ?? '') !== (u.manager ?? '')) {
      movers.push({ user: u.name, from: before.manager, to: u.manager, team: primaryTeam(u.name) });
    }
  }

  const state: Finding[] = [];

  // ---- drift: a person's primary team should include their line manager ----------------
  for (const u of input.users.filter(x => x.enabled && x.manager)) {
    const primary = primaryTeam(u.name);
    const manager = users.get(u.manager!);
    if (!primary || !manager?.enabled) continue;
    const mineTeams = new Set((teamsOf.get(u.name) ?? []).map(m => m.team));
    const managersTeams = teamsOf.get(manager.name) ?? [];
    if (managersTeams.length === 0) continue; // cannot judge: the manager is on no team
    if (managersTeams.some(m => mineTeams.has(m.team))) continue;
    state.push({
      code: 'team-manager-mismatch', subject: userRef(u.name), team: primary, severity: 'info',
      detail: `${u.displayName} reports to ${manager.displayName} (${managersTeams[0].team}) but their primary team is ${primary}.`,
      assignTo: u.manager,
    });
  }

  // ---- drift: job title says one discipline, profession says another ----------------------
  const byTitle = new Map<string, string[]>();
  for (const u of input.users.filter(x => x.enabled)) {
    const t = normalizeTitle(u.title);
    if (t && professionOf.has(u.name)) byTitle.set(t, [...(byTitle.get(t) ?? []), u.name]);
  }
  for (const u of input.users.filter(x => x.enabled)) {
    const mine = professionOf.get(u.name);
    const peers = (byTitle.get(normalizeTitle(u.title)) ?? []).filter(n => n !== u.name);
    if (!mine || peers.length < 3) continue;
    const tally = new Map<string, number>();
    for (const p of peers) tally.set(professionOf.get(p)!.team, (tally.get(professionOf.get(p)!.team) ?? 0) + 1);
    const [top, n] = [...tally].sort((a, b) => b[1] - a[1])[0];
    if (top === mine.team || n / peers.length < 0.6) continue;
    const name = (p: string) => groups.get(p)?.displayName ?? p;
    state.push({
      code: 'title-profession-mismatch', subject: userRef(u.name), team: primaryTeam(u.name), severity: 'info',
      detail: `${u.displayName} is a "${u.title}" but is in ${name(mine.team)}; ${n} of ${peers.length} others with that title are in ${name(top)}.`,
      assignTo: headOf(top),
    });
  }

  // ---- ownership -----------------------------------------------------------------------------
  for (const e of input.owned) {
    const owner = e.owner?.trim();
    let problem: string | undefined;
    if (!owner) problem = 'has no owner';
    else {
      const m = /^(?:(\w+):)?(?:([\w-]+)\/)?([\w.-]+)$/.exec(owner);
      const kind = (m?.[1] ?? 'group').toLowerCase();
      const name = m?.[3];
      if (!m) problem = `has an unreadable owner "${owner}"`;
      else if (kind === 'group') {
        const g = name ? groups.get(name) : undefined;
        if (!g) problem = `is owned by "${owner}", which does not exist`;
        else if (g.archived) problem = `is owned by "${owner}", which has been retired`;
      } else if (kind === 'user') {
        const u = name ? users.get(name) : undefined;
        if (!u?.enabled) problem = `is owned by "${owner}", who is no longer active`;
      }
    }
    if (problem) {
      state.push({ code: 'owner-missing', subject: e.ref, severity: 'warning', detail: `${e.ref} ${problem}.` });
    }
  }

  const snapshots = new Map<string, Snapshot>(
    input.users.map(u => [u.name, { manager: u.manager, department: u.department, title: u.title, enabled: u.enabled }]),
  );
  return { leavers, movers, state, snapshots };
}
