# Local development

Full documentation (architecture, org API, production readiness, runbook): [`docs/`](../docs/README.md).

Sample company: ~120 people with AD-style attributes only (`dev/ldap/sample.ldif`) and a declared org
structure with deliberately imperfect data (`sample-org/structure.json`: multi-team people, stale leavers,
unassigned new joiners). Regenerate both with:

    python3 -I dev/scripts/generate_sample_org.py dev/ldap sample-org

## Run

    docker compose -f dev/docker-compose.yml up -d      # Postgres, OpenLDAP, Keycloak (-> LDAP)
    cd backstage
    set -a; . ./dev.env; set +a                         # LDAP/OIDC settings for the stack above (sample org: app-config.dev.yaml)
    yarn install && yarn start                          # Node 24+ required

Sign in via Keycloak as any sample user (uid from the LDIF, password `password`).
On startup the backend logs `Org composed ...` and `Org issues by code: {...}`.
The sample data is expected to produce: `leaver-membership` 3, `no-team` 3, `team-no-lead` 1.

## Gotchas

- `catalog.providers.ldapOrg.*.users.options.attributes`, if set, **replaces** the module defaults. Keep
  `dn, entryDN, entryUUID` in it plus every attribute named in `orgComposer.attributes`.
- User/Group entities are written only by the org composer; do not add them as catalog locations.

## Seeing it without Keycloak (demo)

Create `backstage/app-config.local.yaml` (gitignored) to sign in as a chosen sample user via the guest button:

    auth:
      providers:
        guest:
          userEntityRef: user:default/cadler    # CEO = org admin. Try dlopez (new joiner), gevans (Platform team lead),
          # ihill (Engineering group lead: creates teams directly), fhill (head of Software Engineer)

and, to keep changes across restarts, give the backend a file database:

    backend:
      database:
        client: better-sqlite3
        connection: { directory: /tmp/org-demo-db }

The first start seeds `sample-org/structure.json` into the org-manager database; after that the database
is the source of truth and the seed file is ignored.

## Org manager pages

`/org-manager` (tree, requests waiting for you), `/org-manager/groups/<name>` (members, approvals, activity),
`/org-manager/choose-team` (suggestions for people with no team; a banner links there from anywhere).

### Teams and professions

- **New team**: leads of a product (or of anything above it) and admins create a team directly from the product
  page; it always starts with a lead. Everyone else uses "Request a new team" and the product's lead approves.
  Teams with history are retired, not deleted.
- **Professions** (`/org-manager/professions/<name>`, or the Professions tab): one per person, decided only by the
  head of the profession. A person, their manager or a team lead may *propose* one; team leads cannot assign it.
  Team and product pages show the profession breakdown ("3 DevOps Engineer, 2 Software Engineer").
- Sample data plants: 3 joiners with no team, 4 people with no profession, one SRE filed under Software Engineer.

### Bootstrap on an empty org

Admin-only `/org-manager/bootstrap` proposes teams (managers with >= 4 reports), products, product groups and
professions from the AD manager graph, lets you rename/re-parent/pick leads and heads, then applies it atomically.
To try it, start with an empty structure file and make yourself admin in `app-config.local.yaml`:

    orgManager:
      admins: [cadler]

and set `orgManager.seedFile` in `app-config.local.yaml` to a file containing `{"groups":[],"memberships":[]}`.

### Permissions

Every org-manager mutation that is not self-service (adding members, creating or retiring groups, approving,
placing people in a profession, bootstrap, running checks) is authorised through the Backstage permission
framework: `packages/backend/src/permissions/policy.ts` turns each org-manager permission into a conditional
decision on rules (`LEADS_GROUP`, `CAN_MANAGE_MEMBERS`, `CAN_APPROVE`, `IS_ADMIN`) that read the org data itself.
All other plugins stay allowed. The service re-checks the same rules inline, so a policy can narrow access but
never widen it. Requests, leaving a team, withdrawing a request and suggestions stay self-service.


## GitLab ownership

- **Discovery:** `catalog.providers.gitlab` (production config) finds `catalog-info.yaml` in every project of `GITLAB_GROUP`. Entity rules allow Component/System/API/Resource/Location/Template only, never User/Group, so repos cannot create teams.
- **New repos:** the `service-repo` template (`templates/service-repo/`) has an owner picker limited to Groups of type `team` and writes `spec.owner` into `catalog-info.yaml`.
- **Existing repos:** `node scripts/bulk-catalog-info-mr.mjs --gitlab-url … --group … --backstage-url …` is a dry run that proposes an owner (the primary team most common among recent committers, matched by e-mail). Add `--apply` to open one merge request per confident project; unclear ones are listed as "needs a human". Needs `GITLAB_TOKEN` and `BACKSTAGE_TOKEN`.
  Tests: `node --test scripts/bulk-catalog-info-mr.test.mjs`. **Only tested against a local mock server, never a real GitLab, so run the dry run first.** The GitLab catalog and scaffolder modules are likewise only verified to load, not against a real instance.

## Deployment (EKS, Argo CD, Helm, Crossplane)

