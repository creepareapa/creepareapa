import { createPermission } from '@backstage/plugin-permission-common';

/** Every org-manager permission is checked against a group (or, for admin, the organisation). */
export const ORG_GROUP_RESOURCE_TYPE = 'org-group';

/**
 * Resource references are group names. Where the decision also depends on a person (a manager
 * placing their report, a head assigning someone) the ref is `group#user`. `@org` stands for the
 * organisation as a whole.
 */
export const ORG_REF_ORG = '@org';
export const orgRef = (group: string, subject?: string) => (subject ? `${group}#${subject}` : group);

/** Create, edit, move, retire groups under a parent: leads of that parent (or an ancestor). */
export const orgManagerManageStructurePermission = createPermission({
  name: 'org-manager.structure.manage',
  attributes: {},
  resourceType: ORG_GROUP_RESOURCE_TYPE,
});

/** Add, change and remove members of a team: its lead, an ancestor's lead, or the person's manager. */
export const orgManagerManageMembersPermission = createPermission({
  name: 'org-manager.members.manage',
  attributes: {},
  resourceType: ORG_GROUP_RESOURCE_TYPE,
});

/** Approve or decline join requests for a group. */
export const orgManagerApprovePermission = createPermission({
  name: 'org-manager.membership.approve',
  attributes: {},
  resourceType: ORG_GROUP_RESOURCE_TYPE,
});

/** Place people in a profession: only its head (or an org admin). */
export const orgManagerManageProfessionPermission = createPermission({
  name: 'org-manager.profession.manage',
  attributes: {},
  resourceType: ORG_GROUP_RESOURCE_TYPE,
});

/** Bootstrap drafts and running the nightly checks. */
export const orgManagerAdminPermission = createPermission({
  name: 'org-manager.admin',
  attributes: {},
  resourceType: ORG_GROUP_RESOURCE_TYPE,
});

export const orgManagerPermissions = [
  orgManagerManageStructurePermission,
  orgManagerManageMembersPermission,
  orgManagerApprovePermission,
  orgManagerManageProfessionPermission,
  orgManagerAdminPermission,
];
