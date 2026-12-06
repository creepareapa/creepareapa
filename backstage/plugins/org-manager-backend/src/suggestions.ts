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
  const teams = groups.filter(g => g.type === 'team');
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
