import { InputError, NotFoundError } from '@backstage/errors';
import { HttpAuthService } from '@backstage/backend-plugin-api';
import express from 'express';
import Router from 'express-promise-router';
import { z } from 'zod';
import type { OrgGroup, UserFacts } from './types';

/**
 * Read-only org API for other applications (`/api/org-manager/v1`).
 *
 * Every response is parsed through a strict schema before it is sent, so an internal field (audit,
 * exceptions, drafts, row ids) cannot leak by accident: adding one makes the response fail loudly.
 * The same schemas generate the OpenAPI document served at `/v1/openapi.json`.
 */

// ---- schemas ---------------------------------------------------------------------------------

const Role = z.enum(['member', 'lead', 'product-owner']);

export const PersonMembership = z.strictObject({
  group: z.string(),
  groupType: z.string(),
  role: Role,
  allocation: z.number(),
  primary: z.boolean(),
});

export const Person = z.strictObject({
  id: z.string().describe('Directory login (the User entity name)'),
  displayName: z.string(),
  email: z.string().optional(),
  title: z.string().optional(),
  department: z.string().optional(),
  enabled: z.boolean().describe('false once the person is disabled in the directory (a leaver)'),
  manager: z.string().optional().describe('Person id of the line manager (from the directory)'),
  primaryTeam: z.string().optional().describe('Home team: drives the org chart'),
  profession: z.string().optional().describe('The one profession this person holds'),
  teams: z.array(PersonMembership).describe('All non-profession memberships, primary first'),
});

export const Group = z.strictObject({
  id: z.string(),
  type: z.string().describe('organization | product-group | product | team | guild | profession | profession-family'),
  displayName: z.string(),
  description: z.string().optional(),
  parent: z.string().optional(),
  archived: z.boolean(),
  path: z.array(z.string()).describe('Ancestors from the root down to the parent'),
  leads: z.array(z.string()).describe('Person ids of the lead(s); the head for a profession'),
  memberCount: z.number().describe('Active members, descendants excluded'),
});

export type TreeNode = { id: string; type: string; displayName: string; children: TreeNode[] };
export const TreeNodeSchema: z.ZodType<TreeNode> = z.lazy(() =>
  z.strictObject({ id: z.string(), type: z.string(), displayName: z.string(), children: z.array(TreeNodeSchema) }),
);

const page = <T extends z.ZodTypeAny>(item: T) =>
  z.strictObject({ items: z.array(item), nextCursor: z.string().optional() });
export const PersonPage = page(Person);
export const GroupPage = page(Group);
export const Tree = z.strictObject({ roots: z.array(TreeNodeSchema) });

// ---- data ------------------------------------------------------------------------------------

export interface Snapshot {
  groups: OrgGroup[];
  /** Active memberships that are live today (pending and ended ones excluded). */
  memberships: { user: string; team: string; role: z.infer<typeof Role>; allocation: number; primary: boolean }[];
  users: UserFacts[];
}

const MAX_LIMIT = 500;

export function paginate<T>(sorted: T[], idOf: (t: T) => string, rawLimit?: string, cursor?: string) {
  const limit = rawLimit === undefined ? 100 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new InputError(`limit must be an integer between 1 and ${MAX_LIMIT}`);
  }
  let after = '';
  if (cursor) {
    try {
      after = Buffer.from(cursor, 'base64url').toString('utf8');
    } catch {
      throw new InputError('invalid cursor');
    }
  }
  const rest = after ? sorted.filter(t => idOf(t) > after) : sorted;
  const items = rest.slice(0, limit);
  const nextCursor = rest.length > limit ? Buffer.from(idOf(items[items.length - 1])).toString('base64url') : undefined;
  return { items, ...(nextCursor ? { nextCursor } : {}) };
}

export type EnabledFilter = 'true' | 'false' | 'any';

