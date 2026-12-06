#!/usr/bin/env node
// Propose (and optionally open) merge requests that add a catalog-info.yaml to GitLab projects that
// lack one. The owner is the primary team most common among recent committers, matched by e-mail
// against the Backstage catalog. Dry run by default: nothing is written unless --apply is given.
//
//   GITLAB_TOKEN=... BACKSTAGE_TOKEN=... node scripts/bulk-catalog-info-mr.mjs \
//     --gitlab-url https://gitlab.example.com --group my-group \
//     --backstage-url https://backstage.example.com [--since-days 180] [--min-share 0.5] [--apply]
//
// BACKSTAGE_TOKEN is a Backstage external-access (static) token allowed to read the catalog.
// NOTE: written without access to a real GitLab; covered by scripts/bulk-catalog-info-mr.test.mjs
// against a mock server only. Run it as a dry run first.

const PRIMARY_TEAM = 'orgmanager.io/primary-team';
const BRANCH = 'backstage-catalog-info';

export function parseArgs(argv) {
  const o = { sinceDays: 180, minShare: 0.5, apply: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--gitlab-url') o.gitlabUrl = next();
    else if (a === '--group') o.group = next();
    else if (a === '--backstage-url') o.backstageUrl = next();
    else if (a === '--since-days') o.sinceDays = Number(next());
    else if (a === '--min-share') o.minShare = Number(next());
    else if (a === '--apply') o.apply = true;
    else throw new Error(`unknown argument ${a}`);
  }
  for (const k of ['gitlabUrl', 'group', 'backstageUrl']) {
    if (!o[k]) throw new Error(`--${k.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)} is required`);
  }
  return o;
}

/** "group:default/x" or "x" -> "x" */
const teamName = ref => String(ref).split('/').pop();

/**
 * Most common primary team among commit authors, weighted by commit count.
 * Returns undefined when nobody can be matched, and `confident: false` when the winner holds less
 * than `minShare` of the matched commits (a human should decide).
 */
export function proposeOwner(authorEmails, usersByEmail, minShare = 0.5) {
  const tally = new Map();
  let matched = 0;
  for (const raw of authorEmails) {
    const team = usersByEmail.get(String(raw).toLowerCase());
    if (!team) continue;
    tally.set(team, (tally.get(team) ?? 0) + 1);
    matched += 1;
  }
  if (matched === 0) return undefined;
  const [team, n] = [...tally].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
  return { team, share: n / matched, matched, confident: n / matched >= minShare };
}

const slug = s => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63);

export function buildCatalogInfo({ name, description, owner }) {
  const q = v => JSON.stringify(v ?? '');
  return [
    'apiVersion: backstage.io/v1alpha1',
    'kind: Component',
    'metadata:',
    `  name: ${slug(name)}`,
    `  description: ${q(description || name)}`,
    'spec:',
    '  type: service',
    '  lifecycle: production',
    `  owner: group:default/${owner}`,
    '',
  ].join('\n');
}

async function getJson(url, headers) {
  const res = await fetch(url, { headers });
  if (!res.ok && res.status !== 404) throw new Error(`GET ${url} -> ${res.status}`);
  return res.status === 404 ? undefined : { body: await res.json(), headers: res.headers };
}

async function* paged(url, headers) {
  for (let page = 1; ; page += 1) {
    const r = await getJson(`${url}${url.includes('?') ? '&' : '?'}per_page=100&page=${page}`, headers);
    if (!r || r.body.length === 0) return;
    yield* r.body;
    if (r.body.length < 100) return;
  }
}

/** Backstage users -> Map(lowercase email -> primary team name) */
export async function loadUsers(backstageUrl, token) {
  const headers = { Authorization: `Bearer ${token}` };
  const map = new Map();
  let cursor;
  do {
    const url = `${backstageUrl}/api/catalog/entities/by-query?filter=kind=user&limit=200&fields=spec.profile.email,metadata.annotations${cursor ? `&cursor=${cursor}` : ''}`;
    const r = await getJson(url, headers);
    if (!r) break;
    for (const e of r.body.items) {
      const email = e.spec?.profile?.email;
      const team = e.metadata?.annotations?.[PRIMARY_TEAM];
      if (email && team) map.set(email.toLowerCase(), teamName(team));
    }
    cursor = r.body.pageInfo?.nextCursor;
  } while (cursor);
  return map;
}

