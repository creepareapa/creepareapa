import { Knex } from 'knex';
import type { Draft } from './bootstrap';
import type { ExceptionRow, Found, Plan } from './exceptions';
import type { Snapshot } from './checks';
import { AuditEntry, GroupRequest, Membership, OrgGroup } from './types';

const bool = (v: unknown) => v === true || v === 1 || v === '1';
const iso = (v: unknown): string | undefined =>
  v === null || v === undefined ? undefined : new Date(v as string).toISOString();

function toGroup(r: any): OrgGroup {
  return {
    name: r.name,
    type: r.type,
    ...(r.display_name ? { displayName: r.display_name } : {}),
    ...(r.description ? { description: r.description } : {}),
    ...(r.parent ? { parent: r.parent } : {}),
    ...(bool(r.archived) ? { archived: true } : {}),
  };
}

function toRequest(r: any): GroupRequest {
  return {
    id: r.id,
    kind: r.kind ?? 'team',
    name: r.name,
    displayName: r.display_name,
    ...(r.description ? { description: r.description } : {}),
    parent: r.parent,
    proposedLead: r.proposed_lead,
    ...(r.reason ? { reason: r.reason } : {}),
    requestedBy: r.requested_by,
    status: r.status,
    ...(r.decided_by ? { decidedBy: r.decided_by } : {}),
    createdAt: iso(r.created_at),
  };
}

function toException(r: any): ExceptionRow {
  return {
    id: r.id,
    code: r.code,
    subject: r.subject,
    ...(r.team ? { team: r.team } : {}),
    severity: r.severity,
    detail: r.detail,
    source: r.source,
    status: r.status,
    firstSeen: iso(r.first_seen)!,
    lastSeen: iso(r.last_seen)!,
    ...(r.assigned_to ? { assignedTo: r.assigned_to } : {}),
    ...(r.dismissed_reason ? { dismissedReason: r.dismissed_reason } : {}),
    ...(r.resolved_at ? { resolvedAt: iso(r.resolved_at) } : {}),
  };
}

export interface StoredDraft {
  id: number;
  status: 'draft' | 'applied' | 'discarded';
  createdBy: string;
  createdAt?: string;
  updatedAt?: string;
  draft: Draft;
}

function toDraft(r: any): StoredDraft {
  return {
    id: r.id,
    status: r.status,
    createdBy: r.created_by,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
    draft: JSON.parse(r.payload),
  };
}

function toMembership(r: any): Membership {
  return {
    id: r.id,
    user: r.user,
    team: r.team,
    role: r.role,
    allocation: r.allocation,
    primary: bool(r.is_primary),
    status: r.status,
    ...(r.start_date ? { startDate: r.start_date } : {}),
    ...(r.end_date ? { endDate: r.end_date } : {}),
    ...(r.requested_by ? { requestedBy: r.requested_by } : {}),
    ...(r.created_by ? { createdBy: r.created_by } : {}),
    createdAt: iso(r.created_at),
  };
}

/** True when a membership currently counts (not ended, not in the future). */
export function isLive(m: Membership, now = new Date()): boolean {
  if (m.startDate && new Date(m.startDate) > now) return false;
  if (m.endDate && new Date(m.endDate) <= now) return false;
  return true;
}

export class OrgStore {
  constructor(private readonly db: Knex | Knex.Transaction) {}

  /** Run `fn` with a store bound to one transaction. */
  async transaction<T>(fn: (store: OrgStore) => Promise<T>): Promise<T> {
    const db = this.db as Knex;
    return db.transaction(trx => fn(new OrgStore(trx)));
  }

  async countGroups(): Promise<number> {
    const [{ n }] = await this.db('groups').count({ n: '*' });
    return Number(n);
  }

  async listGroups(): Promise<OrgGroup[]> {
    return (await this.db('groups').orderBy('name')).map(toGroup);
  }

  async getGroup(name: string): Promise<OrgGroup | undefined> {
    const r = await this.db('groups').where({ name }).first();
    return r ? toGroup(r) : undefined;
  }

  async insertGroup(g: OrgGroup): Promise<void> {
    await this.db('groups').insert({
      name: g.name,
      type: g.type,
      display_name: g.displayName ?? null,
      description: g.description ?? null,
      parent: g.parent ?? null,
    });
  }

