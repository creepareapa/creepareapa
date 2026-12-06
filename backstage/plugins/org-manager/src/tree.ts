import { Group, Membership } from './api';

export interface TreeNode {
  group: Group;
  children: TreeNode[];
  /** Active members of exactly this group. */
  direct: Membership[];
  /** Distinct people in this group and everything beneath it. */
  people: number;
  leads: string[];
}

/** Build the org tree from flat groups + active memberships. Cycle- and orphan-safe. */
export function buildTree(groups: Group[], memberships: Membership[]): TreeNode[] {
  const byParent = new Map<string | undefined, Group[]>();
  const names = new Set(groups.map(g => g.name));
  for (const g of groups) {
    // an orphan (unknown parent) is shown at the root rather than lost
    const key = g.parent && names.has(g.parent) ? g.parent : undefined;
    byParent.set(key, [...(byParent.get(key) ?? []), g]);
  }
  const direct = new Map<string, Membership[]>();
  for (const m of memberships) direct.set(m.team, [...(direct.get(m.team) ?? []), m]);

  const build = (g: Group, seen: Set<string>): { node: TreeNode; users: Set<string> } => {
    const mine = direct.get(g.name) ?? [];
    const users = new Set(mine.map(m => m.user));
    const children: TreeNode[] = [];
    for (const c of (byParent.get(g.name) ?? []).sort((a, b) =>
      (a.displayName ?? a.name).localeCompare(b.displayName ?? b.name),
    )) {
      if (seen.has(c.name)) continue;
      const r = build(c, new Set([...seen, c.name]));
      children.push(r.node);
      r.users.forEach(u => users.add(u));
    }
    return {
      node: {
        group: g,
        children,
        direct: mine,
        people: users.size,
        leads: mine.filter(m => m.role !== 'member').map(m => m.user),
      },
      users,
    };
  };

  return (byParent.get(undefined) ?? []).map(g => build(g, new Set([g.name])).node);
}

export function lineage(groups: Group[], name: string): Group[] {
  const by = new Map(groups.map(g => [g.name, g]));
  const out: Group[] = [];
  const seen = new Set<string>();
  for (let cur = by.get(name); cur && !seen.has(cur.name); cur = cur.parent ? by.get(cur.parent) : undefined) {
    out.unshift(cur);
    seen.add(cur.name);
  }
  return out;
}
