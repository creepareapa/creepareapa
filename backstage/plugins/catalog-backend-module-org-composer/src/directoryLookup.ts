import { LoggerService } from '@backstage/backend-plugin-api';
import {
  LdapClient,
  LdapProviderConfig,
} from '@backstage/plugin-catalog-backend-module-ldap';
import { LdapFactAttributes, attr, isAccountEnabled } from './ldapFacts';

/** RFC 4515 escaping so untrusted values (login claims) can't alter a filter. */
export function escapeLdapFilterValue(value: string): string {
  return value.replace(/[\\*()\0]/g, c => `\\${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
}

export interface DirectoryUser {
  /** Entity name the composer will give this user (the configured `name` attribute). */
  name: string;
  enabled: boolean;
}

export type DirectoryLookup = (ids: {
  username?: string;
  email?: string;
}) => Promise<DirectoryUser | undefined>;

/**
 * Looks a person up directly in the directory. Used by sign-in when the
 * scheduled sync has not produced their User entity yet.
 */
export function createDirectoryLookup(
  ldap: LdapProviderConfig,
  attributes: LdapFactAttributes,
  logger: LoggerService,
): DirectoryLookup {
  const userCfg = ldap.users[0];
  if (!userCfg) throw new Error('LDAP provider has no users config');
  const nameAttr = userCfg.map.name ?? 'uid';
  const mailAttr = userCfg.map.email ?? 'mail';

  return async ({ username, email }) => {
    const clauses: string[] = [];
    if (username) clauses.push(`(${nameAttr}=${escapeLdapFilterValue(username)})`);
    if (email) clauses.push(`(${mailAttr}=${escapeLdapFilterValue(email)})`);
    if (clauses.length === 0) return undefined;

    const client = await LdapClient.create(logger, ldap.target, ldap.bind, ldap.tls);
    try {
      const { searchEntries } = await client.search(userCfg.dn, {
        scope: 'sub',
        filter: `(&${userCfg.options.filter ?? ''}(|${clauses.join('')}))`,
        attributes: [nameAttr, mailAttr, attributes.status],
        sizeLimit: 2,
      });
      if (searchEntries.length !== 1) return undefined; // none, or ambiguous: refuse
      const entry = searchEntries[0] as unknown as Record<string, unknown>;
      const name = attr(entry, nameAttr);
      if (!name) return undefined;
      return { name, enabled: isAccountEnabled(attr(entry, attributes.status)) };
    } finally {
      await client.unbind().catch(() => undefined);
    }
  };
}
