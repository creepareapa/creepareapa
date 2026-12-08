# Architecture

## The idea: facts versus structure
| | Facts | Structure |
|---|---|---|
| What | name, e-mail, title, department, manager, enabled/disabled | organisation > product group > product > team, professions, who is on what |
| Source of truth | Active Directory (LDAP), already fed by HR | the `org-manager` database (Postgres in production) |
| Edited by | nobody in Backstage | leads, heads of profession and admins, in the app, audited |

Keycloak (federated to AD) is used for sign-in only. GitLab is used only to discover `catalog-info.yaml`; it never creates people or teams.

## Data flow
```
AD --LDAP--> composer (catalog module) --writes--> catalog: User + Group entities
                 ^                                     ^
org-manager DB --/structure (service token)------------+   (every sync, and immediately on a change)
      ^   |
      |   +--/internal/issues <-- composer reports what it found after each sync
 UI / API (people, leads, admins)
```
- **One writer.** `OrgComposerEntityProvider` is the only thing that emits `User` and `Group` entities (the catalog rules refuse them from repositories). It merges LDAP facts with the structure and re-emits on a schedule (5 min) and on any change.
- **Hierarchy** (Group types): `organization > product-group > product > team`, plus `profession` (cross-cutting, one head). `User.memberOf` lists every team and the profession; the primary team is exposed as an annotation and drives the org chart.
- **Multi-team people:** any number of memberships, each with role and allocation %; exactly one primary. Exactly one profession per person.

## Who may change what
Enforced twice: by the Backstage permission policy (`packages/backend/src/permissions/policy.ts`, conditional decisions) and again inline in `OrgService`, so the policy can narrow access but never widen it.
| Action | Allowed |
|---|---|
| Create a product group | org admin |
| Create a product | lead of its product group, or admin |
| Create a team | lead of the parent product (or an ancestor), or admin; anyone else may *request* one (the parent's lead approves) |
| Create a profession | admin; anyone may *suggest* one (an admin approves) |
| Add or remove team members | lead of the team (join requests: target team's lead approves) |
| Put someone in a profession | head of that profession, or admin. Team leads cannot |
| Bootstrap, run checks, retire groups | admin |
Admins are the leads of the root organisation plus `orgManager.admins` in config (break-glass). Everything is written to an audit log.

## Keeping the data correct
- **Bootstrap:** an admin generates a draft from the AD manager graph (managers with 4+ reports become teams), edits it, applies it atomically.
- **Onboarding:** a new person gets "Choose your team" (ranked by manager's team, department, peers with the same title), then a profession.
- **Nightly job** (and *Run checks now*): leavers (disabled in AD) have their memberships ended automatically (the only automatic change, audit actor `system`), unless far more people than usual look like leavers: then nobody is ended and an admin must approve (`orgManager.leaverSafety`); movers (manager changed), drift (title vs profession, manager's team vs primary team), ownership (components owned by missing or retired groups), escalation of unplaced people to their manager after `orgManager.escalateAfterDays`.
- **Health page** (`/org-manager/health`): coverage, teams without a lead, open exceptions, assign/dismiss/resolve. Exceptions are upserted by (code, subject) and resolve themselves when the condition clears.

## Components
| Part | Notes |
|---|---|
| `org-manager-backend` | knex migrations (Postgres in production, SQLite in dev), REST API for the UI, read-only public API, scheduler, notifications, permission resource type |
| `org-manager` (frontend) | org overview, team/profession pages, wizards, bootstrap, health |
| `catalog-backend-module-org-composer` | LDAP facts + structure, issue reporting |
| `packages/backend/src/auth` | Keycloak OIDC sign-in resolver |
| `packages/backend/src/permissions` | permission policy |
