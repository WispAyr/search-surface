const test = require('node:test');
const assert = require('node:assert');

test('drones-admin client: tenant map + unconfigured guard', async () => {
  process.env.DRONES_TENANT_MAP = JSON.stringify({ 'tenant-a': 7 });
  delete process.env.DRONES_ADMIN_SEARCH_KEY;
  const fleet = require('../drone/drones-admin');
  assert.equal(fleet.dronesTenantFor('tenant-a'), '7');
  assert.equal(fleet.dronesTenantFor('tenant-b'), null);
  assert.equal(fleet.configured(), false);
  await assert.rejects(() => fleet.listSlots('7'), /not configured/);
});

test('HLS proxy rejects path tricks', () => {
  const fleet = require('../drone/drones-admin');
  let status = 0;
  const res = { sendStatus(s) { status = s; return this; } };
  fleet.pipeHls('slot', '7', '../../etc/passwd', res);
  assert.equal(status, 400);
});
