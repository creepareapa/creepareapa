import { AuthService } from '@backstage/backend-plugin-api';
import { CatalogService } from '@backstage/plugin-catalog-node';
import { ORG_ANNOTATIONS as A } from '@internal/backstage-plugin-catalog-backend-module-org-composer';
import { UserFacts } from './types';

export interface FactsProvider {
  listUsers(): Promise<UserFacts[]>;
  getUser(name: string): Promise<UserFacts | undefined>;
  /** Catalog entities that should have an owner (for the ownership check). */
  listOwnedEntities?(): Promise<{ ref: string; owner?: string }[]>;
}

const nameOf = (ref?: string) => ref?.split('/').pop();

/** Reads directory facts (as composed from AD) from the catalog, cached briefly. */
export function createCatalogFactsProvider(
  catalog: CatalogService,
  auth: AuthService,
  ttlMs = 30_000,
): FactsProvider {
  let cache: { at: number; users: UserFacts[]; byName: Map<string, UserFacts> } | undefined;

  async function load() {
    if (cache && Date.now() - cache.at < ttlMs) return cache;
    const credentials = await auth.getOwnServiceCredentials();
    const { items } = await catalog.getEntities(
      {
        filter: { kind: 'User' },
        fields: ['metadata.name', 'metadata.annotations', 'spec.profile'],
      },
      { credentials },
    );
    const users = items.map<UserFacts>(e => {
      const ann = e.metadata.annotations ?? {};
      const profile = (e.spec as any)?.profile ?? {};
      return {
        name: e.metadata.name,
        displayName: profile.displayName ?? e.metadata.name,
        email: profile.email,
        title: ann[A.title],
        department: ann[A.department],
        manager: nameOf(ann[A.manager]),
        enabled: ann[A.adEnabled] !== 'false',
      };
    });
    cache = { at: Date.now(), users, byName: new Map(users.map(u => [u.name, u])) };
    return cache;
  }

  return {
    async listUsers() {
      return (await load()).users;
    },
    async listOwnedEntities() {
      const credentials = await auth.getOwnServiceCredentials();
      const { items } = await catalog.getEntities(
        { filter: { kind: ['Component', 'System', 'API', 'Resource'] }, fields: ['kind', 'metadata.name', 'metadata.namespace', 'spec.owner'] },
        { credentials },
      );
      return items.map(e => ({
        ref: `${e.kind.toLowerCase()}:${e.metadata.namespace ?? 'default'}/${e.metadata.name}`,
        owner: (e.spec as any)?.owner as string | undefined,
      }));
    },
    async getUser(name) {
      const c = await load();
      return c.byName.get(name);
    },
  };
}
