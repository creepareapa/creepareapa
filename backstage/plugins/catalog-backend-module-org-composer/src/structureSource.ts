import { readFile } from 'node:fs/promises';
import { OrgStructure, OrgStructureSource } from './types';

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
