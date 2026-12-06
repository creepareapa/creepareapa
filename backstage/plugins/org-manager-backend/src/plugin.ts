import {
  coreServices,
  createBackendPlugin,
  resolvePackagePath,
} from '@backstage/backend-plugin-api';
import { catalogServiceRef } from '@backstage/plugin-catalog-node';
import { eventsServiceRef } from '@backstage/plugin-events-node';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createCatalogFactsProvider } from './catalogFacts';
import { createRouter } from './router';
import { OrgService } from './service';
import { OrgStore } from './store';

/** Topic the catalog org composer listens on to re-sync immediately. */
export const ORG_CHANGED_TOPIC = 'org-manager.changed';

/**
 * Config (all optional):
 *   orgManager.admins:   [entity names]  break-glass admins, needed to create the first org
 *   orgManager.seedFile: path to JSON {groups, memberships} imported when the DB is empty
 */
export const orgManagerPlugin = createBackendPlugin({
  pluginId: 'org-manager',
  register(env) {
    env.registerInit({
      deps: {
        logger: coreServices.logger,
        config: coreServices.rootConfig,
        database: coreServices.database,
        httpRouter: coreServices.httpRouter,
        httpAuth: coreServices.httpAuth,
        userInfo: coreServices.userInfo,
        auth: coreServices.auth,
        catalog: catalogServiceRef,
        events: eventsServiceRef,
        lifecycle: coreServices.lifecycle,
      },
      async init({ logger, config, database, httpRouter, httpAuth, userInfo, auth, catalog, events, lifecycle }) {
        const knex = await database.getClient();
        if (!database.migrations?.skip) {
          await knex.migrate.latest({
            directory: resolvePackagePath('@internal/backstage-plugin-org-manager-backend', 'migrations'),
          });
        }

        // Our router is not reachable until startup completes, so change events (e.g. from
        // seeding) are held back until then; the startup hook announces the initial state.
        let ready = false;
        lifecycle.addStartupHook(async () => {
          ready = true;
          await events.publish({ topic: ORG_CHANGED_TOPIC, eventPayload: { reason: 'startup' } });
        });

        const service = new OrgService({
          store: new OrgStore(knex),
          facts: createCatalogFactsProvider(catalog, auth),
          admins: config.getOptionalStringArray('orgManager.admins') ?? [],
          onChange: async reason => {
            if (!ready) return;
            await events.publish({ topic: ORG_CHANGED_TOPIC, eventPayload: { reason } });
          },
        });

        const seedFile = config.getOptionalString('orgManager.seedFile');
        if (seedFile) {
          const data = JSON.parse(await readFile(resolve(seedFile), 'utf8'));
          const seeded = await service.seed(data);
          logger.info(
            seeded ? `Seeded org structure from ${seedFile}` : 'Org structure present; seed skipped',
          );
        }

        httpRouter.use(createRouter({ service, httpAuth, userInfo }));
      },
    });
  },
});
