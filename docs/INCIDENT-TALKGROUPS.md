# Per-incident talkgroups (search operation -> its own talkgroup)

Ewan, 13 Dec 2026: "each incident should create its own talkgroup under the operators login". Implements the host side of
poc-radio PR #96 (docs/embed-incident-talkgroups.md). Code: `server/lib/talkgroup-incidents.js`.

| operation event | call to talkgroup | local effect |
|---|---|---|
| created | `POST /api/v1/embed/talkgroups {tenant, external_ref:"search:<opId>", name, owner_sub}` | `talkgroup_id` stored on the operation |
| renamed | `PATCH /api/v1/embed/talkgroups/search%3A<opId> {name}` | stored name follows the returned name |
| completed / stood down / deleted | `POST …/search%3A<opId>/archive` | state `archived`; **a talkgroup is never deleted**, never reopened |

* **Owner**: the operator who created the operation (`tenant_users.id` = their panel `sub`). It must be linked to a talkgroup user,
  else the Talkgroup tab says so and the create is retried. The talkgroup tenant is the operator's active talkgroup account link, else the
  organisation slug (same rule as the panel token).
* **Host token**: the panel's EdDSA key and kid (`search-2026-12`), `aud talkgroup.tech`, TTL <= 60 s, fresh single-use `jti` per request, scope
  `talkgroups:manage`, `sub: search-service` (audited), sent only as `Authorization: Bearer`. Never logged. **The search host registration on talkgroup must
  allow the scope `talkgroups:manage`.**
* **Never blocks an operation**: hooks only write to a queue (table `talkgroup_incident_jobs`) and never throw. A runner retries with backoff
  (30 s doubling to 30 min, 40 tries; connection errors, 429 and 5xx included). Jobs of one operation run in order, so an archive never
  overtakes its create; an archive 404 (races the first create on talkgroup) is retried 5 times.
* **State** (columns on `search_operations`: `talkgroup_status`): `pending | ready | owner_not_linked | cap_reached | error | archived`, plus
  `talkgroup_error` (the code). The Talkgroup tab shows it with a Retry button (`POST /api/talkgroup/incident/:opId/retry`).
* **Panel**: while `ready`, the tab sets `token-url=/api/talkgroup/embed-token?op=<opId>` and `talkgroup=<talkgroup_id>`; the minted panel token carries
  `talkgroups: [talkgroup_id]` (+ any configured allowlist) and the incident's tenant. The id, not the name, is used.
* **Switches** (all must be on, default off): env `TALKGROUP_INCIDENTS=1`, a working embed key, and the organisation's own switch (owner toggle
  in Settings, `tenants.talkgroup_incidents`). `TALKGROUP_API_URL` defaults to https://ptt.talkgroup.tech.
* **Backfill** (open operations without a talkgroup): `cd server && node ../scripts/talkgroup-incidents-backfill.js` is a **dry run** (reads only).
  `--apply` queues and sends creates at 1 per 1.1 s for enabled tenants; `--tenant <slug>` limits it.
* Limits on talkgroup's side: 50 active incident talkgroups per host (`incident_cap_reached`), 60 requests/minute per host.
