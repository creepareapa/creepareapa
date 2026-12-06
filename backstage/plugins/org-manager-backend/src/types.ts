import type {
  MemberRole,
  OrgGroup,
  OrgGroupType,
} from '@internal/backstage-plugin-catalog-backend-module-org-composer';

export type { MemberRole, OrgGroup, OrgGroupType };

export const GROUP_TYPES: OrgGroupType[] = [
  'organization',
  'product-group',
  'product',
  'team',
  'guild',
];
export const ROLES: MemberRole[] = ['member', 'lead', 'product-owner'];

export type MembershipStatus = 'active' | 'pending';

/** A membership row as stored, including workflow state. */
export interface Membership {
  id: number;
  user: string;
  team: string;
  role: MemberRole;
  allocation: number;
  primary: boolean;
  status: MembershipStatus;
  startDate?: string;
  endDate?: string;
  requestedBy?: string;
  createdBy?: string;
  createdAt?: string;
}

/** Directory facts about a person, read from the catalog (originally from AD). */
export interface UserFacts {
  name: string;
  displayName: string;
  email?: string;
  title?: string;
  department?: string;
  /** Entity name of the person's line manager. */
  manager?: string;
  enabled: boolean;
}

export interface Actor {
  /** User entity name, e.g. "jdoe". */
  name: string;
}

export interface AuditEntry {
  id: number;
  at: string;
  actor: string;
  action: string;
  subject: string;
  team?: string;
  details?: unknown;
}
