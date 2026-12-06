import { AuthService, DiscoveryService } from '@backstage/backend-plugin-api';
import { readFile } from 'node:fs/promises';
import { OrgIssue, OrgIssueSink, OrgStructure, OrgStructureSource } from './types';

/** Reads structure + memberships from a JSON file. Used for sample data; the
 * org-manager DB-backed source replaces it in production. */
export class FileStructureSource implements OrgStructureSource {
  constructor(private readonly path: string) {}

  async read(): Promise<OrgStructure> {
    const parsed = JSON.parse(await readFile(this.path, 'utf8'));
    if (!Array.isArray(parsed.groups) || !Array.isArray(parsed.memberships)) {
      throw new Error(
        `${this.path}: expected {"groups": [...], "memberships": [...]}`,
      );
    }
    return { groups: parsed.groups, memberships: parsed.memberships };
  }
}

/** Reads structure from the org-manager backend plugin (service-to-service). */
export class ApiStructureSource implements OrgStructureSource {
  constructor(
    private readonly deps: {
      discovery: DiscoveryService;
      auth: AuthService;
      pluginId?: string;
    },
  ) {}

  async read(): Promise<OrgStructure> {
    const pluginId = this.deps.pluginId ?? 'org-manager';
    const baseUrl = await this.deps.discovery.getBaseUrl(pluginId);
    const { token } = await this.deps.auth.getPluginRequestToken({
      onBehalfOf: await this.deps.auth.getOwnServiceCredentials(),
      targetPluginId: pluginId,
    });
    const res = await fetch(`${baseUrl}/structure`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      throw new Error(`org-manager /structure failed: ${res.status} ${res.statusText}`);
    }
    const body = (await res.json()) as OrgStructure;
    return { groups: body.groups, memberships: body.memberships };
  }
}

/** Reports the composer's issues to the org-manager plugin (service-to-service). */
export class ApiIssueSink implements OrgIssueSink {
  constructor(
    private readonly deps: { discovery: DiscoveryService; auth: AuthService; pluginId?: string },
  ) {}

  async publish(issues: OrgIssue[]): Promise<void> {
    const pluginId = this.deps.pluginId ?? 'org-manager';
    const baseUrl = await this.deps.discovery.getBaseUrl(pluginId);
    const { token } = await this.deps.auth.getPluginRequestToken({
      onBehalfOf: await this.deps.auth.getOwnServiceCredentials(),
      targetPluginId: pluginId,
    });
    const res = await fetch(`${baseUrl}/internal/issues`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ issues }),
    });
    if (!res.ok) throw new Error(`org-manager /internal/issues failed: ${res.status} ${res.statusText}`);
  }
}
