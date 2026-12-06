import { AuthenticationError, NotFoundError } from '@backstage/errors';
import { Entity, stringifyEntityRef } from '@backstage/catalog-model';
import {
  AuthResolverContext,
  BackstageSignInResult,
} from '@backstage/plugin-auth-node';
import {
  DirectoryLookup,
  ORG_ANNOTATIONS,
} from '@internal/backstage-plugin-catalog-backend-module-org-composer';

export interface OidcIdentity {
  /** Keycloak preferred_username; federated from AD so it equals the AD login. */
  username?: string;
  email?: string;
}

async function findInCatalog(
  ctx: AuthResolverContext,
  { username, email }: OidcIdentity,
): Promise<Entity | undefined> {
  const attempts = [
    username && { entityRef: { kind: 'User', namespace: 'default', name: username } },
    email && { filter: { kind: 'User', 'spec.profile.email': email } },
  ].filter(Boolean) as Parameters<AuthResolverContext['findCatalogUser']>[0][];

  for (const query of attempts) {
    try {
      return (await ctx.findCatalogUser(query)).entity;
    } catch (e) {
      if (!(e instanceof NotFoundError)) throw e;
    }
  }
  return undefined;
}

/**
 * Sign-in policy:
 *  1. Match an existing User entity by login, then by email.
 *  2. If the sync hasn't produced one yet (new joiner), check the directory and
 *     sign in on the strength of that; the next sync creates the entity.
 *  3. Never admit accounts that are disabled in the directory, or unknown to it.
 */
export async function resolveOrgSignIn(
  ctx: AuthResolverContext,
  identity: OidcIdentity,
  lookup: DirectoryLookup,
): Promise<BackstageSignInResult> {
  if (!identity.username && !identity.email) {
    throw new AuthenticationError('Identity provider returned no username or email');
  }

  const entity = await findInCatalog(ctx, identity);
  if (entity) {
    if (entity.metadata.annotations?.[ORG_ANNOTATIONS.adEnabled] === 'false') {
      throw new AuthenticationError('Account is disabled');
    }
    return ctx.signInWithCatalogUser({ entityRef: stringifyEntityRef(entity) });
  }

  const person = await lookup(identity);
  if (!person) {
    throw new AuthenticationError('Account not found in the company directory');
  }
  if (!person.enabled) throw new AuthenticationError('Account is disabled');
  const entityRef = { kind: 'User', namespace: 'default', name: person.name };
  return ctx.signInWithCatalogUser(
    { entityRef },
    { dangerousEntityRefFallback: { entityRef } },
  );
}
