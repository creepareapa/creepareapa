import { coreServices, createBackendModule } from '@backstage/backend-plugin-api';
import { catalogProcessingExtensionPoint } from '@backstage/plugin-catalog-node';
import { readProviderConfigs } from '@backstage/plugin-catalog-backend-module-ldap';
import { resolve } from 'node:path';
import { OrgComposerEntityProvider } from './OrgComposerEntityProvider';
import { FileStructureSource } from './structureSource';
import { createFactsUserTransformer, resolveFactAttributes } from './ldapFacts';

/**
 * Config:
 *   catalog.providers.ldapOrg.<id>   standard LDAP org provider config (target, bind,
 *                                    users, schedule). Groups are ignored.
 *   orgComposer:
 *     ldapProviderId: <id>           optional; defaults to the only/first provider
 *     attributes: ad | dev | {title, department, manager, status}
 *     structureFile: path to JSON {groups, memberships} (sample data)
 */
export const catalogModuleOrgComposer = createBackendModule({
  pluginId: 'catalog',
  moduleId: 'org-composer',
  register(env) {
    env.registerInit({
      deps: {
        catalog: catalogProcessingExtensionPoint,
        config: coreServices.rootConfig,
        logger: coreServices.logger,
        scheduler: coreServices.scheduler,
      },
      async init({ catalog, config, logger, scheduler }) {
        const oc = config.getOptionalConfig('orgComposer');
        if (!oc) {
          logger.info('orgComposer not configured; org composer disabled');
          return;
        }
        const providers = readProviderConfigs(config);
        const wanted = oc.getOptionalString('ldapProviderId');
        const ldap = wanted ? providers.find(p => p.id === wanted) : providers[0];
        if (!ldap) {
          throw new Error(
            `orgComposer: no catalog.providers.ldapOrg entry${wanted ? ` with id "${wanted}"` : ''}`,
          );
        }

        const attributes = resolveFactAttributes(oc.getOptional<unknown>('attributes'));

        const provider = new OrgComposerEntityProvider({
          id: ldap.id,
          ldap,
          source: new FileStructureSource(resolve(oc.getString('structureFile'))),
          userTransformer: createFactsUserTransformer(attributes),
          logger,
        });
        catalog.addEntityProvider(provider);

        if (ldap.schedule) {
          await scheduler.scheduleTask({
            id: `org-composer-${ldap.id}`,
            ...ldap.schedule,
            fn: () => provider.refresh(),
          });
        } else {
          logger.warn('orgComposer: LDAP provider has no schedule; call refresh() manually');
        }
      },
    });
  },
});
