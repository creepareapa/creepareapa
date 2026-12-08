import {
  DiscoveryApi,
  FetchApi,
  createApiRef,
} from '@backstage/frontend-plugin-api';

export type Role = 'member' | 'lead' | 'product-owner';
export type GroupType =
  | 'organization' | 'product-group' | 'product' | 'team' | 'guild' | 'profession' | 'profession-family';

export interface Group {
  name: string;
  type: GroupType;
  displayName?: string;
  description?: string;
  parent?: string;
  archived?: boolean;
}

export interface TeamRequest {
  id: number;
  kind: 'team' | 'profession';
  name: string;
  displayName: string;
  description?: string;
  parent: string;
  proposedLead: string;
  reason?: string;
  requestedBy: string;
  canDecide: boolean;
}

export interface Membership {
  id: number;
  user: string;
  team: string;
  role: Role;
  allocation: number;
  primary: boolean;
  status: 'active' | 'pending';
  requestedBy?: string;
  createdAt?: string;
}

export interface Person {
  displayName: string;
  title?: string;
  department?: string;
}

export interface OrgView {
  me: string;
  admin: boolean;
  groups: Group[];
  memberships: Membership[];
  pending: Membership[];
  teamRequests: TeamRequest[];
  /** Teams whose lead is missing or no longer active in the directory. */
  teamsWithoutLead: string[];
  assignedToMe: { id: number; code: string; subject: string; detail: string; team?: string }[];
  people: Record<string, Person>;
  /** Per group: may the caller manage its members / structure? */
  canManage: Record<string, boolean>;
}

export interface Suggestion {
  team: string;
  displayName: string;
  score: number;
  reasons: string[];
}

export interface ProfessionSuggestion {
  profession: string;
  displayName: string;
  score: number;
  reasons: string[];
}

export interface Suggestions {
  member: boolean;
  pendingTeams?: string[];
  teams: Suggestion[];
  hasProfession: boolean;
  pendingProfession?: string;
  professions: ProfessionSuggestion[];
}

export interface NewTeam {
  name: string;
  displayName: string;
  description?: string;
  parent: string;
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

export interface UserHit {
  name: string;
  displayName: string;
  email?: string;
  title?: string;
  department?: string;
}

export interface DraftGroup {
  name: string;
  type: GroupType;
  displayName: string;
  parent?: string;
  lead?: string;
  include: boolean;
}

export interface Draft {
  groups: DraftGroup[];
  members: { user: string; team: string }[];
  unassigned: string[];
  unclassified: string[];
}

export interface StoredDraft {
  id: number;
  status: 'draft' | 'applied' | 'discarded';
  createdBy: string;
  createdAt?: string;
  draft: Draft;
  problems?: string[];
}

export interface OrgException {
  id: number;
  code: string;
  subject: string;
  team?: string;
  severity: 'info' | 'warning' | 'error';
  detail: string;
  status: 'open' | 'resolved' | 'dismissed';
  firstSeen: string;
  assignedTo?: string;
  assignedToName?: string;
  dismissedReason?: string;
}

export interface Health {
  people: number;
  withTeamPct: number;
  withProfessionPct: number;
  teams: number;
  teamsWithoutLead: number;
  groupsWithoutLead: number;
  professionsWithoutHead: number;
  openExceptions: number;
  bySeverity: { error: number; warning: number; info: number };
  ownership: { total: number; coveragePct: number };
  byGroup: {
    name: string; displayName: string; people: number; withProfession: number;
    teams: number; teamsWithoutLead: number; openExceptions: number;
  }[];
}

export class OrgManagerClient {
  constructor(
    private readonly discovery: DiscoveryApi,
    private readonly fetchApi: FetchApi,
  ) {}

