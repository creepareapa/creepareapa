import { LoggerService } from '@backstage/backend-plugin-api';
import { ANNOTATION_LOCATION, ANNOTATION_ORIGIN_LOCATION, Entity } from '@backstage/catalog-model';
import {
  EntityProvider,
  EntityProviderConnection,
} from '@backstage/plugin-catalog-node';
import {
  LdapClient,
  LdapProviderConfig,
  UserTransformer,
  readLdapOrg,
} from '@backstage/plugin-catalog-backend-module-ldap';
import { composeOrg } from './compose';
import { OrgIssue, OrgIssueSink, OrgStructureSource } from './types';

export interface OrgComposerOptions {
  id: string;
  ldap: LdapProviderConfig;
  source: OrgStructureSource;
  userTransformer: UserTransformer;
  logger: LoggerService;
  /** Receives every sync's issues so one rule engine feeds logs and the health page. */
  issueSink?: OrgIssueSink;
}

/**
 * The single writer of all User and Group entities. Merges directory facts
 * (LDAP) with the human-declared structure, so no two providers ever fight
 * over the same entity.
 */
export class OrgComposerEntityProvider implements EntityProvider {
  private connection?: EntityProviderConnection;
  private running?: Promise<void>;
  private rerun = false;
  private lastIssues: OrgIssue[] = [];

  constructor(private readonly options: OrgComposerOptions) {}

  getProviderName(): string {
    return `org-composer:${this.options.id}`;
  }

  async connect(connection: EntityProviderConnection): Promise<void> {
    this.connection = connection;
  }

  /** Issues found by the most recent refresh (consumed by the health page later). */
  getIssues(): OrgIssue[] {
    return this.lastIssues;
  }

  /**
   * Re-read everything and re-emit. Concurrent calls coalesce: at most one run
   * in flight plus one queued, so a burst of membership edits costs two reads.
   */
  refresh(): Promise<void> {
    if (this.running) {
      this.rerun = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.rerun = false;
          await this.runOnce();
        } while (this.rerun);
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }

  private async runOnce(): Promise<void> {
    if (!this.connection) throw new Error('OrgComposerEntityProvider not connected');
    const { logger, ldap, source, userTransformer } = this.options;
    const started = Date.now();

    const client = await LdapClient.create(logger, ldap.target, ldap.bind, ldap.tls);
    let users;
    try {
      // Groups come from the structure source, never from the directory.
      ({ users } = await readLdapOrg(client, ldap.users, [], ldap.vendor, {
        userTransformer,
        logger,
      }));
    } finally {
      await client.unbind().catch(() => undefined);
    }

    const structure = await source.read();
    const { entities, issues } = composeOrg({ users, structure });
    this.lastIssues = issues;

    await this.connection.applyMutation({
      type: 'full',
      entities: entities.map(entity => ({
        locationKey: this.getProviderName(),
        entity: withLocation(this.options.id, entity),
      })),
    });

    if (this.options.issueSink) {
      try {
        await this.options.issueSink.publish(issues);
      } catch (e) {
        // reporting is best-effort: a down org-manager must never block the catalog sync
        logger.warn(`Could not report org issues: ${(e as Error).message}`);
      }
    }

    const errors = issues.filter(i => i.severity === 'error').length;
    logger.info(
      `Org composed in ${Date.now() - started}ms: ${users.length} users, ` +
        `${structure.groups.length} groups, ${structure.memberships.length} memberships, ` +
        `${errors} errors, ${issues.length - errors} warnings`,
    );
    const byCode: Record<string, number> = {};
    for (const i of issues) byCode[i.code] = (byCode[i.code] ?? 0) + 1;
    if (issues.length) logger.info(`Org issues by code: ${JSON.stringify(byCode)}`);
    for (const i of issues.filter(x => x.severity === 'error')) {
      logger.error(`[${i.code}] ${i.message}`);
    }
  }
}

function withLocation(providerId: string, entity: Entity): Entity {
  const location = `url:https://org-composer.invalid/${providerId}/${entity.kind.toLowerCase()}/${entity.metadata.name}`;
  return {
    ...entity,
    metadata: {
      ...entity.metadata,
      annotations: {
        [ANNOTATION_LOCATION]: location,
        [ANNOTATION_ORIGIN_LOCATION]: location,
        ...entity.metadata.annotations,
      },
    },
  };
}
