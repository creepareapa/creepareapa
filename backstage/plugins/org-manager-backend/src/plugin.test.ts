import { assertSeedAllowed } from './plugin';

describe('assertSeedAllowed', () => {
  it('allows seeding in development and when no seed file is set', () => {
    expect(() => assertSeedAllowed('sample.json', 'development')).not.toThrow();
    expect(() => assertSeedAllowed('sample.json', undefined)).not.toThrow();
    expect(() => assertSeedAllowed(undefined, 'production')).not.toThrow();
  });
  it('refuses a seed file in production unless explicitly allowed', () => {
    expect(() => assertSeedAllowed('sample.json', 'production')).toThrow(/NODE_ENV=production/);
    expect(() => assertSeedAllowed('sample.json', 'production', false)).toThrow();
    expect(() => assertSeedAllowed('sample.json', 'production', true)).not.toThrow();
  });
});