  private async call<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
    const base = await this.discovery.getBaseUrl('org-manager');
    const res = await this.fetchApi.fetch(`${base}${path}`, {
      method: init?.method ?? 'GET',
      headers: init?.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
    if (!res.ok) {
      let message = `${res.status} ${res.statusText}`;
      try {
        message = (await res.json()).error?.message ?? message;
      } catch {
        /* keep status text */
      }
      throw new Error(message);
    }
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  getView = () => this.call<OrgView>('/view');
  getSuggestions = () => this.call<Suggestions>('/suggestions');
  getAudit = (team: string) =>
    this.call<AuditEntry[]>(`/audit?team=${encodeURIComponent(team)}&limit=25`);
  searchUsers = (q: string) => this.call<UserHit[]>(`/users?q=${encodeURIComponent(q)}`);

  createGroup = (g: Group & { lead?: string }) => this.call<void>('/groups', { method: 'POST', body: g });
  updateGroup = (name: string, patch: Partial<Group>) =>
    this.call<void>(`/groups/${name}`, { method: 'PATCH', body: patch });
  deleteGroup = (name: string) => this.call<void>(`/groups/${name}`, { method: 'DELETE' });

  addMember = (m: { user: string; team: string; role?: Role; allocation?: number; primary?: boolean }) =>
    this.call<Membership>('/memberships', { method: 'POST', body: m });
  updateMember = (id: number, patch: { role?: Role; allocation?: number; primary?: boolean }) =>
    this.call<void>(`/memberships/${id}`, { method: 'PATCH', body: patch });
  removeMember = (id: number) => this.call<void>(`/memberships/${id}`, { method: 'DELETE' });
  approve = (id: number) => this.call<void>(`/memberships/${id}/approve`, { method: 'POST' });
  reject = (id: number) => this.call<void>(`/memberships/${id}/reject`, { method: 'POST' });
  getHealth = () => this.call<Health>('/health');
  listExceptions = (status = 'open') => this.call<OrgException[]>(`/exceptions?status=${status}`);
  assignException = (id: number, to: string) =>
    this.call<void>(`/exceptions/${id}/assign`, { method: 'POST', body: { to } });
  dismissException = (id: number, reason: string) =>
    this.call<void>(`/exceptions/${id}/dismiss`, { method: 'POST', body: { reason } });
  resolveException = (id: number) => this.call<void>(`/exceptions/${id}/resolve`, { method: 'POST' });
  runChecks = (opts: { approveLeavers?: boolean } = {}) =>
    this.call<{ leavers: number; leaversBlocked: number; movers: number; found: number; escalated: number }>('/checks/run', {
      method: 'POST',
      body: opts,
    });

  generateDraft = (opts: { minReports?: number; minProfession?: number }) =>
    this.call<StoredDraft>('/bootstrap/drafts', { method: 'POST', body: opts });
  listDrafts = () => this.call<StoredDraft[]>('/bootstrap/drafts');
  getDraft = (id: number) => this.call<StoredDraft>(`/bootstrap/drafts/${id}`);
  saveDraft = (id: number, draft: Draft) => this.call<void>(`/bootstrap/drafts/${id}`, { method: 'PUT', body: draft });
  discardDraft = (id: number) => this.call<void>(`/bootstrap/drafts/${id}`, { method: 'DELETE' });
  applyDraft = (id: number) => this.call<void>(`/bootstrap/drafts/${id}/apply`, { method: 'POST' });

  createTeam = (t: NewTeam & { lead: string; members?: string[] }) =>
    this.call<void>('/teams', { method: 'POST', body: t });
  requestTeam = (t: NewTeam & { proposedLead: string; reason?: string }) =>
    this.call<unknown>('/team-requests', { method: 'POST', body: t });
  requestProfessionGroup = (t: NewTeam & { proposedLead: string; reason?: string }) =>
    this.call<unknown>('/profession-requests', { method: 'POST', body: t });
  approveTeamRequest = (id: number) => this.call<void>(`/team-requests/${id}/approve`, { method: 'POST' });
  rejectTeamRequest = (id: number) => this.call<void>(`/team-requests/${id}/reject`, { method: 'POST' });
  archiveGroup = (name: string) => this.call<void>(`/groups/${name}/archive`, { method: 'POST' });
  requestProfession = (profession: string, user?: string) =>
    this.call<Membership>(`/professions/${profession}/requests`, { method: 'POST', body: user ? { user } : {} });
  moveProfession = (profession: string, user: string) =>
    this.call<void>(`/professions/${profession}/move`, { method: 'POST', body: { user } });
  requestJoin = (team: string, allocation?: number) =>
    this.call<Membership>('/requests', { method: 'POST', body: { team, allocation } });
}

export const orgManagerApiRef = createApiRef<OrgManagerClient>({
  id: 'plugin.org-manager.client',
});
