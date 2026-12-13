#!/usr/bin/env node
// Backfill per-incident talkgroups for operations that are still open (planning / active / suspended) and have none.
//
//   cd server && node ../scripts/talkgroup-incidents-backfill.js                 # DRY RUN (default): lists what would be created
//   cd server && node ../scripts/talkgroup-incidents-backfill.js --tenant wispayr
//   cd server && node ../scripts/talkgroup-incidents-backfill.js --apply         # queue + send the creates
//
// Run it with the service's environment (DATABASE_PATH, TALKGROUP_EMBED_KEY_FILE/KID, TALKGROUP_INCIDENTS=1), e.g.
//   sudo -u pmsvc bash -c 'set -a; . ./.env; set +a; node ../scripts/talkgroup-incidents-backfill.js'
// The dry run reads only: no database writes, no calls to talkgroup, no tokens minted. --apply only touches tenants whose own
// switch is on, creates talkgroups one request per 1.1 s (the host limit is 60/min), and never archives or deletes anything.
'use strict';
require('../server/search-db'); // makes sure the operations table and columns exist before account-links/auth-db load
const { incidents } = require('../server/routes/account-links');

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const ti = args.indexOf('--tenant');
const tenantSlug = ti >= 0 ? args[ti + 1] : null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const items = incidents.plan({ tenantSlug });
  console.log((apply ? 'APPLY' : 'DRY RUN') + ': TALKGROUP_INCIDENTS ' + (incidents.globalOn() ? 'on' : 'OFF (nothing would be sent)') + (tenantSlug ? ', tenant ' + tenantSlug : ', all tenants'));
  console.log('open operations without a talkgroup: ' + items.length);
  for (const i of items) {
    const verdict = !i.tenant_enabled ? 'skip: tenant switch off' : !i.owner_sub ? 'skip: owner not resolvable (created_by is not a known user)' : 'would create';
    console.log('  [' + (i.tenant_slug || '?') + '] ' + i.op_id + ' "' + i.name + '" (' + i.status + ') owner ' + (i.owner_email || i.owner_sub || '-') + ' -> talkgroup tenant ' + (i.talkgroup_tenant || '-') + '  => ' + verdict);
  }
  const would = items.filter((i) => i.tenant_enabled && i.owner_sub).length;
  console.log('would create: ' + would + ', skipped: ' + (items.length - would));
  if (!apply) { console.log('dry run only. Re-run with --apply to create them.'); return; }
  if (!incidents.globalOn()) { console.log('refusing to apply: TALKGROUP_INCIDENTS is not on'); process.exitCode = 2; return; }
  const { queued, skipped } = incidents.backfill({ tenantSlug });
  console.log('queued ' + queued.length + ', skipped ' + skipped.length);
  for (let pass = 0; pass < 200; pass++) {
    const r = await incidents.runDue({ limit: 1 });
    if (!r.ran) break;
    await sleep(1100);
  }
  const left = require('../server/db').db.prepare('SELECT COUNT(*) AS n FROM talkgroup_incident_jobs').get().n;
  console.log('jobs left in the retry queue: ' + left + (left ? ' (the running service keeps retrying them with backoff)' : ''));
})().catch((e) => { console.error('backfill failed: ' + (e && e.message)); process.exitCode = 1; });
