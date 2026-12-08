import { Queries, createPublicRouter, createQueries } from './publicApi';
import { HttpAuthService, PermissionsService, UserInfoService } from '@backstage/backend-plugin-api';
import { InputError, NotAllowedError } from '@backstage/errors';
import { parseEntityRef } from '@backstage/catalog-model';
import express, { Request } from 'express';
import Router from 'express-promise-router';
import { z } from 'zod';
import { OrgService } from './service';
import {
  orgManagerAdminPermission,
  orgManagerApprovePermission,
  orgManagerManageMembersPermission,
  orgManagerManageProfessionPermission,
  orgManagerManageStructurePermission,
  orgRef,
  ORG_REF_ORG,
} from '@internal/backstage-plugin-org-manager-common';
import { requireOrgPermission } from './permissions';
import { GROUP_TYPES, ROLES } from './types';

const name = z.string().min(1).max(63);
const role = z.enum(ROLES as [string, ...string[]]);
const allocation = z.number().int().min(0).max(100);

const schemas = {
  runChecks: z.object({ approveLeavers: z.boolean().optional() }).optional(),
  group: z.object({
    name,
    type: z.enum(GROUP_TYPES as [string, ...string[]]),
    displayName: z.string().max(200).optional(),
    description: z.string().max(2000).optional(),
    parent: name.optional(),
    lead: name.optional(),
  }),
  groupPatch: z.object({
    type: z.enum(GROUP_TYPES as [string, ...string[]]).optional(),
    displayName: z.string().max(200).optional(),
    description: z.string().max(2000).optional(),
    parent: name.optional(),
  }),
  member: z.object({
    user: name,
    team: name,
    role: role.optional(),
    allocation: allocation.optional(),
    primary: z.boolean().optional(),
  }),
  memberPatch: z.object({
    role: role.optional(),
    allocation: allocation.optional(),
    primary: z.boolean().optional(),
  }),
  request: z.object({ team: name, allocation: allocation.optional() }),
  team: z.object({
    name,
    displayName: z.string().min(1).max(200).optional(),
    description: z.string().max(2000).optional(),
    parent: name,
    lead: name,
    members: z.array(name).max(100).optional(),
  }),
  teamRequest: z.object({
    name,
    displayName: z.string().min(1).max(200),
    description: z.string().max(2000).optional(),
    parent: name,
    proposedLead: name,
    reason: z.string().max(2000).optional(),
  }),
  draftOptions: z.object({
    minReports: z.number().int().min(2).max(50).optional(),
    minProfession: z.number().int().min(1).max(500).optional(),
  }),
  draft: z.object({
    groups: z.array(z.object({
      name, type: z.enum(GROUP_TYPES as [string, ...string[]]), displayName: z.string().min(1).max(200),
      parent: name.optional(), lead: name.optional(), include: z.boolean(),
    })).max(2000),
    members: z.array(z.object({ user: name, team: name })).max(20000),
    unassigned: z.array(name).max(20000),
    unclassified: z.array(name).max(20000),
  }),
  issues: z.object({
    issues: z.array(z.object({
      severity: z.enum(['info', 'warning', 'error']), code: z.string().max(80),
      subject: z.string().max(300), message: z.string().max(2000),
    })).max(20000),
  }),
  assign: z.object({ to: name }),
  dismiss: z.object({ reason: z.string().min(1).max(1000) }),
  professionGroupRequest: z.object({
    name,
    displayName: z.string().min(1).max(200),
    description: z.string().max(2000).optional(),
    parent: name,
    proposedLead: name,
    reason: z.string().max(2000).optional(),
  }),
  professionRequest: z.object({ user: name.optional() }),
  move: z.object({ user: name }),
};

function parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body);
  if (!r.success) {
    throw new InputError(
      r.error.issues.map(i => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
    );
  }
  return r.data;
}

function id(req: Request): number {
  const n = Number(req.params.id);
  if (!Number.isInteger(n) || n < 1) throw new InputError('invalid id');
  return n;
}

