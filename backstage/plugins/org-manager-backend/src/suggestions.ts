import { Membership, OrgGroup, UserFacts } from './types';

export interface TeamSuggestion {
  team: string;
  displayName: string;
  score: number;
  reasons: string[];
}

/**
 * Rank teams a person is likely to belong to, using only directory facts:
 *   1. the team their manager is on          (strongest signal)
 *   2. teams with many people from their department
 *   3. teams with others holding the same job title
 * Teams the person already belongs to or has requested are excluded.
 */
export function suggestTeams(input: {
  user: UserFacts;
  users: UserFacts[];
  groups: OrgGroup[];
  /** Active and pending, not ended. */
  memberships: Membership[];
  limit?: number;
}): TeamSuggestion[] {
  const { user, users, groups, memberships } = input;
  const byName = new Map(users.map(u => [u.name, u]));
  const teams = groups.filter(g => g.type === 'team' && !g.archived);
  const mine = new Set(memberships.filter(m => m.user === user.name).map(m => m.team));

  const members = new Map<string, UserFacts[]>();
  for (const m of memberships) {
    if (m.status !== 'active') continue;
    const u = byName.get(m.user);
    if (!u?.enabled) continue;
    members.set(m.team, [...(members.get(m.team) ?? []), u]);
  }

  const manager = user.manager ? byName.get(user.manager) : undefined;
  const managerMemberships = manager
    ? memberships.filter(m => m.user === manager.name && m.status === 'active')
    : [];

  const out: TeamSuggestion[] = [];
  for (const t of teams) {
    if (mine.has(t.name)) continue;
    let score = 0;
    const reasons: string[] = [];

    const mm = managerMemberships.find(m => m.team === t.name);
    if (manager && mm) {
      score += mm.role === 'lead' ? 120 : 100;
      reasons.push(
        mm.role === 'lead'
          ? `${manager.displayName}, your manager, leads this team`
          : `${manager.displayName}, your manager, is on this team`,
      );
    }

    const people = members.get(t.name) ?? [];
    const sameDept = user.department
      ? people.filter(p => p.department === user.department).length
      : 0;
    if (sameDept > 0) {
      score += Math.min(40, sameDept * 5);
      reasons.push(`${sameDept} colleague${sameDept === 1 ? '' : 's'} from ${user.department}`);
    }
    const sameTitle = user.title ? people.filter(p => p.title === user.title).length : 0;
    if (sameTitle > 0) {
      score += Math.min(20, sameTitle * 4);
      reasons.push(`${sameTitle} other${sameTitle === 1 ? '' : 's'} titled "${user.title}"`);
    }

    if (score > 0) {
      out.push({ team: t.name, displayName: t.displayName ?? t.name, score, reasons });
    }
  }
  out.sort((a, b) => b.score - a.score || a.team.localeCompare(b.team));
  return out.slice(0, input.limit ?? 5);
}

/**
 * Reduce a job title to its discipline so "Senior Software Engineer" and
 * "Software Engineer" compare equal. Seniority words are stripped from the front.
 */
export function normalizeTitle(title: string | undefined): string {
  let t = (title ?? '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  const seniority = /^(jr|junior|sr|senior|staff|principal|associate|distinguished|intermediate)\s+/;
  while (seniority.test(t)) t = t.replace(seniority, '');
  return t;
}

export interface ProfessionSuggestion {
  profession: string;
  displayName: string;
  score: number;
  reasons: string[];
}

/**
 * Rank professions for someone who has none, from what the data already says:
 *   1. their normalised job title equals the profession's name
 *   2. other people with the same normalised title already hold it
 *   3. people on their own teams hold it
 */
export function suggestProfessions(input: {
  user: UserFacts;
  users: UserFacts[];
  groups: OrgGroup[];
  /** Open memberships (active and pending). */
  memberships: Membership[];
  limit?: number;
}): ProfessionSuggestion[] {
  const { user, users, groups, memberships } = input;
  const professions = groups.filter(g => g.type === 'profession' && !g.archived);
  const type = new Map(groups.map(g => [g.name, g.type]));
  const isProf = (team: string) => type.get(team) === 'profession';
  const byName = new Map(users.map(u => [u.name, u]));

  // someone already holding or awaiting a profession needs no suggestion
  if (memberships.some(m => m.user === user.name && isProf(m.team))) return [];

  const profOf = new Map<string, string>();
  for (const m of memberships) {
    if (m.status === 'active' && isProf(m.team)) profOf.set(m.user, m.team);
  }
  const myTitle = normalizeTitle(user.title);
  const myTeams = new Set(
    memberships.filter(m => m.user === user.name && m.status === 'active' && !isProf(m.team)).map(m => m.team),
  );
  const teammates = new Set(
    memberships.filter(m => myTeams.has(m.team) && m.status === 'active' && m.user !== user.name).map(m => m.user),
  );

  const out: ProfessionSuggestion[] = [];
  for (const p of professions) {
    let score = 0;
    const reasons: string[] = [];
    const display = p.displayName ?? p.name;

    if (myTitle && normalizeTitle(display) === myTitle) {
      score += 100;
      reasons.push(`Your job title is "${user.title}"`);
    }
    const sameTitle = [...profOf].filter(
      ([u, prof]) => prof === p.name && byName.get(u)?.enabled && normalizeTitle(byName.get(u)?.title) === myTitle,
    ).length;
    if (myTitle && sameTitle > 0) {
      score += Math.min(60, sameTitle * 10);
      reasons.push(`${sameTitle} other${sameTitle === 1 ? '' : 's'} titled "${user.title}" ${sameTitle === 1 ? 'is' : 'are'} ${display}`);
    }
    const mates = [...teammates].filter(u => profOf.get(u) === p.name).length;
    if (mates > 0) {
      score += Math.min(30, mates * 5);
      reasons.push(`${mates} teammate${mates === 1 ? '' : 's'} ${mates === 1 ? 'is' : 'are'} ${display}`);
    }
    if (score > 0) out.push({ profession: p.name, displayName: display, score, reasons });
  }
  out.sort((a, b) => b.score - a.score || a.profession.localeCompare(b.profession));
  return out.slice(0, input.limit ?? 3);
}
