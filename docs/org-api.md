# Org data API (v1)

Read-only people, team and profession data for other applications. Base path `/api/org-manager/v1`; the OpenAPI 3.1 document is served at `/api/org-manager/v1/openapi.json` and is generated from the same schemas that validate every response.

## Endpoints
| Endpoint | Returns |
|---|---|
| `GET /people` | people. Filters: `team` (descendants included; `includeDescendants=false` for direct members), `profession`, `enabled` (`true` default, `false` = leavers, `any`), `q` (login, name or e-mail substring) |
| `GET /people/{id}` | one person: facts, manager, `primaryTeam`, `profession`, every team with role, allocation and primary flag |
| `GET /groups` | groups. Filters: `type`, `parent`, `includeArchived` |
| `GET /groups/{name}` | one group with ancestry (`path`), `leads`, `memberCount` |
| `GET /groups/{name}/members` | people in the group and its descendants |
| `GET /professions` | professions with their heads (`leads`) |
| `GET /tree` | the whole hierarchy, archived groups excluded |

Paging: `limit` (1-500, default 100) and `cursor`; responses are `{ items, nextCursor? }`, sorted by id. Unknown ids and archived groups are `404`, bad parameters `400`, no or bad credentials `401`, a token not allowed to use the plugin `403`. Responses carry `Cache-Control: private, max-age=30` and an `ETag` (conditional `GET` returns `304`).

Only stable fields are returned. Audit log, exceptions, drafts, requests and internal ids are never exposed, and that is tested (every response is parsed through a strict schema).

```
curl -H "Authorization: Bearer $TOKEN" "https://backstage.example.com/api/org-manager/v1/people?team=payments&limit=100"
```
Person ids are directory logins, the same name as the Backstage `User` entity, so they join directly with catalog data. Who *owns* a component is answered by the Backstage catalog API (`spec.owner` is a team Group), not this API.

## Authentication
Backstage external access, no custom scheme. Every token must be restricted to this plugin:
```yaml
backend:
  auth:
    externalAccess:
      - type: jwks                         # production: Keycloak client-credentials, short-lived
        options:
          url: https://keycloak.example.com/realms/<realm>/protocol/openid-connect/certs
          issuer: https://keycloak.example.com/realms/<realm>
          audience: backstage-org-api
          subjectPrefix: keycloak
        accessRestrictions:
          - plugin: org-manager
```
- Development uses a static token (`dev-org-reader-token`, in `app-config.dev.yaml`). **A test fails the build if production config contains a static token.**
- A restricted token cannot call other plugins (verified: 403 on the catalog API) and cannot write: mutating routes accept signed-in users only, and `/internal/issues` accepts only the catalog plugin's own token.
- The JWKS recipe has **not** been tested against a real Keycloak. Check issuer, audience and the JWKS URL against your realm, and create one Keycloak client per consuming application so tokens can be revoked individually.

## What consumers must know
- **Personal data.** The API returns names, e-mail addresses, titles and managers for the whole company. Treat each token as access to the staff directory: issue per application, record the owner, review periodically.
- **Freshness and cache.** The answer is built from an in-memory snapshot kept for `orgManager.api.cacheSeconds` (default 30, `0` turns it off). Concurrent requests share one rebuild. Any org change made in the app (membership, team, profession) drops the snapshot at once on that replica; other replicas show it within the TTL. Directory facts (name, title, disabled) are bounded by the 30 s facts cache and the 5-minute LDAP sync, so they can lag by a few minutes. If a rebuild fails, the previous snapshot is served for up to 10 x the TTL, then requests fail. Clients should still page with `limit=500`, honour `ETag`/`Cache-Control` and cache on their side. Not load tested; see [production-readiness.md](production-readiness.md#rate-limiting-and-abuse-protection).
- **Eventual consistency.** A change in the app is visible in the API immediately; the catalog entities follow within a sync. Directory facts follow the LDAP sync (5 minutes).
- **Versioning.** Fields may be added to v1 but not removed or renamed; a breaking change ships as `/v2` beside it.
