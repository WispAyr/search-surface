// Ewan, 14 Dec 2026: "prestwick the only restriction is the frz".
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const xp = require('../drone/crosspoint');
const { planMission } = require('../drone/planner');
const { checkAirspace } = require('../drone/airspace');

// Prestwick area from the live Crosspoint feed (AIRAC 2026-11-26), if saved next to the clone; otherwise boxes.
const pkPath = process.env.PRESTWICK_FEED_FIXTURE || '';
const box = (a, b, c, d) => ({ type: 'Polygon', coordinates: [[[a, b], [c, b], [c, d], [a, d], [a, b]]] });
const feed = pkPath && fs.existsSync(pkPath) ? JSON.parse(fs.readFileSync(pkPath, 'utf8')) : {
  type: 'FeatureCollection', schema: 'air.uk.airspace@1', cycle: '2026-11-26', effective_to: '2026-12-24T00:00:00Z', stale: false,
  features: [
    { type: 'Feature', properties: { designator: 'EGR5U004A', name: 'PRESTWICK', kind: 'FRZ', lower: { ft: 0, ref: 'SFC' } }, geometry: box(-4.665, 55.47, -4.52, 55.55) },
    { type: 'Feature', properties: { designator: 'EGR5U004D', name: 'PRESTWICK RWY 12', kind: 'FRZ_RPZ', lower: { ft: 0, ref: 'SFC' } }, geometry: box(-4.687, 55.513, -4.668, 55.544) },
  ],
};
feed.stale = false;
const sq = (lon, lat, d = 0.0012) => box(lon - d, lat - d, lon + d, lat + d);
const client = (mode) => xp.makeClient({ fetchJson: async (p) => {
  if (p.startsWith('/airspace/uk')) { if (mode === 'feed') return { body: feed }; throw new Error('Crosspoint /airspace/uk HTTP 502'); }
  if (p.startsWith('/warnings/at')) return { body: { warnings: [], available: true, stale: false } };
  if (p.startsWith('/notams')) return { body: { notams: [], stale: false } };
  throw new Error('not stubbed');
} });
async function run(lon, lat, mode) {
  const plan = await planMission('grid', { polygon: sq(lon, lat) }, { terrain_follow: false, wind: { speed_ms: 2, gust_ms: 3, from_deg: 0 } });
  const air = checkAirspace(plan);
  plan.airspace = air.airspace; plan.warnings.push(...air.warnings); plan.blocks = [...(plan.blocks || []), ...air.blocks];
  await xp.applyExternal(plan, client(mode), air);
  return {
    blocks: plan.blocks.filter((b) => b.code === 'airspace'),
    warnings: plan.warnings.filter((w) => w.code === 'airspace'),
    hits: plan.airspace || [],
    status: plan.data_sources.find((d) => d.key === 'airspace').status,
  };
}
const noCtrMatzAtz = (r) => {
  for (const h of r.hits) assert.ok(!['CTR', 'MATZ', 'ATZ', 'TMA'].includes(h.type), 'unexpected ' + h.name + ' ' + h.type);
  for (const w of r.warnings) assert.ok(!/CTR|MATZ|ATZ|TMA/.test(w.message), w.message);
};

for (const mode of ['feed', 'fallback']) {
  test(mode + ': inside the Prestwick FRZ is blocked, and only the FRZ is shown', async () => {
    const r = await run(-4.5875, 55.509, mode);
    assert.equal(r.status, mode === 'feed' ? 'ok' : 'fallback');
    assert.ok(r.blocks.length >= 1, JSON.stringify(r));
    assert.ok(r.blocks.every((b) => b.type === 'FRZ' || b.type === 'FRZ_RPZ'), JSON.stringify(r.blocks));
    noCtrMatzAtz(r);
  });
  test(mode + ': inside a Prestwick runway protection zone is blocked', async () => {
    const r = await run(-4.675, 55.535, mode);
    assert.ok(r.blocks.some((b) => b.type === 'FRZ_RPZ'), JSON.stringify(r.blocks));
    noCtrMatzAtz(r);
  });
  test(mode + ': just outside the Prestwick FRZ but inside the old CTR/MATZ footprint is clear on airspace', async () => {
    const r = await run(-4.70, 55.50, mode);
    assert.equal(r.blocks.length, 0, JSON.stringify(r.blocks));
    assert.equal(r.warnings.length, 0, JSON.stringify(r.warnings));
    assert.equal(r.hits.length, 0, JSON.stringify(r.hits));
  });
}

test('other restricted/prohibited zones and danger areas are not affected by the FRZ rule', async () => {
  const plan = await planMission('grid', { polygon: sq(-4.70, 55.50) }, { terrain_follow: false, wind: { speed_ms: 2, gust_ms: 3, from_deg: 0 } });
  const fc = { features: [...feed.features,
    { type: 'Feature', properties: { designator: 'EGR999', name: 'TEST RESTRICTED', kind: 'RESTRICTED', lower: { ft: 0, ref: 'SFC' } }, geometry: sq(-4.70, 55.50, 0.01) },
    { type: 'Feature', properties: { designator: 'EGD219H', name: 'RPAS CORRIDOR', kind: 'DANGER', lower: { ft: 50000, ref: 'FL', fl: 500 } }, geometry: box(-5, 55, -4, 56) }] };
  const res = xp.checkFeedAirspace(plan, fc, []);
  assert.ok(res.blocks.some((b) => /TEST RESTRICTED/.test(b.airspace)));
  assert.ok(!res.airspace.some((h) => /RPAS/.test(h.name)), 'FL500 danger ignored');
});