  async updateGroup(name: string, patch: Partial<Omit<OrgGroup, 'name'>>) {
    const row: Record<string, unknown> = { updated_at: this.db.fn.now() };
    if ('type' in patch) row.type = patch.type;
    if ('displayName' in patch) row.display_name = patch.displayName ?? null;
    if ('description' in patch) row.description = patch.description ?? null;
    if ('parent' in patch) row.parent = patch.parent ?? null;
    if ('archived' in patch) row.archived = patch.archived ?? false;
    await this.db('groups').where({ name }).update(row);
  }

  async insertGroupRequest(r: Omit<GroupRequest, 'id' | 'status' | 'createdAt'>): Promise<GroupRequest> {
    const [row] = await this.db('group_requests')
      .insert({
        kind: r.kind,
        name: r.name,
        display_name: r.displayName,
        description: r.description ?? null,
        parent: r.parent,
        proposed_lead: r.proposedLead,
        reason: r.reason ?? null,
        requested_by: r.requestedBy,
      })
      .returning('id');
    const id = typeof row === 'object' ? (row as any).id : row;
    return (await this.getGroupRequest(id))!;
  }

  async getGroupRequest(id: number): Promise<GroupRequest | undefined> {
    const r = await this.db('group_requests').where({ id }).first();
    return r ? toRequest(r) : undefined;
  }

  async listPendingGroupRequests(): Promise<GroupRequest[]> {
    return (await this.db('group_requests').where({ status: 'pending' }).orderBy('id')).map(toRequest);
  }

  async decideGroupRequest(id: number, status: 'approved' | 'rejected', decidedBy: string) {
    await this.db('group_requests').where({ id }).update({ status, decided_by: decidedBy });
  }

  // ---- bootstrap drafts ----------------------------------------------------

  async insertDraft(draft: Draft, createdBy: string): Promise<StoredDraft> {
    const [row] = await this.db('drafts')
      .insert({ payload: JSON.stringify(draft), created_by: createdBy })
      .returning('id');
    const id = typeof row === 'object' ? (row as any).id : row;
    return (await this.getDraft(id))!;
  }

  async getDraft(id: number): Promise<StoredDraft | undefined> {
    const r = await this.db('drafts').where({ id }).first();
    return r ? toDraft(r) : undefined;
  }

  async listDrafts(): Promise<StoredDraft[]> {
    return (await this.db('drafts').orderBy('id', 'desc').limit(20)).map(toDraft);
  }

  async updateDraft(id: number, patch: { draft?: Draft; status?: StoredDraft['status'] }) {
    await this.db('drafts').where({ id }).update({
      ...(patch.draft ? { payload: JSON.stringify(patch.draft) } : {}),
      ...(patch.status ? { status: patch.status } : {}),
      updated_at: this.db.fn.now(),
    });
  }

  // ---- exceptions and snapshots -----------------------------------------------

  async listExceptions(opts: { status?: string; code?: string; source?: string } = {}): Promise<ExceptionRow[]> {
    const q = this.db('exceptions').orderBy('id');
    if (opts.status) q.where({ status: opts.status });
    if (opts.code) q.where({ code: opts.code });
    if (opts.source) q.where({ source: opts.source });
    return (await q).map(toException);
  }

  async getException(id: number): Promise<ExceptionRow | undefined> {
    const r = await this.db('exceptions').where({ id }).first();
    return r ? toException(r) : undefined;
  }

  async updateException(
    id: number,
    patch: { status?: ExceptionRow['status']; assignedTo?: string | null; dismissedReason?: string | null },
  ) {
    await this.db('exceptions').where({ id }).update({
      ...(patch.status ? { status: patch.status, resolved_at: patch.status === 'resolved' ? this.db.fn.now() : null } : {}),
      ...('assignedTo' in patch ? { assigned_to: patch.assignedTo } : {}),
      ...('dismissedReason' in patch ? { dismissed_reason: patch.dismissedReason } : {}),
    });
  }

  /** Apply a reconcile/raise plan. `source` stamps new rows. */
  async applyPlan(plan: Plan, source: ExceptionRow['source']): Promise<void> {
    const cols = (f: Found) => ({
      team: f.team ?? null, severity: f.severity, detail: f.detail, last_seen: this.db.fn.now(),
    });
    for (const f of plan.insert) {
      await this.db('exceptions').insert({
        code: f.code, subject: f.subject, source, assigned_to: f.assignTo ?? null, ...cols(f),
      });
    }
    for (const t of plan.touch) await this.db('exceptions').where({ id: t.id }).update(cols(t.found));
    for (const t of plan.reopen) {
      await this.db('exceptions').where({ id: t.id }).update({
        ...cols(t.found), status: 'open', resolved_at: null, dismissed_reason: null,
        first_seen: this.db.fn.now(), assigned_to: t.found.assignTo ?? null,
      });
    }
    for (const id of plan.resolve) {
      await this.db('exceptions').where({ id }).update({ status: 'resolved', resolved_at: this.db.fn.now() });
    }
  }

