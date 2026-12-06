import { coreServices, createBackendModule } from '@backstage/backend-plugin-api';
import { AuthorizeResult, isResourcePermission, Permission } from '@backstage/plugin-permission-common';
import { PolicyDecision } from '@backstage/plugin-permission-common';
import { PermissionPolicy, PolicyQuery, PolicyQueryUser } from '@backstage/plugin-permission-node';
import { policyExtensionPoint } from '@backstage/plugin-permission-node/alpha';
import {
  createOrgGroupConditionalDecision,
  orgGroupConditions,
} from '@internal/backstage-plugin-org-manager-backend';
import {
  ORG_GROUP_RESOURCE_TYPE,
  orgManagerAdminPermission,
  orgManagerApprovePermission,
  orgManagerManageMembersPermission,
  orgManagerManageProfessionPermission,
  orgManagerManageStructurePermission,
} from '@internal/backstage-plugin-org-manager-common';

const nameOf = (ref: string) => ref.split('/').pop()!;

/**
 * Org-manager permissions are decided by the org data itself (who leads what, who heads a
 * profession, who is an admin): the policy turns each into a CONDITIONAL decision on the rule that
 * encodes it, evaluated by the org-manager plugin. Everything else is allowed, as before.
 */
export class OrgPermissionPolicy implements PermissionPolicy {
  async handle(request: PolicyQuery, user?: PolicyQueryUser): Promise<PolicyDecision> {
    const p: Permission = request.permission;
    if (!isResourcePermission(p, ORG_GROUP_RESOURCE_TYPE)) return { result: AuthorizeResult.ALLOW };
    if (!user) return { result: AuthorizeResult.DENY }; // org data is never changed anonymously
    const params = { user: nameOf(user.info.userEntityRef) };

    switch (p.name) {
      case orgManagerManageStructurePermission.name:
        return createOrgGroupConditionalDecision(p, orgGroupConditions.leadsGroup(params));
      case orgManagerManageMembersPermission.name:
      case orgManagerManageProfessionPermission.name:
        return createOrgGroupConditionalDecision(p, orgGroupConditions.canManageMembers(params));
      case orgManagerApprovePermission.name:
        return createOrgGroupConditionalDecision(p, orgGroupConditions.canApprove(params));
      case orgManagerAdminPermission.name:
        return createOrgGroupConditionalDecision(p, orgGroupConditions.isAdmin(params));
      default:
        return { result: AuthorizeResult.DENY }; // an org-group permission we do not know: fail closed
    }
  }
}

export default createBackendModule({
  pluginId: 'permission',
  moduleId: 'org-policy',
  register(env) {
    env.registerInit({
      deps: { policy: policyExtensionPoint, logger: coreServices.logger },
      async init({ policy, logger }) {
        policy.setPolicy(new OrgPermissionPolicy());
        logger.info('Permission policy: org-manager decisions come from org data; everything else allowed');
      },
    });
  },
});