export function createQueries(s: Snapshot) {
  const byName = new Map(s.groups.map(g => [g.name, g]));
  const usersByName = new Map(s.users.map(u => [u.name, u]));
  const isProfession = (name: string) => byName.get(name)?.type === 'profession';
  const children = new Map<string, OrgGroup[]>();
  for (const g of s.groups) if (g.parent) children.set(g.parent, [...(children.get(g.parent) ?? []), g]);

  const pathOf = (g: OrgGroup): string[] => {
    const out: string[] = [];
    for (let p = g.parent, guard = 0; p && guard < 50; guard += 1) {
      out.unshift(p);
      p = byName.get(p)?.parent;
    }
    return out;
  };
  const descendantsOf = (name: string): Set<string> => {
    const out = new Set([name]);
    const walk = (n: string) => (children.get(n) ?? []).forEach(c => !out.has(c.name) && (out.add(c.name), walk(c.name)));
    walk(name);
    return out;
  };

  const toPerson = (u: UserFacts) => {
    const mine = s.memberships.filter(m => m.user === u.name);
    const teams = mine
      .filter(m => !isProfession(m.team) && byName.has(m.team))
      .sort((a, b) => Number(b.primary) - Number(a.primary) || a.team.localeCompare(b.team))
      .map(m => ({ group: m.team, groupType: byName.get(m.team)!.type, role: m.role, allocation: m.allocation, primary: m.primary }));
    return Person.parse({
      id: u.name,
      displayName: u.displayName,
      email: u.email,
      title: u.title,
      department: u.department,
      enabled: u.enabled,
      manager: u.manager,
      primaryTeam: teams.find(t => t.primary)?.group,
      profession: mine.find(m => isProfession(m.team))?.team,
      teams,
    });
  };

  const enabledOk = (u: UserFacts, f: EnabledFilter) => f === 'any' || (f === 'true' ? u.enabled : !u.enabled);
  const parseEnabled = (raw?: string): EnabledFilter => {
    if (raw === undefined) return 'true';
    if (raw === 'true' || raw === 'false' || raw === 'any') return raw;
    throw new InputError('enabled must be true, false or any');
  };
  const requireGroup = (name: string, includeArchived: boolean) => {
    const g = byName.get(name);
    if (!g || (g.archived && !includeArchived)) throw new NotFoundError(`No group named ${name}`);
    return g;
  };
  const toGroup = (g: OrgGroup) => {
    const direct = s.memberships.filter(m => m.team === g.name);
    return Group.parse({
      id: g.name,
      type: g.type,
      displayName: g.displayName ?? g.name,
      description: g.description,
      parent: g.parent,
      archived: !!g.archived,
      path: pathOf(g),
      leads: direct.filter(m => m.role !== 'member').map(m => m.user).sort(),
      memberCount: direct.length,
    });
  };

  function people(q: Record<string, string | undefined>) {
    const enabled = parseEnabled(q.enabled);
    const needle = (q.q ?? '').trim().toLowerCase();
    let allowed: Set<string> | undefined;
    if (q.team) {
      const g = requireGroup(q.team, q.includeArchived === 'true');
      const scope = q.includeDescendants === 'false' ? new Set([g.name]) : descendantsOf(g.name);
      allowed = new Set(s.memberships.filter(m => scope.has(m.team)).map(m => m.user));
    }
    if (q.profession) {
      const members = new Set(s.memberships.filter(m => m.team === q.profession).map(m => m.user));
      allowed = allowed ? new Set([...allowed].filter(x => members.has(x))) : members;
    }
    const list = s.users
      .filter(u => enabledOk(u, enabled))
      .filter(u => !allowed || allowed.has(u.name))
      .filter(u => !needle || [u.name, u.displayName, u.email ?? ''].some(x => x.toLowerCase().includes(needle)))
      .sort((a, b) => a.name.localeCompare(b.name));
    const p = paginate(list, u => u.name, q.limit, q.cursor);
    return PersonPage.parse({ ...p, items: p.items.map(toPerson) });
  }

  function person(id: string) {
    const u = usersByName.get(id);
    if (!u) throw new NotFoundError(`No person ${id}`);
    return toPerson(u);
  }

  function groups(q: Record<string, string | undefined>) {
    const includeArchived = q.includeArchived === 'true';
    const list = s.groups
      .filter(g => includeArchived || !g.archived)
      .filter(g => !q.type || g.type === q.type)
      .filter(g => !q.parent || g.parent === q.parent)
      .sort((a, b) => a.name.localeCompare(b.name));
    const p = paginate(list, g => g.name, q.limit, q.cursor);
    return GroupPage.parse({ ...p, items: p.items.map(toGroup) });
  }

  const group = (name: string, includeArchived = false) => toGroup(requireGroup(name, includeArchived));

  function professions(q: Record<string, string | undefined>) {
    return groups({ ...q, type: 'profession' });
  }

  function tree() {
    const node = (g: OrgGroup): TreeNode => ({
      id: g.name,
      type: g.type,
      displayName: g.displayName ?? g.name,
      children: (children.get(g.name) ?? []).filter(c => !c.archived).sort((a, b) => a.name.localeCompare(b.name)).map(node),
    });
    const roots = s.groups.filter(g => !g.parent && !g.archived).sort((a, b) => a.name.localeCompare(b.name));
    return Tree.parse({ roots: roots.map(node) });
  }

  return { people, person, groups, group, professions, tree };
}

