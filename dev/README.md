# Local development

Sample company: ~120 people with AD-style attributes only (`dev/ldap/sample.ldif`) and a declared org
structure with deliberately imperfect data (`sample-org/structure.json`: multi-team people, stale leavers,
unassigned new joiners). Regenerate both with:

    python3 -I dev/scripts/generate_sample_org.py dev/ldap sample-org

## Run

    docker compose -f dev/docker-compose.yml up -d      # Postgres, OpenLDAP, Keycloak (-> LDAP)
    cd backstage
    set -a; . ./dev.env; set +a                         # LDAP/OIDC settings for the stack above
    yarn install && yarn start                          # Node 24+ required

Sign in via Keycloak as any sample user (uid from the LDIF, password `password`).
On startup the backend logs `Org composed ...` and `Org issues by code: {...}`.
The sample data is expected to produce: `leaver-membership` 3, `no-team` 3, `team-no-lead` 1.

## Gotchas

- `catalog.providers.ldapOrg.*.users.options.attributes`, if set, **replaces** the module defaults. Keep
  `dn, entryDN, entryUUID` in it plus every attribute named in `orgComposer.attributes`.
- User/Group entities are written only by the org composer; do not add them as catalog locations.
