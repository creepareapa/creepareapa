import { normalizeTitle } from './suggestions';
import { OrgGroupType, UserFacts } from './types';

/** One proposed group. Humans can rename, retype, re-parent, pick a lead or exclude it. */
export interface DraftGroup {
  name: string;
  type: OrgGroupType;
  displayName: string;
  parent?: string;
  /** Proposed lead (head, for a profession). Required before a group can be applied. */
  lead?: string;
  include: boolean;
}

export interface DraftMember {
  user: string;
  team: string;
}

export interface Draft {
  groups: DraftGroup[];
  /** Plain members of teams and professions; leads are carried by the group itself. */
  members: DraftMember[];
  /** Enabled people the proposal could not place in a team. */
  unassigned: string[];
  /** Enabled people with no profession proposal (job title shared by too few). */
  unclassified: string[];
}

export interface DraftOptions {
  /** A manager needs at least this many direct reports to be proposed as a team lead. */
  minReports?: number;
  /** A profession is proposed when at least this many people share a normalised title. */
  minProfession?: number;
  /** The organisation to hang product groups under, when one already exists. */
  existingRoot?: string;
  rootDisplayName?: string;
  /** People who already have a live team / profession: left alone. */
  placed?: Set<string>;
  professed?: Set<string>;
  /** Names already in use: proposals avoid them. */
  taken?: Set<string>;
}

export const slug = (s: string): string =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 56) || 'group';

/**
 * Propose a draft structure from the directory's manager graph, and nothing else:
 *   - a manager with >= minReports reports becomes a team (manager leads, reports are members)
 *   - the manager of such team leads becomes a product, and products group into product groups by department
 *   - shared normalised job titles become professions (heads are left for people to choose)
 * Pure, so it can be tested and re-run; the result is only ever a starting point for review.
 */