export type Queries = ReturnType<typeof createQueries>;

/**
 * Keeps the built answer (snapshot plus its indexes) for `ttlMs`, so a burst of API calls costs one
 * read of groups, memberships and users instead of one each.
 *  - single-flight: callers that arrive while it is being rebuilt share that one rebuild;
 *  - `invalidate()` drops it at once (an org change just committed) and discards any rebuild that
 *    started before the change, so a stale answer is never stored;
 *  - if a rebuild fails, the previous answer is served for up to `10 x ttl` rather than failing every
 *    consumer because of a brief database or catalog hiccup.
 * `ttlMs <= 0` turns caching off (concurrent callers still share one load).
 */
export function createSnapshotCache(
  load: () => Promise<Snapshot>,
  opts: { ttlMs: number; now?: () => number; onStale?: (error: unknown) => void },
) {
  const now = opts.now ?? Date.now;
  let value: { at: number; queries: Queries } | undefined;
  let inflight: Promise<Queries> | undefined;
  let generation = 0;

  async function rebuild(): Promise<Queries> {
    const started = generation;
    try {
      const queries = createQueries(await load());
      if (started === generation && opts.ttlMs > 0) value = { at: now(), queries };
      return queries;
    } catch (error) {
      if (value && now() - value.at < opts.ttlMs * 10) {
        opts.onStale?.(error);
        return value.queries;
      }
      throw error;
    }
  }

  return {
    get(): Promise<Queries> {
      if (value && now() - value.at < opts.ttlMs) return Promise.resolve(value.queries);
      if (!inflight) {
        const p: Promise<Queries> = rebuild().finally(() => {
          if (inflight === p) inflight = undefined;
        });
        inflight = p;
      }
      return inflight;
    },
    invalidate() {
      generation += 1;
      value = undefined;
      inflight = undefined;
    },
  };
}

// ---- OpenAPI ---------------------------------------------------------------------------------

const schemaOf = (z_: z.ZodType) => z.toJSONSchema(z_, { io: 'output', unrepresentable: 'any' });
const pagingParams = [
  { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, default: 100 } },
  { name: 'cursor', in: 'query', schema: { type: 'string' }, description: 'nextCursor from the previous page' },
];
const ok = (name: string) => ({
  '200': { description: 'OK', content: { 'application/json': { schema: { $ref: `#/components/schemas/${name}` } } } },
});
const errors = { '401': { description: 'Missing or invalid credentials' }, '404': { description: 'Not found' } };
const queryParam = (name: string, description: string, schema: object = { type: 'string' }) => ({ name, in: 'query', description, schema });
const pathParam = (name: string) => ({ name, in: 'path', required: true, schema: { type: 'string' } });

