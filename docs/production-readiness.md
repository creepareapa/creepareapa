# Production readiness

What has to be in place before go-live, what is only recommended, and what has **not** been verified. Written from an audit of this repository; each item says where it lives.

Legend: **Must** = do before real users or real AD data. **Should** = do soon after. **Verified** means exercised here (tests, or the running backend against the sample OpenLDAP); **Not verified** means written but never run against the real thing (no Docker daemon, cluster, AD, Keycloak or GitLab was available).

## 1. Must be in place

### Rate limiting and abuse protection
Backstage has **no** request rate limiting, and an ALB does not rate-limit either, so today nothing stops a runaway client. This matters most for the org API; its answers are now served from a short in-process snapshot cache (below), which removes the per-request database cost but not the need for a limit.
- **Put a limit in front of the ALB** with an AWS WAFv2 web ACL containing a rate-based rule, attached through the ingress annotation `alb.ingress.kubernetes.io/wafv2-acl-arn` (a commented example is in `charts/backstage/values.yaml`).
  - Source IPs behind a corporate network or NAT are few, so aggregate per token: rate-based rules can aggregate on a custom key such as the `Authorization` header, which limits each consumer separately. Confirm that option and that a WAF can be attached to your (internal) ALB in your account and region; if not, use ingress-level limiting or an API gateway instead.
  - Suggested starting points, **untested, tune from real traffic**: per token on `/api/org-manager/v1/*` about 300 requests per 5 minutes; per IP on `/api/*` about 2000 per 5 minutes; a stricter rule on `/api/auth/*`.
  - WAF blocks with `403` by default; configure a custom `429` response so clients can tell it apart from an authorisation failure.
- **Make clients cheap:** the API sends `ETag` and `Cache-Control: private, max-age=30`; consumers should honour them, use `limit=500`, and cache.
- **Follow-ups worth building** (not done): an in-app per-token limiter as a second line. Done: a 30 s snapshot cache (`orgManager.api.cacheSeconds`) with single-flight rebuild, immediate invalidation on org changes and stale-on-error.
- **Not load tested.** Measure `/people?limit=500` against a database with your real headcount before choosing limits.
- Status: nothing implemented. Not verified.

### Real directory settings (AD)
The base `app-config.yaml` `catalog.providers.ldapOrg` block holds **development OpenLDAP** settings (`(objectClass=inetOrgPerson)`, `uid`, ...), and production inherits it. Production needs its own block:
- **Filter and identity:** for example `(&(objectClass=user)(objectCategory=person))` with `sAMAccountName` as the name. Group objects are ignored; teams come from org-manager.
- **Paging:** AD's default page limit is 1000 objects, which a 1000+ person company exceeds. Enable paged search in the ldap `users.options` (`paged: true`, or `{ pageSize: 500 }`), otherwise people can be silently missing.
- **Attributes:** `orgComposer.attributes: ad` expects `title`, `department`, `manager` (a DN) and `userAccountControl` (bit 2 = disabled). Check HR actually fills these in AD, and that `manager` resolves to people in scope of `users.dn`.
- **Transport and account:** `ldaps://`, a read-only service account, and your internal CA available to Node (`NODE_EXTRA_CA_CERTS`). The bind password comes from the ExternalSecret (`LDAP_BIND_PASSWORD`).
- Status: only the dev OpenLDAP mapping is verified. **Not verified against AD.**

### Leaver clean-up safety cap
The nightly job ends the memberships of everyone the directory reports as disabled. It first runs about 2 minutes after the pod starts, then every 24 hours. A wrong status mapping (everyone looks disabled), a bad LDAP response or a mass directory change must not silently end hundreds of memberships, so there is a cap:
- One run ends at most `max(minAbsolute, maxPercent % of the people holding memberships)`; defaults `maxPercent: 5`, `minAbsolute: 5` (`orgManager.leaverSafety`, validated at startup; `maxPercent: 100` switches it off on purpose). For 1000 people that is 50 in one night.
- Above the cap **nobody is ended** (all or nothing). An error item "Leaver clean-up paused" appears on the health page, the audit log gets a `leaver.blocked` row, and admins get a notification, once. The item clears itself when the number is back under the cap.
- An admin who has checked the list (`GET /api/org-manager/v1/people?enabled=false`) approves with **Approve and end memberships** on the health page (or `POST /api/org-manager/checks/run` with `{"approveLeavers": true}`). Every ended membership is audited with `approvedBy`.
- **Still do this before the first production start:** point at a staging AD or a copy and read the log line `Org issues by code: {... "leaver-membership": N}`, so a wrong mapping is caught before the cap has to be.
- Status: logic, thresholds, approval and refusal are unit tested; verified live against the sample OpenLDAP (blocked, no duplicate notifications or audit rows, admin approval ends the leavers). **Not verified against real AD.**

