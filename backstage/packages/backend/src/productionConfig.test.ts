import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';

// Merge the way production does: app-config.yaml then app-config.production.yaml.
// Objects merge recursively; arrays and scalars are replaced.
function merge(a: any, b: any): any {
  if (Array.isArray(b) || typeof b !== 'object' || b === null) return b;
  const out = typeof a === 'object' && a !== null && !Array.isArray(a) ? { ...a } : {};
  for (const [k, v] of Object.entries(b)) out[k] = merge(out[k], v);
  return out;
}
const load = (f: string) => parse(readFileSync(resolve(__dirname, '../../..', f), 'utf8'));
const prod = merge(load('app-config.yaml'), load('app-config.production.yaml'));
// The public URLs are overridden per environment by the chart (extra app-config), so ignore them here.
const { app: _app, backend, ...rest } = prod;
const text = JSON.stringify({ ...rest, backend: { ...backend, baseUrl: undefined } });

describe('base (development) config', () => {
  it('only lists sample catalog files that exist', () => {
    const base = load('app-config.yaml');
    const files = (base.catalog.locations as any[]).filter(l => l.type === 'file').map(l => String(l.target));
    expect(files.some(f => f.endsWith('dev/catalog/entities.yaml'))).toBe(true);
    for (const f of files) expect(existsSync(resolve(__dirname, '..', f))).toBe(true);
  });
});

describe('production config contains no sample or dev-only data', () => {
  it('has no org seed file and uses the real directory attribute names', () => {
    expect(prod.orgManager?.seedFile).toBeUndefined();
    expect(prod.orgComposer?.attributes).toBe('ad');
  });

  it('references no sample, example or dev paths', () => {
    for (const bad of ['sample-org', 'examples/', 'dev/', 'app-config.dev']) {
      expect(text).not.toContain(bad);
    }
    for (const loc of prod.catalog?.locations ?? []) {
      expect(String(loc.target)).not.toMatch(/dev\/|sample|examples\//);
    }
  });

  it('has no guest sign-in, localhost targets, static dev tokens or example.com directories', () => {
    expect(prod.auth?.providers?.guest).toBeUndefined();
    expect(prod.backend?.auth?.externalAccess ?? []).not.toContainEqual(expect.objectContaining({ type: 'static' }));
    expect(text).not.toMatch(/localhost|127\.0\.0\.1|example\.com/);
  });
});
