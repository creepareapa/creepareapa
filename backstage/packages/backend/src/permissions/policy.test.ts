import { AuthorizeResult, createPermission } from '@backstage/plugin-permission-common';
import { PolicyQueryUser } from '@backstage/plugin-permission-node';
import {
  orgManagerAdminPermission,
  orgManagerManageMembersPermission,
  orgManagerManageStructurePermission,
} from '@internal/backstage-plugin-org-manager-common';
import { OrgPermissionPolicy } from './policy';

const user = { info: { userEntityRef: 'user:default/jhill', ownershipEntityRefs: [] } } as unknown as PolicyQueryUser;

const catalogEntityReadPermission = createPermission({
  name: 'catalog.entity.read',
  attributes: { action: 'read' },
  resourceType: 'catalog-entity',
});

describe('OrgPermissionPolicy', () => {
  const policy = new OrgPermissionPolicy();

  it('leaves every other plugin allowed', async () => {
    expect((await policy.handle({ permission: catalogEntityReadPermission }, user)).result).toBe(AuthorizeResult.ALLOW);
    expect((await policy.handle({ permission: catalogEntityReadPermission }, undefined)).result).toBe(AuthorizeResult.ALLOW);
  });

  it('turns org-manager permissions into conditions on the org rules, for the signed-in person', async () => {
    const d: any = await policy.handle({ permission: orgManagerManageMembersPermission }, user);
    expect(d.result).toBe(AuthorizeResult.CONDITIONAL);
    expect(d.pluginId).toBe('org-manager');
    expect(d.resourceType).toBe('org-group');
    expect(d.conditions).toMatchObject({ rule: 'CAN_MANAGE_MEMBERS', params: { user: 'jhill' } });

    const s: any = await policy.handle({ permission: orgManagerManageStructurePermission }, user);
    expect(s.conditions.rule).toBe('LEADS_GROUP');
    const a: any = await policy.handle({ permission: orgManagerAdminPermission }, user);
    expect(a.conditions.rule).toBe('IS_ADMIN');
  });

  it('denies org-manager permissions to anonymous callers', async () => {
    expect((await policy.handle({ permission: orgManagerAdminPermission }, undefined)).result).toBe(AuthorizeResult.DENY);
  });
});