### Postgres
- **The structure lives in this database.** Teams, memberships, leads, the audit log and drafts exist nowhere else, so enable automated backups with point-in-time recovery, and test a restore. With Crossplane this is a property of your XRD/composition, which this repo does not define.
- `pluginDivisionMode: schema` is set (one schema per plugin, no `CREATEDB` right needed). Set `PGSSLMODE`.
- Connection budget: every plugin keeps its own pool, in every replica. Check `max_connections` (or put PgBouncer in front) before scaling replicas.
- The Crossplane claim in the chart (`postgres.crossplane`) uses **assumed** `apiVersion`, `kind` and `parameters`; replace them with your XRD. The chart only needs the connection Secret (`postgres.secretName`, keys `host/port/username/password`), so moving to managed AWS Postgres later needs no chart change.
- Status: chart renders and lints. Not verified against a cluster or a real database.

### TechDocs storage
The base config uses `techdocs.builder: local` with `generator.runIn: docker` and a `local` publisher. None of that works on EKS: the pod has no Docker, and local storage disappears on restart. Either build docs in CI (`builder: external`) and publish to S3 (`publisher.type: awsS3`, access through the IRSA role in `serviceAccount.roleArn`), or do not enable TechDocs yet. Status: unchanged from the Backstage default; **will not work as shipped in production**.

### Identity (Keycloak)
- A production Keycloak client for Backstage: redirect URI `https://<host>/api/auth/oidc/handler/frame`, client secret in Secrets Manager (`OIDC_CLIENT_SECRET`).
- The sign-in resolver (`packages/backend/src/auth/`) maps the login to the `User` entity. Anyone in Keycloak but not in the catalog (not in AD scope) cannot sign in; check that is the behaviour you want.
- Status: the OIDC flow was never run end to end (the Docker stack could not be started here). Resolver logic is unit tested. **Not verified.**

### First admin
Normal admins are the leads of the root organisation. On an empty database nobody is, so set `orgManager.admins` (entity names) in `config.extraAppConfig` for the first deployment, bootstrap the structure, then reduce it to break-glass names. See [runbook.md](runbook.md#first-deployment).

### Secrets and placeholders
- The ExternalSecret reads one Secrets Manager JSON object (`externalSecret.remoteKey`) with `ldap_bind_password`, `oidc_client_secret`, `gitlab_token`, `backend_secret`. `BACKEND_SECRET` is provisioned but **nothing reads it** (`backend.auth.keys` is commented out); remove it or use it, so the secret does not mislead.
- Replace the placeholders: ECR URI, ACM and IAM role ARNs, hostnames (`deploy/argocd/values/*.yaml`), the repo URL in `deploy/argocd/applicationset.yaml`, GitLab group/host/token.

## 2. Should be in place soon after

| Area | Gap | Where |
|---|---|---|
| Availability | `replicas: 2` in prod, but no PodDisruptionBudget, topology spread or autoscaling | `charts/backstage` |
| Scheduled jobs | Backstage coordinates tasks through the database, so the sync and nightly job run once across replicas | built in, not separately tested here |
| Events | the "org changed" event is in-process. It works because org-manager and the composer run in one backend. If you ever split them, add the events backend | `catalog-backend-module-org-composer/src/module.ts` |
| Observability | no metrics, dashboards or alerts. Useful signals: log line `Org composed in ...` (errors count), `Nightly org checks: ...`, the health page (`/org-manager/health`), 5xx on `/api/org-manager` | none defined |
| Hardening | no NetworkPolicy; `readOnlyRootFilesystem: false`; base image not pinned by digest; no image scan in CI; the guest-provider module is still loaded (inactive without config, which a test enforces) | `charts`, `Dockerfile`, `.gitlab-ci.yml`, `packages/backend/src/index.ts` |
| Audit log | grows without bound; no retention or pruning | `org-manager-backend` |
| API cost | snapshot cached 30 s; no in-app limiter yet (see rate limiting) | `publicApi.ts` |
| CI/CD | pipeline never run: needs Kaniko and ECR permissions, a GitOps token, and `dev` image tag bumping rights | `.gitlab-ci.yml` |
| Code style | `yarn lint:all` is clean, but Prettier is not enforced (many files differ from its output) | `backstage/` |
| History in git | optional read-only nightly export of the structure to a git repo as a reviewable trail: not built | n/a |

## 3. Verification status

| Verified (tests and/or run against the sample OpenLDAP) | Not verified |
|---|---|
| composer merge and issue rules; org-manager rules, permissions and policy; bootstrap, nightly checks, exceptions; the public API contract, auth rules and field allow-list; production-config guard test; the sample catalog and ownership checks; the GitLab template loads; `helm lint`, `helm template`, `kubeconform` (ExternalSecret and Crossplane claim skipped: no CRDs); backend bundle build | Docker image build; Keycloak/OIDC flow; real AD (paging, attributes, disabled flag); GitLab modules and bulk script against a real GitLab (mock only); Argo CD ApplicationSet; CI pipeline; anything on a cluster; Crossplane claim; rate limiting; load and failure behaviour; Postgres (tests use SQLite) |

Run the unit tests with `cd backstage && yarn test:all`, and the chart checks with `helm lint charts/backstage -f deploy/argocd/values/prod.yaml`.
