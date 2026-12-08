# Runbook

## First deployment
1. Provision Postgres, the Secrets Manager entry, and the Keycloak client ([production-readiness.md](production-readiness.md)).
2. Put the first admins in `config.extraAppConfig` of the environment values:
   ```yaml
   config:
     extraAppConfig: |
       orgManager:
         admins: [alice, bob]      # directory logins; reduce to break-glass names later
   ```
3. Start against a **staging copy of AD first** and check the log line `Org issues by code: {...}` and the leaver list (`/api/org-manager/v1/people?enabled=false`) before connecting production (see "Leaver clean-up safety cap").
4. Sign in as an admin, open `/org-manager/bootstrap`, generate a draft from the AD manager graph, rename and re-parent, give every product group, product and team a lead and every profession a head, then **Apply**. Applying is atomic and refuses name clashes.
5. Open `/org-manager/health`: work down teams without a lead, people without a team or profession.
6. Tell people to sign in: new joiners see *Choose your team* then *Choose your profession*.
7. Remove sample data settings if you ever copied them: a seed file in production stops the backend from starting unless `orgManager.allowSeedInProduction: true`.

## Daily and weekly
- **Health page** weekly: open exceptions, ownership coverage, teams without a lead. Assign items to the person who can fix them; *Dismiss* needs a reason; items resolve themselves when the condition clears.
- **Requests waiting for you** (team and profession requests, join requests, assigned exceptions) are shown on the org page (escalations to a manager also send a Backstage notification).
- After a reorganisation: leads move people; for a retired team use *Retire* (history and ownership refs stay, members end). A product or product group can be retired only when no active child teams remain.

## Common situations
| Situation | What to do |
|---|---|
| Someone left | Nothing: disabled in AD, the nightly job ends their memberships, raises `leaver-ended` for a lead. Run *Run checks now* for it to happen sooner |
| **Leaver clean-up paused** (error item, admin notification) | More people than the cap look like leavers. Check `GET /api/org-manager/v1/people?enabled=false` against AD (and the directory status mapping). If it is right, click *Approve and end memberships* on the health page; if not, fix the directory data and the item clears itself. The cap is `orgManager.leaverSafety` |
| Someone changed manager | A `manager-changed` item goes to the old and new leads; they confirm or move the person |
| A component shows an owner that does not exist | `owner-missing` item. Fix `spec.owner` in the repo's `catalog-info.yaml` to a team Group, or recreate the team |
| New product, product group or profession | In the app (not git): *New product group* (admin), *New product* (lead of the group), *New profession* (admin, or *Suggest a profession*) |
| Title and profession disagree | `title-profession-mismatch`: the profession head decides; move the person or dismiss with a reason |
| A repo has no `catalog-info.yaml` | New repos: the `service-repo` template. Existing: `node scripts/bulk-catalog-info-mr.mjs ...` (dry run first; only mock-tested) |

## API consumers
1. Create one Keycloak client per application (client credentials); give it the audience `backstage-org-api`.
2. Make sure the JWKS entry with `accessRestrictions: [{plugin: org-manager}]` is in `config.extraAppConfig` ([org-api.md](org-api.md#authentication)).
3. Record the owner and purpose of the client; review quarterly; disable the client to revoke.
4. Agree limits with the owner (see rate limiting), and ask them to use `ETag` and `limit=500`.

## Backup and restore
- Back up Postgres (PITR). The structure, memberships, audit log and drafts are in the `org-manager` schema.
- Restore: restore the database, restart Backstage. The composer rebuilds all `User` and `Group` entities from AD plus the restored structure on the next sync (within 5 minutes); no catalog data needs restoring.
- If the structure is lost and cannot be restored, run **Bootstrap** again from AD; people and teams are recreated as a draft, but history, allocations and professions are not.

## Troubleshooting
| Symptom | Likely cause |
|---|---|
| `LDAP bind failed ...` in the catalog logs | wrong URL, bind DN or password; certificate not trusted; network path to AD |
| Fewer people than AD | no paged search (1000 limit), wrong `users.dn` or filter |
| `Org composed ... N errors` | read the preceding lines: a membership names a user that is not in AD, or a group parent is missing |
| Backend refuses to start: `orgManager.seedFile ... NODE_ENV=production` | a sample seed file is configured; remove it |
| API returns `401` | no or expired token; `403`: token not restricted to or allowed for `org-manager`, or a write was attempted |
| API returns `403` from the WAF, not Backstage | rate limit hit (configure a `429` response to tell them apart) |
| A person cannot sign in | not in the catalog (not in AD scope, or not yet synced); check `User` entity exists |
| Sample data appears in production | should be impossible: run the guard test `productionConfig.test.ts` and check the image does not contain `dev/` or `sample-org/` |

## Development
See [../dev/README.md](../dev/README.md). Sample org: `sample-org/structure.json`; sample catalog: `dev/catalog/entities.yaml` (regenerate with the scripts in `dev/scripts`); dev-only settings in `backstage/app-config.dev.yaml`.
