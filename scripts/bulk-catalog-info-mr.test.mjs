// Run with: node --test scripts/
// Exercises the script against a local mock of the GitLab and Backstage APIs (no real GitLab).
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { buildCatalogInfo, parseArgs, proposeOwner, run } from './bulk-catalog-info-mr.mjs';

test('proposeOwner picks the most common primary team and flags weak guesses', () => {
  const users = new Map([['a@x.com', 'alpha'], ['b@x.com', 'alpha'], ['c@x.com', 'beta']]);
  assert.deepEqual(proposeOwner(['a@x.com', 'A@X.COM', 'c@x.com', 'ghost@x.com'], users), { team: 'alpha', share: 2 / 3, matched: 3, confident: true });
  assert.equal(proposeOwner(['a@x.com', 'c@x.com'], users, 0.6).confident, false);
  assert.equal(proposeOwner(['ghost@x.com'], users), undefined);
});

test('buildCatalogInfo names the owning team as a group ref', () => {
  const y = buildCatalogInfo({ name: 'My Service!', description: 'does "things"', owner: 'alpha' });
  assert.match(y, /name: my-service\n/);
  assert.match(y, /owner: group:default\/alpha/);
  assert.match(y, /description: "does \\"things\\""/);
});

test('parseArgs requires the essentials and rejects unknown flags', () => {
  assert.throws(() => parseArgs([]), /--gitlab-url is required/);
  assert.throws(() => parseArgs(['--nope']), /unknown argument/);
  const o = parseArgs(['--gitlab-url', 'u', '--group', 'g', '--backstage-url', 'b', '--apply']);
  assert.equal(o.apply, true);
});

function mockServers() {
  const writes = [];
  const project = (id, path, extra = {}) => ({ id, path, path_with_namespace: `g/${path}`, default_branch: 'main', description: path, ...extra });
  const projects = [project(1, 'has-file'), project(2, 'clear-owner'), project(3, 'mixed'), project(4, 'unknown'), project(5, 'empty', { default_branch: null })];
  const commits = {
    2: ['a@x.com', 'b@x.com', 'a@x.com'].map(author_email => ({ author_email })),
    3: ['a@x.com', 'c@x.com'].map(author_email => ({ author_email })),
    4: [{ author_email: 'ghost@x.com' }],
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const p = url.pathname;
      if (p === '/api/catalog/entities/by-query') {
        if (req.headers.authorization !== 'Bearer bs-token') return json(401, {});
        const u = (email, team) => ({ spec: { profile: { email } }, metadata: { annotations: { 'orgmanager.io/primary-team': team } } });
        return json(200, { items: [u('a@x.com', 'alpha'), u('b@x.com', 'group:default/alpha'), u('c@x.com', 'beta')], pageInfo: {} });
      }
      if (req.headers['private-token'] !== 'gl-token') return json(401, {});
      if (p === '/api/v4/groups/g/projects') return json(200, url.searchParams.get('page') === '1' ? projects : []);
      let m = /^\/api\/v4\/projects\/(\d+)\/repository\/files\/catalog-info\.yaml$/.exec(p);
      if (m) return m[1] === '1' ? json(200, {}) : json(404, {});
      m = /^\/api\/v4\/projects\/(\d+)\/repository\/commits$/.exec(p);
      if (m && req.method === 'GET') return json(200, url.searchParams.get('page') === '1' ? commits[m[1]] ?? [] : []);
      if (m && req.method === 'POST') { writes.push(['commit', m[1], JSON.parse(body)]); return json(201, {}); }
      m = /^\/api\/v4\/projects\/(\d+)\/merge_requests$/.exec(p);
      if (m) { writes.push(['mr', m[1], JSON.parse(body)]); return json(201, { web_url: `https://gitlab.test/mr/${m[1]}` }); }
      return json(404, {});
    });
  });
  return { server, writes };
}

test('dry run reports proposals and writes nothing; --apply opens one MR per confident project', async () => {
  const { server, writes } = mockServers();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const env = { GITLAB_TOKEN: 'gl-token', BACKSTAGE_TOKEN: 'bs-token' };
  const opts = { gitlabUrl: base, group: 'g', backstageUrl: base, sinceDays: 30, minShare: 0.6, apply: false };
  try {
    const dry = await run(opts, env, () => {});
    assert.equal(writes.length, 0);
    const by = Object.fromEntries(dry.map(r => [r.project, r]));
    assert.equal(by['g/has-file'].status, 'has catalog-info.yaml');
    assert.deepEqual([by['g/clear-owner'].owner, by['g/clear-owner'].status], ['alpha', 'proposed']);
    assert.match(by['g/mixed'].status, /needs a human: best guess/);
    assert.match(by['g/unknown'].status, /needs a human: no recent committer/);
    assert.match(by['g/empty'].status, /empty repository/);

    const applied = await run({ ...opts, apply: true }, env, () => {});
    assert.deepEqual(writes.map(w => w[0]), ['commit', 'mr']);
    assert.match(writes[0][2].actions[0].content, /owner: group:default\/alpha/);
    assert.equal(writes[0][2].branch, 'backstage-catalog-info');
    assert.match(applied.find(r => r.project === 'g/clear-owner').status, /merge request opened: https:\/\/gitlab.test\/mr\/2/);
  } finally {
    server.close();
  }
});