- `Dockerfile` (repo root as context): multi-stage, Node 24. `.gitlab-ci.yml`: test, chart lint, build+push to ECR, bump `image.tag` in `deploy/argocd/values/dev.yaml`; staging and prod are manual promotions.
- `charts/backstage/`: Deployment, Service, ALB Ingress, IRSA ServiceAccount, ConfigMap, ExternalSecret, optional Crossplane Postgres claim. It is self-contained (not a wrapper around the upstream chart). Per-environment values: `deploy/argocd/values/{dev,staging,prod}.yaml`; `deploy/argocd/applicationset.yaml` creates one Application per environment (dev/staging auto-sync, prod manual).
- **Postgres:** the chart only needs a Secret name (`postgres.secretName`, keys `host/port/username/password`). The Crossplane claim writes it today; a managed-AWS-Postgres composition can write the same Secret later with no chart change (set `postgres.crossplane.enabled: false`). Backstage uses `pluginDivisionMode: schema`.
- **Secrets:** LDAP bind password, OIDC client secret, GitLab token and backend secret come from AWS Secrets Manager through External Secrets (`externalSecret.*`).
- **Production auth:** Keycloak OIDC only; guest sign-in exists only in the local dev config.

### What has and has not been verified
- Verified: `helm lint` and `helm template` for all three environments; `kubeconform -strict` on the output (the ExternalSecret and Crossplane claim were skipped because their CRDs were not available); `yarn build:backend` produces the bundle the Dockerfile uses; `.gitlab-ci.yml` parses as YAML.
- **Not verified:** the Docker image build (no Docker daemon here), the ApplicationSet against a real Argo CD, the CI pipeline, and anything against a cluster. Placeholders to replace: ECR URI, ACM certificate ARN, IAM role ARNs, hostnames, repo URL in the ApplicationSet, and the Crossplane `apiVersion`/`kind`/`parameters` (assumptions until you have your XRD).

## Sample data never reaches production
Sample data and dev-only settings live in `backstage/app-config.dev.yaml` (loaded only by `yarn start`), `sample-org/` and `dev/`.
The production image copies none of them, `app-config.production.yaml` sets `orgComposer.attributes: ad` and no seed file,
the org-manager backend refuses to start with `orgManager.seedFile` set when `NODE_ENV=production` (override: `orgManager.allowSeedInProduction: true`
for a deliberate first import), and `packages/backend/src/productionConfig.test.ts` fails CI if production config references sample paths or localhost targets.

## Sample catalog (development only)
`dev/catalog/entities.yaml` holds 92 generated entities (12 Systems, 36 Components, 24 APIs, 20 Resources) owned by the sample teams, loaded by `app-config.yaml` only.
Regenerate after changing `sample-org/structure.json`:

    python3 dev/scripts/generate_sample_catalog.py sample-org/structure.json dev/catalog/entities.yaml

Planted on purpose so the checks have work to do: 4 components owned by groups that no longer exist (`former-*`; the nightly check raises `owner-missing`, ownership coverage 96%), one `dependsOn` cycle, one deprecated and one experimental component.

## Org data API for other applications
Read-only, versioned, at `/api/org-manager/v1` (spec: `/api/org-manager/v1/openapi.json`, generated from the same schemas that validate every response).

| Endpoint | Returns |
|---|---|
| `GET /people?team=&profession=&enabled=&q=&limit=&cursor=` | people (enabled only by default; `enabled=false` for leavers, `any` for both); `team` includes descendants |
| `GET /people/{id}` | facts, manager, primary team, profession, every team with role and allocation |
| `GET /groups?type=&parent=&includeArchived=` , `GET /groups/{name}` | groups with ancestry (`path`), leads, member count |
| `GET /groups/{name}/members` | people in a group and its descendants |
| `GET /professions`, `GET /tree` | professions with heads; the whole hierarchy |

Only stable fields are returned: no audit log, exceptions, drafts, requests or internal ids. Pages are `{items, nextCursor}`.

Try it in development (token defined in `app-config.dev.yaml`, restricted to this plugin):

    curl -H "Authorization: Bearer dev-org-reader-token" "http://localhost:7007/api/org-manager/v1/people?team=engineering-group&limit=5"

**Auth** uses Backstage external access, restricted per token with `accessRestrictions: [{plugin: org-manager}]`, so a token for this API cannot call other plugins, and cannot write: every mutating route accepts signed-in users only, and `/internal/issues` accepts only the catalog plugin's own token.
For production use short-lived Keycloak client-credentials tokens instead of a static token (not tested against a real Keycloak here; check the issuer, audience and JWKS URL against your realm). Put it in the chart's `config.extraAppConfig`:

    backend:
      auth:
        externalAccess:
          - type: jwks
            options:
              url: https://keycloak.example.com/realms/<realm>/protocol/openid-connect/certs
              issuer: https://keycloak.example.com/realms/<realm>
              audience: backstage-org-api
              subjectPrefix: keycloak
            accessRestrictions:
              - plugin: org-manager

Rate limiting is not done in Backstage; put it on the ALB/WAF. Responses carry `Cache-Control: private, max-age=30` and an `ETag`.