  async listSnapshots(): Promise<Map<string, Snapshot>> {
    const rows = await this.db('user_snapshot');
    return new Map(rows.map((r: any) => [r.user, {
      ...(r.manager ? { manager: r.manager } : {}),
      ...(r.department ? { department: r.department } : {}),
      ...(r.title ? { title: r.title } : {}),
      enabled: bool(r.enabled),
    }]));
  }

  async replaceSnapshots(snaps: Map<string, Snapshot>) {
    await this.db('user_snapshot').delete();
    const rows = [...snaps].map(([user, s]) => ({
      user, manager: s.manager ?? null, department: s.department ?? null, title: s.title ?? null, enabled: s.enabled,
    }));
    for (let i = 0; i < rows.length; i += 200) await this.db('user_snapshot').insert(rows.slice(i, i + 200));
  }

  async deleteGroup(name: string): Promise<void> {
    await this.db('groups').where({ name }).delete();
  }

  /** Memberships that have not ended (active and pending). */
  async listOpenMemberships(): Promise<Membership[]> {
    const rows = await this.db('memberships').whereNull('end_date').orderBy('id');
    return rows.map(toMembership);
  }

  async getMembership(id: number): Promise<Membership | undefined> {
    const r = await this.db('memberships').where({ id }).first();
    return r ? toMembership(r) : undefined;
  }

  async insertMembership(
    m: Omit<Membership, 'id' | 'createdAt'>,
  ): Promise<Membership> {
    const [row] = await this.db('memberships')
      .insert({
        user: m.user,
        team: m.team,
        role: m.role,
        allocation: m.allocation,
        is_primary: m.primary,
        status: m.status,
        start_date: m.startDate ?? null,
        end_date: m.endDate ?? null,
        requested_by: m.requestedBy ?? null,
        created_by: m.createdBy ?? null,
      })
      .returning('id');
    const id = typeof row === 'object' ? (row as any).id : row;
    return (await this.getMembership(id))!;
  }

  async updateMembership(id: number, patch: Partial<Membership>): Promise<void> {
    const row: Record<string, unknown> = {};
    if (patch.role !== undefined) row.role = patch.role;
    if (patch.allocation !== undefined) row.allocation = patch.allocation;
    if (patch.primary !== undefined) row.is_primary = patch.primary;
    if (patch.status !== undefined) row.status = patch.status;
    if (patch.endDate !== undefined) row.end_date = patch.endDate;
    await this.db('memberships').where({ id }).update(row);
  }

  async clearPrimary(user: string, exceptId?: number): Promise<void> {
    const q = this.db('memberships').where({ user, is_primary: true }).whereNull('end_date');
    if (exceptId !== undefined) q.whereNot({ id: exceptId });
    await q.update({ is_primary: false });
  }

  async audit(e: {
    actor: string;
    action: string;
    subject: string;
    team?: string;
    details?: unknown;
  }): Promise<void> {
    await this.db('audit_log').insert({
      actor: e.actor,
      action: e.action,
      subject: e.subject,
      team: e.team ?? null,
      details: e.details === undefined ? null : JSON.stringify(e.details),
    });
  }

  async listAudit(opts: { team?: string; user?: string; limit?: number }): Promise<AuditEntry[]> {
    const q = this.db('audit_log').orderBy('id', 'desc').limit(opts.limit ?? 100);
    if (opts.team) q.where(b => b.where({ team: opts.team }).orWhere({ subject: opts.team }));
    if (opts.user) q.where(b => b.where({ subject: opts.user }).orWhere({ actor: opts.user }));
    return (await q).map((r: any) => ({
      id: r.id,
      at: iso(r.at)!,
      actor: r.actor,
      action: r.action,
      subject: r.subject,
      ...(r.team ? { team: r.team } : {}),
      ...(r.details ? { details: JSON.parse(r.details) } : {}),
    }));
  }
}
