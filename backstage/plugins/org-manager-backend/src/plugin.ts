import {
  coreServices,
  createBackendPlugin,
  resolvePackagePath,
} from '@backstage/backend-plugin-api';
import { catalogServiceRef } from '@backstage/plugin-catalog-node';
import { eventsServiceRef } from '@backstage/plugin-events-node';
import { notificationService } from '@backstage/plugin-notifications-node';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createCatalogFactsProvider } from './catalogFacts';
import { orgGroupResourceType } from './permissions';
import { createSnapshotCache } from './publicApi';
import { createRouter } from './router';
import { OrgService, parseLeaverSafety } from './service';
import { OrgStore } from './store';

/** Topic the catalog org composer listens on to re-sync immediately. */
export const ORG_CHANGED_TOPIC = 'org-manager.changed';

/** Sample/seed data must never be imported into a production database by accident. */
export function assertSeedAllowed(seedFile: string | undefined, nodeEnv: string | undefined, allow?: boolean) {
  if (seedFile && nodeEnv === 'production' && !allow) {
    throw new Error(
      `orgManager.seedFile (${seedFile}) is set while NODE_ENV=production. Seed files are for development; ` +
        'remove it, or set orgManager.allowSeedInProduction: true for a deliberate first-time import.',
    );
  }
}

/**
 * Config (all optional):
 *   orgManager.api.cacheSeconds: 30  how long the read-only org API reuses an answer (0 = off)
 *   orgManager.leaverSafety: {maxPercent: 5, minAbsolute: 5}  most leavers one run may end unapproved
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
        scheduler: coreServices.scheduler,
        permissions: coreServices.permissions,
        permissionsRegistry: coreServices.permissionsRegistry,
        notifications: notificationService,
      },
      async init({ logger, config, database, httpRouter, httpAuth, userInfo, auth, catalog, events, lifecycle, scheduler, notifications, permissions, permissionsRegistry }) {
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

        // Short cache in front of the read-only org API; any committed org change drops it at once.
        const cacheSeconds = config.getOptionalNumber('orgManager.api.cacheSeconds') ?? 30;
        if (!(cacheSeconds >= 0)) throw new Error('orgManager.api.cacheSeconds must be 0 or more');
        const apiCache: { current?: ReturnType<typeof createSnapshotCache> } = {};

        const service = new OrgService({
          store: new OrgStore(knex),
          facts: createCatalogFactsProvider(catalog, auth),
          admins: config.getOptionalStringArray('orgManager.admins') ?? [],
          escalateAfterDays: config.getOptionalNumber('orgManager.escalateAfterDays') ?? 7,
          leaverSafety: parseLeaverSafety({
            maxPercent: config.getOptionalNumber('orgManager.leaverSafety.maxPercent'),
            minAbsolute: config.getOptionalNumber('orgManager.leaverSafety.minAbsolute'),
          }),
          notify: async (user, payload) => {
            await notifications.send({
              recipients: { type: 'entity', entityRef: `user:default/${user}` },
              payload,
            });
          },
          onChange: async reason => {
            apiCache.current?.invalidate();
            if (!ready) return;
            await events.publish({ topic: ORG_CHANGED_TOPIC, eventPayload: { reason } });
          },
        });

        apiCache.current = createSnapshotCache(() => service.publicSnapshot(), {
          ttlMs: cacheSeconds * 1000,
          onStale: e => logger.warn(`Org API served a stale answer: ${e instanceof Error ? e.message : e}`),
        });

        const seedFile = config.getOptionalString('orgManager.seedFile');
        assertSeedAllowed(seedFile, process.env.NODE_ENV, config.getOptionalBoolean('orgManager.allowSeedInProduction'));
        if (seedFile) {
          const data = JSON.parse(await readFile(resolve(seedFile), 'utf8'));
          const seeded = await service.seed(data);
          logger.info(
            seeded ? `Seeded org structure from ${seedFile}` : 'Org structure present; seed skipped',
          );
        }

        // Nightly: end leavers' memberships, spot movers and drift, escalate unplaced people.
        await scheduler.scheduleTask({
          id: 'org-manager-nightly',
          frequency: { hours: config.getOptionalNumber('orgManager.nightlyEveryHours') ?? 24 },
          timeout: { minutes: 10 },
          initialDelay: { minutes: 2 },
          fn: async () => {
            const r = await service.runNightly();
            logger.info(`Nightly org checks: ${JSON.stringify(r)}`);
          },
        });

        permissionsRegistry.addResourceType(orgGroupResourceType(() => service.authzContext()));

        httpRouter.use(
          createRouter({
            service, httpAuth, userInfo, permissions,
            publicQueries: () => apiCache.current!.get(),
            publicMaxAgeSeconds: cacheSeconds,
          }),
        );
      },
    });
  },
});
