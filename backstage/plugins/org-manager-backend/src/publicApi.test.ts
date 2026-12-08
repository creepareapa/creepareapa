import { AuthenticationError } from '@backstage/errors';
import express from 'express';
import { AddressInfo } from 'node:net';
import { z } from 'zod';
import { Snapshot, createPublicRouter, createQueries, createSnapshotCache, openApiDocument, paginate } from './publicApi';

const g = (name: string, type: string, parent?: string, extra = {}) => ({ name, type, parent, displayName: name.toUpperCase(), ...extra }) as any;
const u = (name: string, extra = {}) => ({ name, displayName: `Person ${name}`, email: `${name}@x.test`, title: 'Engineer', department: 'Eng', manager: 'a', enabled: true, ...extra });
const m = (user: string, team: string, role = 'member', allocation = 100, primary = true) => ({ user, team, role, allocation, primary }) as any;

const snapshot: Snapshot = {
  groups: [
    g('org', 'organization'), g('pg', 'product-group', 'org'), g('prod', 'product', 'pg'),
    g('t1', 'team', 'prod'), g('t2', 'team', 'prod'), g('old', 'team', 'prod', { archived: true }),
    g('dev', 'profession', 'org'),
  ],
  users: [u('a'), u('b'), u('c', { enabled: false }), u('d')],
  memberships: [
    m('a', 't1', 'lead', 70), m('a', 't2', 'member', 30, false), m('a', 'dev', 'lead', 0, false),
    m('b', 't1'), m('b', 'dev', 'member', 0, false), m('c', 't2'),
  ],
};
const q = createQueries(snapshot);

describe('queries', () => {
  it('describes a person with every team, the primary first, and one profession', () => {
    const p = q.person('a');
    expect(p.primaryTeam).toBe('t1');
    expect(p.profession).toBe('dev');
    expect(p.teams.map(t => [t.group, t.allocation, t.primary])).toEqual([['t1', 70, true], ['t2', 30, false]]);
  });
  it('hides leavers unless asked, and includes descendants of a group', () => {
    expect(q.people({}).items.map(p => p.id)).toEqual(['a', 'b', 'd']);
    expect(q.people({ enabled: 'false' }).items.map(p => p.id)).toEqual(['c']);
    expect(q.people({ enabled: 'any' }).items).toHaveLength(4);
    expect(q.people({ team: 'pg' }).items.map(p => p.id)).toEqual(['a', 'b']);
    expect(q.people({ team: 'prod', includeDescendants: 'false' }).items).toEqual([]);
    expect(q.people({ profession: 'dev', team: 't1' }).items.map(p => p.id)).toEqual(['a', 'b']);
    expect(q.people({ q: 'PERSON D' }).items.map(p => p.id)).toEqual(['d']);
  });
  it('gives groups an ancestry, leads and a member count; archived are hidden by default', () => {
    expect(q.group('t1')).toMatchObject({ path: ['org', 'pg', 'prod'], leads: ['a'], memberCount: 2, archived: false });
    expect(q.group('dev').leads).toEqual(['a']);
    expect(q.groups({}).items.map(x => x.id)).not.toContain('old');
    expect(q.groups({ includeArchived: 'true' }).items.map(x => x.id)).toContain('old');
    expect(() => q.group('old')).toThrow(/No group/);
    expect(q.group('old', true).archived).toBe(true);
    expect(q.professions({}).items.map(x => x.id)).toEqual(['dev']);
    expect(q.groups({ parent: 'prod' }).items.map(x => x.id)).toEqual(['t1', 't2']);
  });
  it('builds the tree without archived groups', () => {
    const org = q.tree().roots[0];
    expect(org.children.map(c => c.id)).toEqual(['dev', 'pg']);
    const prod = org.children[1].children[0];
    expect(prod.children.map(c => c.id)).toEqual(['t1', 't2']);
  });
  it('unknown ids are 404s, bad filters are 400s', () => {
    expect(() => q.person('nobody')).toThrow(/No person/);
    expect(() => q.people({ enabled: 'maybe' })).toThrow(/enabled/);
    expect(() => q.people({ team: 'nope' })).toThrow(/No group/);
  });
});

describe('paginate', () => {
  const items = ['a', 'b', 'c', 'd', 'e'];
  it('pages with an opaque cursor and stops at the end', () => {
    const p1 = paginate(items, x => x, '2');
    expect(p1.items).toEqual(['a', 'b']);
    const p2 = paginate(items, x => x, '2', p1.nextCursor);
    expect(p2.items).toEqual(['c', 'd']);
    const p3 = paginate(items, x => x, '2', p2.nextCursor);
    expect(p3.items).toEqual(['e']);
    expect(p3.nextCursor).toBeUndefined();
  });
  it('rejects silly limits', () => {
    for (const l of ['0', '501', 'x', '1.5']) expect(() => paginate(items, x => x, l)).toThrow(/limit/);
  });
});

describe('field allow-list', () => {
  it('never exposes ids, audit, exception, draft or request data', () => {
    const text = JSON.stringify([q.people({ enabled: 'any' }), q.groups({}), q.tree()]);
    for (const banned of ['audit', 'exception', 'draft', 'requestedBy', 'createdBy', 'status', 'startDate', 'endDate', 'allocationSum']) {
      expect(text).not.toContain(banned);
    }
  });
});

