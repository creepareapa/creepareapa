import { InputError, NotAllowedError } from '@backstage/errors';
import { AuthorizeResult, ResourcePermission } from '@backstage/plugin-permission-common';
import {
  createConditionExports,
  createPermissionResourceRef,
  createPermissionRule,
} from '@backstage/plugin-permission-node';
import {
  ORG_GROUP_RESOURCE_TYPE,
  ORG_REF_ORG,
  orgManagerPermissions,
} from '@internal/backstage-plugin-org-manager-common';
import { z } from 'zod';
import { AuthzContext, canApprove, canManageMembers, isAdmin, leadsGroup } from './authz';

/** What a permission rule looks at: the group (or the organisation) plus, sometimes, a person. */
export interface OrgGroupResource {
  group: string;
  subject?: string;
  ctx: AuthzContext;
}

export const orgGroupResourceRef = createPermissionResourceRef<OrgGroupResource, unknown>().with({
  pluginId: 'org-manager',
  resourceType: ORG_GROUP_RESOURCE_TYPE,
});

const params = z.object({ user: z.string() });

/**
 * The rules ARE the authorisation logic in authz.ts, exposed to the permission policy. The
 * service keeps calling the same functions inline as a second line of defence, so a policy can
 * only ever narrow what these rules allow.
 */
const rule = (name: string, description: string, check: (r: OrgGroupResource, user: string) => boolean) =>
  createPermissionRule({
    name,
    description,
    resourceRef: orgGroupResourceRef,
    paramsSchema: params,
    apply: (r, { user }) => check(r, user),
    toQuery: () => ({}),
  });

export const orgGroupRules = {
  isAdmin: rule('IS_ADMIN', 'The user leads the organisation or is a configured admin', (r, u) => isAdmin(r.ctx, u)),
  leadsGroup: rule('LEADS_GROUP', 'The user leads the group or one of its ancestors', (r, u) => leadsGroup(r.ctx, u, r.group)),
  canManageMembers: rule('CAN_MANAGE_MEMBERS', 'The user may place this person in the group (lead, ancestor lead, manager; head for a profession)',
    (r, u) => canManageMembers(r.ctx, u, r.group, r.subject)),
  canApprove: rule('CAN_APPROVE', 'The user may decide join requests for the group', (r, u) => canApprove(r.ctx, u, r.group)),
};

export const { conditions: orgGroupConditions, createConditionalDecision: createOrgGroupConditionalDecision } =
  createConditionExports({ resourceRef: orgGroupResourceRef, rules: orgGroupRules });

export function parseOrgRef(ref: string): { group: string; subject?: string } {
  const [group, subject] = ref.split('#');
  return { group, ...(subject ? { subject } : {}) };
}

/** Registration payload for `permissionsRegistry.addResourceType`. */
export function orgGroupResourceType(loadContext: () => Promise<AuthzContext>) {
  return {
    resourceRef: orgGroupResourceRef,
    permissions: orgManagerPermissions,
    rules: Object.values(orgGroupRules),
    async getResources(refs: string[]): Promise<(OrgGroupResource | undefined)[]> {
      const ctx = await loadContext();
      return refs.map(ref => {
        const { group, subject } = parseOrgRef(ref);
        if (group !== ORG_REF_ORG && !ctx.groups.has(group)) return undefined;
        return { group, ...(subject ? { subject } : {}), ctx };
      });
    },
  };
}

/** Throws unless the policy allows `permission` on `ref`. Used by the router for every mutation. */
export async function requireOrgPermission(
  authorizer: {
    authorize(
      requests: { permission: ResourcePermission; resourceRef: string }[],
      options: { credentials: any },
    ): Promise<{ result: AuthorizeResult }[]>;
  },
  credentials: unknown,
  permission: ResourcePermission,
  ref: string,
): Promise<void> {
  if (!ref) throw new InputError('missing resource for the permission check');
  const [decision] = await authorizer.authorize([{ permission, resourceRef: ref }], { credentials });
  if (decision.result !== AuthorizeResult.ALLOW) {
    throw new NotAllowedError(`the permission policy does not allow ${permission.name} on "${ref}"`);
  }
}