export function createRouter(deps: {
  service: OrgService;
  httpAuth: HttpAuthService;
  userInfo: UserInfoService;
  permissions: PermissionsService;
  /** Source of the org API's answers; the plugin passes a cached one. Defaults to building it per request. */
  publicQueries?: () => Promise<Queries>;
  publicMaxAgeSeconds?: number;
}) {
  const { service, httpAuth, userInfo, permissions } = deps;
  const router = Router();
  router.use(express.json());

  /** Authenticated end user -> entity name (e.g. "jdoe"). */
  async function actor(req: Request): Promise<string> {
    const credentials = await httpAuth.credentials(req, { allow: ['user'] });
    const { userEntityRef } = await userInfo.getUserInfo(credentials);
    return parseEntityRef(userEntityRef).name;
  }

  /**
   * Every mutation that is not self-service goes through the permission policy first. The service
   * then re-checks the same rules inline, so the policy can narrow access but never widen it.
   */
  async function guard(
    req: Request,
    permission: Parameters<typeof requireOrgPermission>[2],
    ref: string,
  ) {
    const credentials = await httpAuth.credentials(req, { allow: ['user'] });
    await requireOrgPermission(permissions, credentials, permission, ref);
  }
  /** Structure changes under `parent`; the organisation itself needs an admin. */
  const guardStructure = (req: Request, parent?: string) =>
    parent
      ? guard(req, orgManagerManageStructurePermission, parent)
      : guard(req, orgManagerAdminPermission, ORG_REF_ORG);
  const guardAdmin = (req: Request) => guard(req, orgManagerAdminPermission, ORG_REF_ORG);
  async function guardMembers(req: Request, team: string, user: string) {
    const { type } = await service.groupInfo(team);
    await guard(
      req,
      type === 'profession' ? orgManagerManageProfessionPermission : orgManagerManageMembersPermission,
      orgRef(team, user),
    );
  }

  // Stable read-only API for other applications; separate from the UI routes below.
  router.use(
    '/v1',
    createPublicRouter({
      getQueries: deps.publicQueries ?? (async () => createQueries(await service.publicSnapshot())),
      httpAuth,
      maxAgeSeconds: deps.publicMaxAgeSeconds,
    }),
  );

  // Read-only; also called by the catalog composer with a service token.
  router.get('/structure', async (req, res) => {
    await httpAuth.credentials(req, { allow: ['user', 'service'] });
    res.json(await service.getComposerStructure());
  });

  router.get('/view', async (req, res) => res.json(await service.getView(await actor(req))));
  router.get('/suggestions', async (req, res) =>
    res.json(await service.suggestions(await actor(req))),
  );
  router.get('/users', async (req, res) => {
    await actor(req);
    res.json(await service.searchUsers(String(req.query.q ?? '')));
  });
  router.get('/audit', async (req, res) => {
    await actor(req);
    res.json(
      await service.audit({
        team: req.query.team ? String(req.query.team) : undefined,
        user: req.query.user ? String(req.query.user) : undefined,
        limit: Math.min(Number(req.query.limit ?? 100) || 100, 500),
      }),
    );
  });

  router.post('/groups', async (req, res) => {
    {
      const g = parse(schemas.group, req.body);
      if (g.parent) await guard(req, orgManagerManageStructurePermission, g.parent);
    }
    await service.createGroup(await actor(req), parse(schemas.group, req.body) as any);
    res.status(201).end();
  });
  router.patch('/groups/:name', async (req, res) => {
    await guardStructure(req, (await service.groupInfo(req.params.name)).parent);
    await service.updateGroup(
      await actor(req),
      req.params.name,
      parse(schemas.groupPatch, req.body) as any,
    );
    res.status(204).end();
  });
  router.delete('/groups/:name', async (req, res) => {
    await guardStructure(req, (await service.groupInfo(req.params.name)).parent);
    await service.deleteGroup(await actor(req), req.params.name);
    res.status(204).end();
  });

  router.post('/memberships', async (req, res) => {
    {
      const m = parse(schemas.member, req.body);
      await guardMembers(req, m.team, m.user);
    }
    const m = await service.addMember(await actor(req), parse(schemas.member, req.body) as any);
    res.status(201).json(m);
  });
  router.patch('/memberships/:id', async (req, res) => {
    {
      const t = await service.membershipTarget(id(req));
      await guardMembers(req, t.team, t.user);
    }
    await service.updateMember(
      await actor(req),
      id(req),
      parse(schemas.memberPatch, req.body) as any,
    );
    res.status(204).end();
  });
  router.delete('/memberships/:id', async (req, res) => {
    {
      const t = await service.membershipTarget(id(req));
      if (t.user !== (await actor(req))) await guardMembers(req, t.team, t.user); // leaving is self-service
    }
    await service.removeMember(await actor(req), id(req));
    res.status(204).end();
  });
  router.post('/memberships/:id/approve', async (req, res) => {
    await guard(req, orgManagerApprovePermission, (await service.membershipTarget(id(req))).team);
    await service.approve(await actor(req), id(req));
    res.status(204).end();
  });
  router.post('/memberships/:id/reject', async (req, res) => {
    {
      const t = await service.membershipTarget(id(req));
      const me = await actor(req);
      if (t.user !== me && t.requestedBy !== me) await guard(req, orgManagerApprovePermission, t.team); // withdrawing is self-service
    }
    await service.reject(await actor(req), id(req));
    res.status(204).end();
  });
  router.post('/requests', async (req, res) => {
    const b = parse(schemas.request, req.body);
    res.status(201).json(await service.requestJoin(await actor(req), b.team, b.allocation));
  });

  // The catalog composer reports what it found after every sync (service token only).
  router.post('/internal/issues', async (req, res) => {
    // Only the catalog plugin itself: an external token that is merely allowed to use this plugin
    // (e.g. a read-only API consumer) must not be able to write findings.
    const caller = await httpAuth.credentials(req, { allow: ['service'] });
    if (caller.principal.subject !== 'plugin:catalog') {
      throw new NotAllowedError('Only the catalog plugin may report issues');
    }
    await service.ingestIssues(parse(schemas.issues, req.body).issues);
    res.status(204).end();
  });
  router.get('/health', async (req, res) => {
    await actor(req);
    res.json(await service.getHealth());
  });
  router.get('/exceptions', async (req, res) => {
    res.json(await service.listExceptions(await actor(req), {
      status: typeof req.query.status === 'string' ? req.query.status : undefined,
      code: typeof req.query.code === 'string' ? req.query.code : undefined,
    }));
  });
  router.post('/exceptions/:id/assign', async (req, res) => {
    await service.assignException(await actor(req), id(req), parse(schemas.assign, req.body).to);
    res.status(204).end();
  });
  router.post('/exceptions/:id/dismiss', async (req, res) => {
    await service.dismissException(await actor(req), id(req), parse(schemas.dismiss, req.body).reason);
    res.status(204).end();
  });
  router.post('/exceptions/:id/resolve', async (req, res) => {
    await service.resolveException(await actor(req), id(req));
    res.status(204).end();
  });
  router.post('/checks/run', async (req, res) => {
    await guardAdmin(req);
    const body = parse(schemas.runChecks, req.body) ?? {};
    res.json(await service.runChecksNow(await actor(req), body));
  });

  router.post('/bootstrap/drafts', async (req, res) => {
    await guardAdmin(req);
    res.status(201).json(await service.generateDraft(await actor(req), parse(schemas.draftOptions, req.body ?? {})));
  });
  router.get('/bootstrap/drafts', async (req, res) => {
    await guardAdmin(req);
    res.json(await service.listDrafts(await actor(req)));
  });
  router.get('/bootstrap/drafts/:id', async (req, res) => {
    await guardAdmin(req);
    res.json(await service.getDraft(await actor(req), id(req)));
  });
  router.put('/bootstrap/drafts/:id', async (req, res) => {
    await guardAdmin(req);
    await service.updateDraft(await actor(req), id(req), parse(schemas.draft, req.body) as any);
    res.status(204).end();
  });
  router.delete('/bootstrap/drafts/:id', async (req, res) => {
    await guardAdmin(req);
    await service.discardDraft(await actor(req), id(req));
    res.status(204).end();
  });
  router.post('/bootstrap/drafts/:id/apply', async (req, res) => {
    await guardAdmin(req);
    await service.applyDraft(await actor(req), id(req));
    res.status(204).end();
  });

  router.post('/teams', async (req, res) => {
    await guardStructure(req, parse(schemas.team, req.body).parent);
    await service.createTeam(await actor(req), parse(schemas.team, req.body));
    res.status(201).end();
  });
  router.post('/team-requests', async (req, res) => {
    res.status(201).json(await service.requestTeam(await actor(req), parse(schemas.teamRequest, req.body)));
  });
  router.post('/profession-requests', async (req, res) => {
    res.status(201).json(await service.requestProfessionGroup(await actor(req), parse(schemas.professionGroupRequest, req.body)));
  });
  router.post('/team-requests/:id/approve', async (req, res) => {
    {
      const t = await service.requestTarget(id(req));
      if (t.kind === 'profession') await guardAdmin(req);
      else await guard(req, orgManagerManageStructurePermission, t.parent);
    }
    await service.approveTeamRequest(await actor(req), id(req));
    res.status(204).end();
  });
  router.post('/team-requests/:id/reject', async (req, res) => {
    await service.rejectTeamRequest(await actor(req), id(req));
    res.status(204).end();
  });
  router.post('/groups/:name/archive', async (req, res) => {
    await guardStructure(req, (await service.groupInfo(req.params.name)).parent);
    await service.archiveGroup(await actor(req), req.params.name);
    res.status(204).end();
  });
  router.post('/professions/:name/requests', async (req, res) => {
    const b = parse(schemas.professionRequest, req.body ?? {});
    res.status(201).json(await service.requestProfession(await actor(req), req.params.name, b.user));
  });
  router.post('/professions/:name/move', async (req, res) => {
    await guard(req, orgManagerManageProfessionPermission, orgRef(req.params.name, parse(schemas.move, req.body).user));
    await service.moveProfession(await actor(req), parse(schemas.move, req.body).user, req.params.name);
    res.status(204).end();
  });

  return router;
}