export async function run(opts, env = process.env, log = console.log) {
  const gl = `${opts.gitlabUrl.replace(/\/$/, '')}/api/v4`;
  const glHeaders = { 'PRIVATE-TOKEN': env.GITLAB_TOKEN ?? '' };
  const users = await loadUsers(opts.backstageUrl.replace(/\/$/, ''), env.BACKSTAGE_TOKEN ?? '');
  log(`Loaded ${users.size} people with a primary team from Backstage.`);
  const since = new Date(Date.now() - opts.sinceDays * 86_400_000).toISOString();
  const results = [];
  const group = encodeURIComponent(opts.group);
  for await (const p of paged(`${gl}/groups/${group}/projects?include_subgroups=true&archived=false`, glHeaders)) {
    const branch = p.default_branch;
    if (!branch) { results.push({ project: p.path_with_namespace, status: 'skipped: empty repository' }); continue; }
    const file = await getJson(`${gl}/projects/${p.id}/repository/files/catalog-info.yaml?ref=${encodeURIComponent(branch)}`, glHeaders);
    if (file) { results.push({ project: p.path_with_namespace, status: 'has catalog-info.yaml' }); continue; }
    const emails = [];
    for await (const c of paged(`${gl}/projects/${p.id}/repository/commits?since=${encodeURIComponent(since)}`, glHeaders)) {
      emails.push(c.author_email);
    }
    const owner = proposeOwner(emails, users, opts.minShare);
    if (!owner) { results.push({ project: p.path_with_namespace, status: 'needs a human: no recent committer is in the org data' }); continue; }
    if (!owner.confident) {
      results.push({ project: p.path_with_namespace, status: `needs a human: best guess ${owner.team} holds only ${Math.round(owner.share * 100)}%` });
      continue;
    }
    const entry = { project: p.path_with_namespace, owner: owner.team, share: owner.share, status: 'proposed' };
    if (opts.apply) {
      const content = buildCatalogInfo({ name: p.path, description: p.description, owner: owner.team });
      const commit = await fetch(`${gl}/projects/${p.id}/repository/commits`, {
        method: 'POST',
        headers: { ...glHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          branch: BRANCH, start_branch: branch, commit_message: 'Add catalog-info.yaml (owner proposed from recent committers)',
          actions: [{ action: 'create', file_path: 'catalog-info.yaml', content }],
        }),
      });
      if (!commit.ok) {
        entry.status = `skipped: could not commit (${commit.status}; branch ${BRANCH} may already exist)`;
      } else {
        const mr = await fetch(`${gl}/projects/${p.id}/merge_requests`, {
          method: 'POST',
          headers: { ...glHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            source_branch: BRANCH, target_branch: branch, remove_source_branch: true,
            title: 'Add catalog-info.yaml',
            description: `Registers this repository in Backstage. Proposed owner: **${owner.team}** (${Math.round(owner.share * 100)}% of ${owner.matched} recent commits by people on that team). Change \`spec.owner\` if that is wrong.`,
          }),
        });
        entry.status = mr.ok ? `merge request opened: ${(await mr.json()).web_url}` : `skipped: merge request failed (${mr.status})`;
      }
    }
    results.push(entry);
  }
  for (const r of results) log(`${r.project.padEnd(48)} ${r.owner ? `${r.owner.padEnd(32)}` : ''.padEnd(32)} ${r.status}`);
  log(`\n${opts.apply ? 'Applied' : 'DRY RUN (nothing written; add --apply)'}: ` +
    `${results.filter(r => r.status === 'proposed' || r.status.startsWith('merge request opened')).length} proposals, ` +
    `${results.filter(r => r.status.startsWith('needs a human')).length} need a human, ` +
    `${results.filter(r => r.status === 'has catalog-info.yaml').length} already registered.`);
  return results;
}

import { fileURLToPath } from 'node:url';
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  run(parseArgs(process.argv.slice(2))).catch(e => { console.error(e.message); process.exit(1); });
}
