/** Group types used by the org model. Hierarchy: organization > product-group > product > team. */
export type OrgGroupType =
  | 'organization'
  | 'product-group'
  | 'product'
  | 'team'
  | 'guild'
  /** Cross-cutting discipline (Software Engineer, DevOps, ...); one per person, decided by its head. */
  | 'profession'
  | 'profession-family';

export type MemberRole = 'member' | 'lead' | 'product-owner';

/** A node in the human-declared org structure. */
export interface OrgGroup {
  name: string;
  type: OrgGroupType;
  displayName?: string;
  description?: string;
  /** Name of the parent group, absent only for the root. */
  parent?: string;
  /** Retired: kept for history and ownership refs, no members, hidden from pickers. */
  archived?: boolean;
}

/** A person's membership of a group. A person may have many; one is primary. */
export interface OrgMembership {
  /** Backstage User entity name (the AD login, e.g. sAMAccountName / uid). */
  user: string;
  /** Group name. */
  team: string;
  role: MemberRole;
  /** Percentage of the person's time, 0-100. */
  allocation: number;
  /** The person's home team; drives the org chart. Exactly one per person. */
  primary: boolean;
  /** ISO dates; membership is active when start <= now < end. */
  startDate?: string;
  endDate?: string;
}

export interface OrgStructure {
  groups: OrgGroup[];
  memberships: OrgMembership[];
}

/** Where structure + memberships come from (seed file now, org-manager DB later). */
export interface OrgStructureSource {
  read(): Promise<OrgStructure>;
}

export type IssueSeverity = 'error' | 'warning';

/** A data-quality finding. Surfaced on the health page; never silently "fixed". */
export interface OrgIssue {
  severity: IssueSeverity;
  code: string;
  /** Entity ref or name the issue is about. */
  subject: string;
  message: string;
}

/** Annotations the composer reads/writes on entities. */
export const ORG_ANNOTATIONS = {
  title: 'orgmanager.io/title',
  department: 'orgmanager.io/department',
  /** Raw manager DN as read from the directory (input to composition). */
  managerDn: 'orgmanager.io/manager-dn',
  /** Resolved manager, as a user entity ref. */
  manager: 'orgmanager.io/manager',
  /** "true" | "false" - whether the account is enabled in the directory. */
  adEnabled: 'orgmanager.io/ad-enabled',
  primaryTeam: 'orgmanager.io/primary-team',
  /** Name of the person's profession group. */
  profession: 'orgmanager.io/profession',
  archived: 'orgmanager.io/archived',
  /** JSON: [{team, role, allocation, primary}] of active memberships. */
  memberships: 'orgmanager.io/memberships',
  /** Comma separated user refs of a team's leads. */
  leads: 'orgmanager.io/leads',
} as const;

/** Where the composer reports what it found after each sync (the org-manager health data). */
export interface OrgIssueSink {
  publish(issues: OrgIssue[]): Promise<void>;
}