describe('http', () => {
  let base: string;
  let close: () => void;
  beforeAll(async () => {
    const httpAuth: any = {
      credentials: async (req: express.Request) => {
        const h = req.headers.authorization;
        if (h === 'Bearer user') return { principal: { type: 'user' } };
        if (h === 'Bearer svc') return { principal: { type: 'service' } };
        throw new AuthenticationError('Missing credentials');
      },
    };
    const app = express();
    app.use('/v1', createPublicRouter({ getQueries: async () => createQueries(snapshot), httpAuth }));
    app.use((err: any, _req: any, res: express.Response, _next: any) => {
      const status = { AuthenticationError: 401, NotFoundError: 404, InputError: 400 }[err.name as string] ?? 500;
      res.status(status).json({ error: err.message });
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(r => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    close = () => server.close();
  });
  afterAll(() => close());
  const get = (path: string, token = 'svc') => fetch(base + path, { headers: token ? { authorization: `Bearer ${token}` } : {} });

  it('rejects callers without credentials and accepts users and services', async () => {
    expect((await get('/people', '')).status).toBe(401);
    expect((await get('/people', 'user')).status).toBe(200);
    expect((await get('/people', 'svc')).status).toBe(200);
  });
  it('maps errors to 400 and 404', async () => {
    expect((await get('/people/nobody')).status).toBe(404);
    expect((await get('/people?limit=0')).status).toBe(400);
    expect((await get('/groups/old')).status).toBe(404);
    expect((await get('/groups/old?includeArchived=true')).status).toBe(200);
  });
  it('has no write routes', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const r = await fetch(`${base}/groups`, { method, headers: { authorization: 'Bearer svc' } });
      expect(r.status).toBe(404);
    }
  });

  // Contract: every documented path answers 200, and the body validates against the schema
  // that is published in the OpenAPI document (not the internal zod object).
  it('every documented path matches its published schema', async () => {
    const schemas = openApiDocument.components.schemas as Record<string, any>;
    const resolve = (ref: string) => z.fromJSONSchema(schemas[ref.split('/').pop()!]);
    const sample: Record<string, string> = { '{id}': 'a', '{name}': 't1' };
    const paths = Object.entries(openApiDocument.paths);
    expect(paths.length).toBeGreaterThanOrEqual(7);
    for (const [path, ops] of paths) {
      const url = Object.entries(sample).reduce((p, [k, v]) => p.replace(k, v), path);
      const res = await get(url);
      expect([path, res.status]).toEqual([path, 200]);
      const ref = (ops as any).get.responses['200'].content['application/json'].schema.$ref;
      resolve(ref).parse(await res.json());
    }
    const spec = await (await get('/openapi.json')).json();
    expect(spec.openapi).toBe('3.1.0');
  });
});

describe('snapshot cache', () => {
  const setup = (ttlMs = 30_000) => {
    let clock = 1_000_000;
    let fail = false;
    let calls = 0;
    const stale: unknown[] = [];
    const cache = createSnapshotCache(
      async () => {
        calls += 1;
        if (fail) throw new Error('database down');
        return snapshot;
      },
      { ttlMs, now: () => clock, onStale: e => stale.push(e) },
    );
    return { cache, calls: () => calls, stale, advance: (ms: number) => { clock += ms; }, failing: (f: boolean) => { fail = f; } };
  };

  it('answers repeat calls within the TTL from memory, and reloads after it', async () => {
    const c = setup();
    const a = await c.cache.get();
    expect(await c.cache.get()).toBe(a);
    c.advance(29_999);
    expect(await c.cache.get()).toBe(a);
    expect(c.calls()).toBe(1);
    c.advance(2);
    expect(await c.cache.get()).not.toBe(a);
    expect(c.calls()).toBe(2);
  });

  it('shares one load between callers that arrive while it is running', async () => {
    const c = setup();
    const results = await Promise.all(Array.from({ length: 10 }, () => c.cache.get()));
    expect(new Set(results).size).toBe(1);
    expect(c.calls()).toBe(1);
  });

  it('invalidate() forces the next call to reload', async () => {
    const c = setup();
    const a = await c.cache.get();
    c.cache.invalidate();
    expect(await c.cache.get()).not.toBe(a);
    expect(c.calls()).toBe(2);
  });

  it('does not store an answer whose load started before an invalidate', async () => {
    let release!: () => void;
    let calls = 0;
    const gate = new Promise<void>(r => { release = r; });
    const cache = createSnapshotCache(
      async () => { calls += 1; if (calls === 1) await gate; return snapshot; },
      { ttlMs: 30_000 },
    );
    const slow = cache.get(); // starts load #1, which predates the change
    cache.invalidate(); // an org change commits meanwhile
    const fresh = await cache.get(); // load #2
    release();
    await slow;
    expect(calls).toBe(2);
    expect(await cache.get()).toBe(fresh); // #1's older answer did not overwrite #2's
    expect(calls).toBe(2);
  });

  it('serves the previous answer if a reload fails, for up to 10 x TTL, then fails', async () => {
    const c = setup(1_000);
    const a = await c.cache.get();
    c.failing(true);
    c.advance(1_500);
    expect(await c.cache.get()).toBe(a);
    expect(c.stale).toHaveLength(1);
    c.advance(9_000); // past 10 x ttl since the answer was built
    await expect(c.cache.get()).rejects.toThrow('database down');
  });

  it('fails straight away when there is nothing to fall back on', async () => {
    const c = setup();
    c.failing(true);
    await expect(c.cache.get()).rejects.toThrow('database down');
  });

  it('with a TTL of 0 every call loads (nothing is kept)', async () => {
    const c = setup(0);
    await c.cache.get();
    await c.cache.get();
    expect(c.calls()).toBe(2);
  });
});
