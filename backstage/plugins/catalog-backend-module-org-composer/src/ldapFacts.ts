import {
  LDAP_DN_ANNOTATION,
  LdapVendor,
  UserConfig,
  UserTransformer,
  defaultUserTransformer,
} from '@backstage/plugin-catalog-backend-module-ldap';
import { ORG_ANNOTATIONS as A } from './types';

/** Directory attribute names; defaults suit the dev OpenLDAP, override for AD. */
export interface LdapFactAttributes {
  title: string;
  department: string;
  manager: string;
  /** Either an AD userAccountControl-style attribute or a plain status attribute. */
  status: string;
}

export const AD_ATTRIBUTES: LdapFactAttributes = {
  title: 'title',
  department: 'department',
  manager: 'manager',
  status: 'userAccountControl',
};

export const DEV_ATTRIBUTES: LdapFactAttributes = {
  title: 'title',
  department: 'departmentNumber',
  manager: 'manager',
  status: 'employeeType',
};

// ldapts entries expose attributes as plain properties (string | Buffer | arrays).
type RawEntry = Record<string, unknown>;

export function attr(entry: RawEntry, name: string): string | undefined {
  const raw = entry[name];
  const v = Array.isArray(raw) ? raw[0] : raw;
  if (v === undefined || v === null) return undefined;
  const s = Buffer.isBuffer(v) ? v.toString('utf8') : String(v);
  return s === '' ? undefined : s;
}

/**
 * Whether the directory account is enabled.
 * AD: userAccountControl bit 0x2 (ACCOUNTDISABLE) set => disabled.
 * Otherwise a status attribute equal to "disabled"/"inactive" => disabled.
 */
export function isAccountEnabled(value: string | undefined): boolean {
  if (value === undefined) return true;
  if (/^\d+$/.test(value)) return (Number(value) & 0x2) === 0;
  return !['disabled', 'inactive', 'terminated'].includes(value.toLowerCase());
}

/** Wraps the default LDAP user transform, adding org facts as annotations. */
export function createFactsUserTransformer(
  attrs: LdapFactAttributes,
): UserTransformer {
  return async (vendor: LdapVendor, config: UserConfig, entry) => {
    const user = await defaultUserTransformer(vendor, config, entry);
    if (!user) return undefined;
    const raw = entry as unknown as RawEntry;
    const annotations: Record<string, string> = {
      ...user.metadata.annotations,
      [A.adEnabled]: String(isAccountEnabled(attr(raw, attrs.status))),
    };
    // `dn` is always present on ldapts entries, unlike the operational entryDN
    // attribute, which is only returned if the search asks for it. Manager
    // resolution depends on this annotation, so never rely on the latter alone.
    if (!annotations[LDAP_DN_ANNOTATION]) {
      const dn = attr(raw, 'dn');
      if (dn) annotations[LDAP_DN_ANNOTATION] = dn;
    }
    const set = (key: string, value: string | undefined) => {
      if (value !== undefined) annotations[key] = value;
    };
    set(A.title, attr(raw, attrs.title));
    set(A.department, attr(raw, attrs.department));
    set(A.managerDn, attr(raw, attrs.manager));
    return { ...user, metadata: { ...user.metadata, annotations } };
  };
}

/** Reads `orgComposer.attributes`: "ad" | "dev" | partial override object. */
export function resolveFactAttributes(raw: unknown): LdapFactAttributes {
  if (raw === undefined || raw === 'ad') return AD_ATTRIBUTES;
  if (raw === 'dev') return DEV_ATTRIBUTES;
  if (typeof raw === 'object' && raw !== null) {
    return { ...AD_ATTRIBUTES, ...(raw as Partial<LdapFactAttributes>) };
  }
  throw new Error(`orgComposer.attributes must be "ad", "dev" or an object`);
}