export function proposeDraft(users: UserFacts[], opts: DraftOptions = {}): Draft {
  const minReports = opts.minReports ?? 4;
  const minProfession = opts.minProfession ?? 2;
  const placed = opts.placed ?? new Set<string>();
  const professed = opts.professed ?? new Set<string>();
  const taken = new Set(opts.taken ?? []);
  const claim = (base: string): string => {
    let n = base;
    for (let i = 2; taken.has(n); i += 1) n = `${base.slice(0, 60)}-${i}`;
    taken.add(n);
    return n;
  };

  const byName = new Map(users.map(u => [u.name, u]));
  const enabled = users.filter(u => u.enabled);
  const groups: DraftGroup[] = [];
  const members: DraftMember[] = [];

  // ---- organisation ------------------------------------------------------------------
  let root = opts.existingRoot;
  if (!root) {
    const tops = enabled
      .filter(u => !u.manager || !byName.get(u.manager)?.enabled)
      .map(u => ({ u, n: enabled.filter(r => r.manager === u.name).length }))
      .sort((a, b) => b.n - a.n || a.u.name.localeCompare(b.u.name));
    root = claim('organisation');
    groups.push({
      name: root, type: 'organization', displayName: opts.rootDisplayName ?? 'Organisation',
      ...(tops[0] ? { lead: tops[0].u.name } : {}), include: true,
    });
  }

  // ---- teams ----------------------------------------------------------------------------
  const reportsOf = new Map<string, UserFacts[]>();
  for (const u of enabled) {
    if (!u.manager || placed.has(u.name)) continue;
    if (!byName.get(u.manager)?.enabled) continue;
    reportsOf.set(u.manager, [...(reportsOf.get(u.manager) ?? []), u]);
  }
  const teamLeads = [...reportsOf]
    .filter(([, r]) => r.length >= minReports)
    .map(([m]) => byName.get(m)!)
    .sort((a, b) => a.displayName.localeCompare(b.displayName));

  // products: the manager above each team lead (or the lead itself when there is none);
  // product groups: the department of that manager
  const productOf = new Map<string, DraftGroup>();
  const groupOfDept = new Map<string, DraftGroup>();
  const placedInDraft = new Set<string>();
  for (const lead of teamLeads) {
    const director = (lead.manager && byName.get(lead.manager)?.enabled ? byName.get(lead.manager) : undefined) ?? lead;
    let product = productOf.get(director.name);
    if (!product) {
      const dept = director.department ?? lead.department ?? 'General';
      let pg = groupOfDept.get(dept);
      if (!pg) {
        pg = {
          name: claim(`${slug(dept)}-group`), type: 'product-group', displayName: `${dept} group`,
          parent: root, include: true,
        };
        groupOfDept.set(dept, pg);
        groups.push(pg);
      }
      product = {
        name: claim(slug(`${director.displayName}-area`)), type: 'product',
        displayName: `${director.displayName}'s area`, parent: pg.name, lead: director.name, include: true,
      };
      productOf.set(director.name, product);
      groups.push(product);
      // a product group's lead is the most senior person seen above its products
      if (!pg.lead) pg.lead = director.manager && byName.get(director.manager)?.enabled ? director.manager : director.name;
    }
    const team: DraftGroup = {
      name: claim(slug(`${lead.displayName}-team`)), type: 'team', displayName: `${lead.displayName}'s team`,
      parent: product.name, lead: lead.name, include: true,
    };
    groups.push(team);
    placedInDraft.add(lead.name);
    for (const r of reportsOf.get(lead.name)!) {
      members.push({ user: r.name, team: team.name });
      placedInDraft.add(r.name);
    }
  }
  // a lead who has no team yet and is not the head of any group above stays unassigned
  const unassigned = enabled.filter(u => !placed.has(u.name) && !placedInDraft.has(u.name)).map(u => u.name);

  // ---- professions -------------------------------------------------------------------------
  const byTitle = new Map<string, UserFacts[]>();
  for (const u of enabled) {
    const t = normalizeTitle(u.title);
    if (!t || professed.has(u.name)) continue;
    byTitle.set(t, [...(byTitle.get(t) ?? []), u]);
  }
  const unclassified: string[] = [];
  for (const [title, people] of [...byTitle].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))) {
    if (people.length < minProfession) {
      unclassified.push(...people.map(p => p.name));
      continue;
    }
    const g: DraftGroup = {
      name: claim(slug(title)), type: 'profession', parent: root,
      displayName: title.replace(/\b\w/g, c => c.toUpperCase()), include: true,
    };
    groups.push(g);
    for (const p of people) members.push({ user: p.name, team: g.name });
  }
  for (const u of enabled) {
    if (!normalizeTitle(u.title) && !professed.has(u.name)) unclassified.push(u.name);
  }
  return { groups, members, unassigned, unclassified };
}

/** What stops a draft from being applied: every included group needs a lead, and parents must be included too. */
export function draftProblems(draft: Draft, existing: Set<string>): string[] {
  const out: string[] = [];
  const included = new Set(draft.groups.filter(g => g.include).map(g => g.name));
  for (const g of draft.groups.filter(x => x.include)) {
    if (!g.lead) out.push(`"${g.displayName}" has no ${g.type === 'profession' ? 'head' : 'lead'} yet`);
    if (g.parent && !included.has(g.parent) && !existing.has(g.parent)) {
      out.push(`"${g.displayName}" sits under a group that is excluded or missing`);
    }
    if (existing.has(g.name)) out.push(`"${g.name}" already exists`);
  }
  // one profession per person, so nobody can head two
  const heads = new Map<string, string>();
  for (const g of draft.groups.filter(x => x.include && x.type === 'profession' && x.lead)) {
    const other = heads.get(g.lead!);
    if (other) out.push(`${g.lead} cannot head both "${other}" and "${g.displayName}": one profession per person`);
    else heads.set(g.lead!, g.displayName);
  }
  return out;
}
