import {
  Entity,
  GroupEntity,
  UserEntity,
  stringifyEntityRef,
} from '@backstage/catalog-model';
import {
  MemberRole,
  ORG_ANNOTATIONS as A,
  OrgGroup,
  OrgIssue,
  OrgMembership,
  OrgStructure,
} from './types';

const LDAP_DN_ANNOTATION = 'backstage.io/ldap-dn';

export interface ComposeInput {
  /** Users as produced by the LDAP read (facts only). */
  users: UserEntity[];
  structure: OrgStructure;
  now?: Date;
}

export interface ComposeResult {
  entities: Entity[];
  issues: OrgIssue[];
}

const norm = (s: string) => s.trim().toLowerCase();

function isActive(m: OrgMembership, now: Date): boolean {
  if (m.startDate && new Date(m.startDate) > now) return false;
  if (m.endDate && new Date(m.endDate) <= now) return false;
  return true;
}

/**
 * Merge directory facts with human-declared structure into the final User and
 * Group entities. Pure function: all I/O happens in the provider.
 *
 * Invalid structure never breaks the catalog: bad references are dropped from
 * the emitted entities and reported as issues instead.
 */
export function composeOrg(input: ComposeInput): ComposeResult {
  const now = input.now ?? new Date();
  const issues: OrgIssue[] = [];
  const issue = (
    severity: OrgIssue['severity'],
    code: string,
    subject: string,
    message: string,
  ) => issues.push({ severity, code, subject, message });

  // ---- groups -----------------------------------------------------------
  const groups = new Map<string, OrgGroup>();
  for (const g of input.structure.groups) {
    if (groups.has(g.name)) {
      issue('error', 'duplicate-group', `group:default/${g.name}`,
        `Group "${g.name}" is defined more than once; the first definition wins.`);
      continue;
    }
    groups.set(g.name, g);
  }

  const parentOf = new Map<string, string | undefined>();
  for (const g of groups.values()) {
    let parent = g.parent;
    if (parent !== undefined && !groups.has(parent)) {
      issue('error', 'unknown-parent', `group:default/${g.name}`,
        `Group "${g.name}" has unknown parent "${parent}"; emitted without a parent.`);
      parent = undefined;
    }
    parentOf.set(g.name, parent);
  }
  // Break cycles: any group whose ancestor chain revisits itself loses its parent.
  for (const g of groups.values()) {
    const seen = new Set<string>([g.name]);
    let cur = parentOf.get(g.name);
    while (cur !== undefined) {
      if (seen.has(cur)) {
        issue('error', 'parent-cycle', `group:default/${g.name}`,
          `Group "${g.name}" is part of a parent cycle; emitted without a parent.`);
        parentOf.set(g.name, undefined);
        break;
      }
      seen.add(cur);
      cur = parentOf.get(cur);
    }
  }

  const children = new Map<string, string[]>();
  for (const [name, parent] of parentOf) {
    if (parent) children.set(parent, [...(children.get(parent) ?? []), name]);
  }

  // ---- users ------------------------------------------------------------
  const usersByName = new Map(input.users.map(u => [u.metadata.name, u]));
  const userByDn = new Map<string, UserEntity>();
  for (const u of input.users) {
    const dn = u.metadata.annotations?.[LDAP_DN_ANNOTATION];
    if (dn) userByDn.set(norm(dn), u);
  }
  const enabled = (u: UserEntity) =>
    u.metadata.annotations?.[A.adEnabled] !== 'false';

  // ---- memberships ------------------------------------------------------
  const byUser = new Map<string, OrgMembership[]>();
  const profByUser = new Map<string, OrgMembership[]>();
  const isProfession = (name: string) => groups.get(name)?.type === 'profession';
  const hasProfessions = [...groups.values()].some(g => g.type === 'profession');
  const leadsByTeam = new Map<string, string[]>();
  for (const m of input.structure.memberships) {
    const user = usersByName.get(m.user);
    if (!user) {
      issue('error', 'membership-unknown-user', `user:default/${m.user}`,
        `Membership of "${m.user}" in "${m.team}" refers to a user not in the directory.`);
      continue;
    }
    if (!groups.has(m.team)) {
      issue('error', 'membership-unknown-team', `user:default/${m.user}`,
        `Membership of "${m.user}" refers to unknown team "${m.team}".`);
      continue;
    }
    if (!isActive(m, now)) continue;
    if (!enabled(user)) {
      issue('warning', 'leaver-membership', `user:default/${m.user}`,
        `"${m.user}" is disabled in the directory but still a member of "${m.team}".`);
      continue;
    }
    const bucket = isProfession(m.team) ? profByUser : byUser;
    bucket.set(m.user, [...(bucket.get(m.user) ?? []), m]);
    if (m.role === 'lead') {
      leadsByTeam.set(m.team, [...(leadsByTeam.get(m.team) ?? []), m.user]);
    }
  }

  const resolveManager = (u: UserEntity): string | undefined => {
    const dn = u.metadata.annotations?.[A.managerDn];
    if (!dn) return undefined;
    const mgr = userByDn.get(norm(dn));
    if (!mgr) {
      issue('warning', 'manager-unresolved', stringifyEntityRef(u),
        `Manager DN "${dn}" of "${u.metadata.name}" was not found among directory users.`);
      return undefined;
    }
    return stringifyEntityRef(mgr);
  };

  const userEntities: UserEntity[] = input.users.map(u => {
    const ms = byUser.get(u.metadata.name) ?? [];
    const profs = profByUser.get(u.metadata.name) ?? [];
    const annotations: Record<string, string> = { ...u.metadata.annotations };
    delete annotations[A.managerDn];
    const manager = resolveManager(u);
    if (manager) annotations[A.manager] = manager;

    if (enabled(u)) {
      const primaries = ms.filter(m => m.primary);
      if (ms.length > 0 && primaries.length === 0) {
        issue('warning', 'no-primary-team', stringifyEntityRef(u),
          `"${u.metadata.name}" has memberships but none is marked primary.`);
      } else if (ms.length === 0) {
        issue('warning', 'no-team', stringifyEntityRef(u),
          `"${u.metadata.name}" is enabled in the directory but belongs to no team.`);
      }
      if (primaries.length > 1) {
        issue('error', 'multiple-primary-teams', stringifyEntityRef(u),
          `"${u.metadata.name}" has ${primaries.length} primary memberships; expected one.`);
      }
      const total = ms.reduce((s, m) => s + m.allocation, 0);
      if (ms.length > 0 && (total < 90 || total > 110)) {
        issue('warning', 'allocation-out-of-range', stringifyEntityRef(u),
          `"${u.metadata.name}" allocations sum to ${total}% across ${ms.length} team(s).`);
      }
      if (profs.length > 1) {
        issue('error', 'multiple-professions', stringifyEntityRef(u),
          `"${u.metadata.name}" is in ${profs.length} professions (${profs.map(p => p.team).join(', ')}); expected one.`);
      } else if (profs.length === 0 && hasProfessions) {
        issue('warning', 'no-profession', stringifyEntityRef(u),
          `"${u.metadata.name}" is enabled in the directory but has no profession.`);
      }
      if (profs[0]) annotations[A.profession] = profs[0].team;
      const primary = primaries[0];
      if (primary) annotations[A.primaryTeam] = primary.team;
      if (ms.length > 0) {
        annotations[A.memberships] = JSON.stringify(
          ms.map(m => ({
            team: m.team,
            role: m.role as MemberRole,
            allocation: m.allocation,
            primary: m.primary,
          })),
        );
      }
    }

    return {
      ...u,
      metadata: { ...u.metadata, annotations },
      spec: { ...u.spec, memberOf: [...ms, ...profs].map(m => m.team) },
    };
  });

  const groupEntities: GroupEntity[] = [...groups.values()].map(g => {
    const leads = (leadsByTeam.get(g.name) ?? []).map(n =>
      stringifyEntityRef(usersByName.get(n)!),
    );
    if (g.type === 'team' && !g.archived && leads.length === 0) {
      issue('warning', 'team-no-lead', `group:default/${g.name}`,
        `Team "${g.name}" has no lead.`);
    }
    if ((g.type === 'product' || g.type === 'product-group') && !g.archived && leads.length === 0) {
      issue('warning', 'group-no-lead', `group:default/${g.name}`,
        `${g.type === 'product' ? 'Product' : 'Product group'} "${g.name}" has no lead.`);
    }
    if (g.type === 'profession' && !g.archived && leads.length === 0) {
      issue('warning', 'profession-no-head', `group:default/${g.name}`,
        `Profession "${g.name}" has no head.`);
    }
    const parent = parentOf.get(g.name);
    const annotations: Record<string, string> = {};
    if (leads.length) annotations[A.leads] = leads.join(',');
    if (g.archived) annotations[A.archived] = 'true';
    return {
      apiVersion: 'backstage.io/v1alpha1',
      kind: 'Group',
      metadata: {
        name: g.name,
        ...(g.description ? { description: g.description } : {}),
        annotations,
      },
      spec: {
        type: g.type,
        profile: { displayName: g.displayName ?? g.name },
        ...(parent ? { parent } : {}),
        children: children.get(g.name) ?? [],
      },
    };
  });

  return { entities: [...groupEntities, ...userEntities], issues };
}