export const openApiDocument = {
  openapi: '3.1.0',
  info: {
    title: 'Org data API',
    version: '1.0.0',
    description:
      'Read-only people, team and profession data. Authenticate with a Backstage external-access token ' +
      '(static or Keycloak JWKS) restricted to the org-manager plugin: `Authorization: Bearer <token>`.',
  },
  servers: [{ url: '/api/org-manager/v1' }],
  paths: {
    '/people': {
      get: {
        summary: 'List people (enabled only by default)',
        parameters: [
          ...pagingParams,
          queryParam('team', 'Only members of this group (descendants included)'),
          queryParam('includeDescendants', 'Set false to match only direct members', { type: 'boolean', default: true }),
          queryParam('profession', 'Only people holding this profession'),
          queryParam('enabled', 'true (default), false (leavers) or any', { enum: ['true', 'false', 'any'], default: 'true' }),
          queryParam('q', 'Substring of login, name or e-mail'),
        ],
        responses: { ...ok('PersonPage'), ...errors },
      },
    },
    '/people/{id}': {
      get: { summary: 'One person with all memberships', parameters: [pathParam('id')], responses: { ...ok('Person'), ...errors } },
    },
    '/groups': {
      get: {
        summary: 'List groups',
        parameters: [
          ...pagingParams,
          queryParam('type', 'Group type'),
          queryParam('parent', 'Direct children of this group'),
          queryParam('includeArchived', 'Include retired groups', { type: 'boolean', default: false }),
        ],
        responses: { ...ok('GroupPage'), ...errors },
      },
    },
    '/groups/{name}': {
      get: {
        summary: 'One group with its ancestry and lead(s)',
        parameters: [pathParam('name'), queryParam('includeArchived', 'Return a retired group', { type: 'boolean', default: false })],
        responses: { ...ok('Group'), ...errors },
      },
    },
    '/groups/{name}/members': {
      get: {
        summary: 'People in a group (descendants included)',
        parameters: [pathParam('name'), ...pagingParams, queryParam('enabled', 'true (default), false or any', { enum: ['true', 'false', 'any'] })],
        responses: { ...ok('PersonPage'), ...errors },
      },
    },
    '/professions': { get: { summary: 'List professions with their heads', parameters: pagingParams, responses: { ...ok('GroupPage'), ...errors } } },
    '/tree': { get: { summary: 'The whole hierarchy, archived groups excluded', responses: { ...ok('Tree'), ...errors } } },
  },
  components: {
    schemas: {
      Person: schemaOf(Person),
      PersonMembership: schemaOf(PersonMembership),
      Group: schemaOf(Group),
      PersonPage: schemaOf(PersonPage),
      GroupPage: schemaOf(GroupPage),
      Tree: schemaOf(Tree),
    },
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
  },
  security: [{ bearer: [] }],
};

const firstString = (v: unknown): string | undefined => {
  const first = Array.isArray(v) ? v[0] : v;
  return typeof first === 'string' ? first : undefined;
};

// ---- router ----------------------------------------------------------------------------------

export function createPublicRouter(deps: {
  getQueries: () => Promise<Queries>;
  httpAuth: HttpAuthService;
  /** How long clients may reuse a response; keep it equal to the server-side cache. 0 = no-cache. */
  maxAgeSeconds?: number;
}) {
  const maxAge = deps.maxAgeSeconds ?? 30;
  const router = Router();
  const read = (handler: (req: express.Request, queries: ReturnType<typeof createQueries>) => unknown) =>
    async (req: express.Request, res: express.Response) => {
      // Users (the portal) and services (other apps). Writes are not reachable from here.
      await deps.httpAuth.credentials(req, { allow: ['user', 'service'] });
      req.query = Object.fromEntries(Object.entries(req.query).map(([k, v]) => [k, firstString(v)])) as any;
      res.set('Cache-Control', maxAge > 0 ? `private, max-age=${maxAge}` : 'private, no-cache');
      res.json(handler(req, await deps.getQueries()));
    };

  router.get('/openapi.json', async (req, res) => {
    await deps.httpAuth.credentials(req, { allow: ['user', 'service'] });
    res.json(openApiDocument);
  });
  router.get('/people', read((req, c) => c.people(req.query as any)));
  router.get('/people/:id', read((req, c) => c.person(req.params.id)));
  router.get('/groups', read((req, c) => c.groups(req.query as any)));
  router.get('/groups/:name', read((req, c) => c.group(req.params.name, req.query.includeArchived === 'true')));
  router.get('/groups/:name/members', read((req, c) => c.people({ ...(req.query as any), team: req.params.name })));
  router.get('/professions', read((req, c) => c.professions(req.query as any)));
  router.get('/tree', read((_req, c) => c.tree()));
  return router;
}
