import { coreServices, createBackendModule } from '@backstage/backend-plugin-api';
import { catalogProcessingExtensionPoint } from '@backstage/plugin-catalog-node';
import { eventsServiceRef } from '@backstage/plugin-events-node';
import { readProviderConfigs } from '@backstage/plugin-catalog-backend-module-ldap';
import { resolve } from 'node:path';
import { OrgComposerEntityProvider } from './OrgComposerEntityProvider';
import { ApiIssueSink, ApiStructureSource, FileStructureSource } from './structureSource';
import { OrgStructureSource } from './types';
import { createFactsUserTransformer, resolveFactAttributes } from './ldapFacts';

/**
 * Config:
 *   catalog.providers.ldapOrg.<id>   standard LDAP org provider config (target, bind,
 *                                    users, schedule). Groups are ignored.
 *   orgComposer:
 *     ldapProviderId: <id>           optional; defaults to the only/first provider
 *     attributes: ad | dev | {title, department, manager, status}
 *     structureSource: api | file     "api" reads the org-manager plugin (default "file")
 *     structureFile: path to JSON {groups, memberships}, for structureSource "file"
 *
 * With "api", the composer also re-syncs immediately when org-manager publishes
 * `org-manager.changed`, and retries the first sync while org-manager starts up.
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
        auth: coreServices.auth,
        discovery: coreServices.discovery,
        events: eventsServiceRef,
      },
      async init({ catalog, config, logger, scheduler, auth, discovery, events }) {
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

        const mode = oc.getOptionalString('structureSource') ?? 'file';
        let source: OrgStructureSource;
        if (mode === 'api') source = new ApiStructureSource({ discovery, auth });
        else if (mode === 'file') {
          source = new FileStructureSource(resolve(oc.getString('structureFile')));
        } else throw new Error(`orgComposer.structureSource must be "api" or "file"`);

        const provider = new OrgComposerEntityProvider({
          id: ldap.id,
          ldap,
          source,
          userTransformer: createFactsUserTransformer(attributes),
          logger,
          ...(mode === 'api' ? { issueSink: new ApiIssueSink({ discovery, auth }) } : {}),
        });
        catalog.addEntityProvider(provider);

        if (mode === 'api') {
          await events.subscribe({
            id: `org-composer-${ldap.id}`,
            topics: ['org-manager.changed'],
            onEvent: async () => {
              await provider.refresh();
            },
          });
        }

        if (ldap.schedule) {
          await scheduler.scheduleTask({
            id: `org-composer-${ldap.id}`,
            ...ldap.schedule,
            // org-manager may still be starting; retry briefly before giving up to the next tick
            fn: () => refreshWithRetry(() => provider.refresh(), logger),
          });
        } else {
          logger.warn('orgComposer: LDAP provider has no schedule; call refresh() manually');
        }
      },
    });
  },
});

async function refreshWithRetry(
  refresh: () => Promise<void>,
  logger: { warn(m: string): void },
  attempts = 6,
  delayMs = 5000,
) {
  for (let i = 1; ; i++) {
    try {
      return await refresh();
    } catch (e) {
      if (i >= attempts) throw e;
      logger.warn(`org sync attempt ${i}/${attempts} failed (${(e as Error).message}); retrying`);
      await new Promise(r => setTimeout(r, delayMs));
    }
  }
}
