# Documentation

| Document | Read it to... |
|---|---|
| [architecture.md](architecture.md) | understand where each piece of org data lives, who may change it, and how it reaches the catalog |
| [org-api.md](org-api.md) | query people, teams and professions from another application |
| [production-readiness.md](production-readiness.md) | see what must be in place before go-live (rate limiting, TechDocs storage, AD settings, backups, ...) and what has not been verified |
| [runbook.md](runbook.md) | operate it day to day: first admin, bootstrap, leavers, exceptions, backup and restore, rotating tokens |
| [../dev/README.md](../dev/README.md) | run the local stack (OpenLDAP, Keycloak, Postgres) with the sample company |

## Repository map
- `backstage/` the app. `plugins/org-manager-backend` and `plugins/org-manager` (structure authoring, API, UI), `plugins/catalog-backend-module-org-composer` (writes all User and Group entities), `plugins/org-manager-common` (permissions).
- `charts/backstage/`, `deploy/argocd/`, `Dockerfile`, `.gitlab-ci.yml`: deployment.
- `templates/service-repo/`, `scripts/bulk-catalog-info-mr.mjs`: GitLab ownership.
- `dev/`, `sample-org/`, `dev/catalog/`: development-only data and stack. Never part of the production image.
