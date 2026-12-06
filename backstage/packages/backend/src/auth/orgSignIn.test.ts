import { NotFoundError } from '@backstage/errors';
import { AuthResolverContext } from '@backstage/plugin-auth-node';
import { resolveOrgSignIn } from './orgSignIn';

const user = (name: string, enabled = true) => ({
  apiVersion: 'backstage.io/v1alpha1',
  kind: 'User',
  metadata: { name, annotations: { 'orgmanager.io/ad-enabled': String(enabled) } },
  spec: {},
});

function ctx(catalog: Record<string, any> = {}) {
  const signIn = jest.fn(async () => ({ token: 't' }) as any);
  const c = {
    findCatalogUser: jest.fn(async (q: any) => {
      const key = q.entityRef?.name ?? q.filter?.['spec.profile.email'];
      if (catalog[key]) return { entity: catalog[key] };
      throw new NotFoundError('nope');
    }),
    signInWithCatalogUser: signIn,
  } as unknown as AuthResolverContext;
  return { c, signIn };
}

describe('resolveOrgSignIn', () => {
  const noDir = jest.fn(async () => undefined);

  it('matches by username first', async () => {
    const { c, signIn } = ctx({ ann: user('ann') });
    await resolveOrgSignIn(c, { username: 'ann', email: 'x@y.z' }, noDir);
    expect(signIn).toHaveBeenCalledWith({ entityRef: 'user:default/ann' });
    expect(noDir).not.toHaveBeenCalled();
  });

  it('falls back to email', async () => {
    const { c, signIn } = ctx({ 'ann@x.com': user('ann') });
    await resolveOrgSignIn(c, { username: 'other', email: 'ann@x.com' }, noDir);
    expect(signIn).toHaveBeenCalledWith({ entityRef: 'user:default/ann' });
  });

  it('rejects disabled users found in the catalog', async () => {
    const { c } = ctx({ gone: user('gone', false) });
    await expect(resolveOrgSignIn(c, { username: 'gone' }, noDir)).rejects.toThrow('disabled');
  });

  it('provisions a new joiner from the directory', async () => {
    const { c, signIn } = ctx();
    const lookup = jest.fn(async () => ({ name: 'newbie', enabled: true }));
    await resolveOrgSignIn(c, { username: 'newbie' }, lookup);
    const ref = { kind: 'User', namespace: 'default', name: 'newbie' };
    expect(signIn).toHaveBeenCalledWith(
      { entityRef: ref },
      { dangerousEntityRefFallback: { entityRef: ref } },
    );
  });

  it('rejects unknown and disabled directory accounts', async () => {
    const { c } = ctx();
    await expect(resolveOrgSignIn(c, { username: 'x' }, noDir)).rejects.toThrow('not found');
    const off = async () => ({ name: 'x', enabled: false });
    await expect(resolveOrgSignIn(c, { username: 'x' }, off)).rejects.toThrow('disabled');
  });

  it('rejects an identity with no usable claims', async () => {
    const { c } = ctx();
    await expect(resolveOrgSignIn(c, {}, noDir)).rejects.toThrow('no username or email');
  });
});
