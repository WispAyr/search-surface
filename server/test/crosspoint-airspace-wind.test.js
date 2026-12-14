// Crosspoint /wind/forecast and /airspace/uk for the drone planner (stubbed Crosspoint, no network).
const test = require('node:test');
const assert = require('node:assert');
const xp = require('../drone/crosspoint');
const { planMission } = require('../drone/planner');
const { checkAirspace } = require('../drone/airspace');

const NOW = Date.UTC(2026, 11, 14, 1, 0);
const iso = (ms) => new Date(ms).toISOString();
const hr = (ms) => new Date(ms).toISOString().slice(0, 13) + ':00Z';
const metarTime = (ms) => { const d = new Date(ms); const p = (n) => String(n).padStart(2, '0'); return d.getUTCFullYear() + '/' + p(d.getUTCMonth() + 1) + '/' + p(d.getUTCDate()) + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()); };
const EGPK = (over = {}) => ({ station: 'EGPK', time: '140020Z', wind_direction: 190, wind_speed: 12, wind_gust: null, wind_unit: 'KT', issued_utc: metarTime(NOW - 40 * 60000), airport_lat: 55.5094, airport_lon: -4.5867, ...over });
const stub = (routes) => xp.makeClient({ now: () => NOW, fetchJson: async (path) => { const r = routes[path] ?? routes[path.split('?')[0]]; if (r instanceof Error) throw r; if (r === undefined) throw new Error('Crosspoint ' + path.split('?')[0] + ' HTTP 404'); return { body: r, cacheAgeS: 0 }; } });
const noFallback = async () => { throw new Error('Open-Meteo should not be called'); };
const hour = (t, s10, s80, s120, g10, d = 210) => ({ t, wind_ms: { h10: s10, h80: s80, h120: s120 }, dir_deg: { h10: d, h80: d + 2, h120: d + 2 }, gust_ms: { h10: g10 } });
const forecast = (hours, over = {}) => ({ schema: 'weather.wind.point@1', heights_m: [10, 80, 120], model: 'open-meteo best_match', hours, fetched_at: iso(NOW - 5 * 60e3), source_issued_at: null, max_age_s: 3600, stale: false, age_s: 300, ...over });
const HOURS = [hour(hr(NOW), 6, 12, 14, 9), hour(hr(NOW + 3600e3), 7, 13, 15, 10), hour(hr(NOW + 2 * 3600e3), 5, 9, 10, 8)];

test('wind forecast: interpolated to flight height between 10/80/120 m, worst hour in the window, freshness from fetched_at', async () => {
  const c = stub({ '/wind/forecast': forecast(HOURS), '/metar': new Error('Crosspoint /metar HTTP 502') });
  const w = await c.windForecast(-4.63, 55.46, 45);
  // 45 m is halfway between 10 and 80: hour 2 (7 -> 13) gives 10
  assert.ok(Math.abs(w.speed_ms - 10) < 1e-9, String(w.speed_ms));
  assert.ok(Math.abs(w.gust_ms - 10 * (10 / 7)) < 1e-9, String(w.gust_ms));
  assert.equal(w.from_deg, 212); // 80 m direction at/above 45 m
  assert.equal(w.provider, 'crosspoint'); assert.equal(w.age_s, 300);
  const w100 = await stub({ '/wind/forecast': forecast(HOURS) }).windForecast(-4.63, 55.46, 100);
  assert.ok(Math.abs(w100.speed_ms - (13 + (15 - 13) * 0.5)) < 1e-9);
  // source_issued_at null does not make it stale; an old fetched_at does
  await assert.rejects(stub({ '/wind/forecast': forecast(HOURS, { fetched_at: iso(NOW - 2 * 3600e3) }) }).windForecast(-4.63, 55.46, 60), /stale/);
  await assert.rejects(stub({ '/wind/forecast': forecast(HOURS, { stale: true }) }).windForecast(-4.63, 55.46, 60), /stale/);
  await assert.rejects(stub({ '/wind/forecast': { available: false, hours: [] } }).windForecast(-4.63, 55.46, 60), /unavailable|no forecast/);
});

test('windProvider: forecast is primary; the higher of forecast and METAR/TAF is kept; plan uses it for timing and RTH', async () => {
  // METAR 30 kt (15.4 m/s) scaled, gust from TAF 40 kt: higher than the forecast -> METAR/TAF values win
  const strong = stub({ '/wind/forecast': forecast(HOURS), '/metar': { EGPK: EGPK({ wind_speed: 30 }) }, '/taf/EGPK': { available: true, issued: iso(NOW - 3600e3), periods: [{ from: iso(NOW - 3600e3), to: iso(NOW + 6 * 3600e3), gust_kt: 40 }] } });
  const a = await xp.windProvider(strong, noFallback)(-4.63, 55.46, 60);
  const mt = await strong.wind(-4.63, 55.46, 60);
  assert.equal(a.provider, 'crosspoint');
  assert.ok(Math.abs(a.gust_ms - mt.gust_ms) < 1e-9 && Math.abs(a.speed_ms - mt.speed_ms) < 1e-9, JSON.stringify([a.speed_ms, a.gust_ms, mt.speed_ms, mt.gust_ms]));
  assert.match(a.note, /METAR\/TAF is higher/);
  // calm METAR -> forecast values kept
  const calm = stub({ '/wind/forecast': forecast(HOURS), '/metar': { EGPK: EGPK({ wind_speed: 3 }) } });
  const b = await xp.windProvider(calm, noFallback)(-4.63, 55.46, 60);
  const f = await calm.windForecast(-4.63, 55.46, 60);
  assert.ok(Math.abs(b.speed_ms - f.speed_ms) < 1e-9); assert.ok(b.gust_ms >= f.gust_ms - 1e-9);
  const plan = await planMission('grid', { polygon: FIELD }, { terrain_follow: false }, { wind: xp.windProvider(calm, noFallback) });
  assert.equal(plan.wind.provider, 'crosspoint');
  await xp.applyExternal(plan, stub({ '/warnings/at': { warnings: [], available: true, stale: false }, '/notams': { notams: [], stale: false } }), null);
  const ds = plan.data_sources.find((d) => d.key === 'wind');
  assert.equal(ds.status, 'ok'); assert.equal(ds.provider, 'Crosspoint forecast');
});
const FIELD = { type: 'Polygon', coordinates: [[[-4.6300, 55.4600], [-4.6253, 55.4600], [-4.6253, 55.4618], [-4.6300, 55.4618], [-4.6300, 55.4600]]] };

test('windProvider: stale forecast falls back to METAR/TAF power law visibly, then Open-Meteo visibly', async () => {
  const c = stub({ '/wind/forecast': forecast(HOURS, { stale: true }), '/metar': { EGPK: EGPK() } });
  const w = await xp.windProvider(c, noFallback)(-4.63, 55.46, 60);
  assert.equal(w.provider, 'crosspoint-metar'); assert.match(w.fallback_reason, /stale/);
  const plan = await planMission('grid', { polygon: FIELD }, { terrain_follow: false }, { wind: xp.windProvider(c, noFallback) });
  await xp.applyExternal(plan, c, null);
  assert.ok(plan.warnings.some((x) => x.code === 'wind_fallback' && /METAR\/TAF/.test(x.message)));
  assert.equal(plan.data_sources.find((d) => d.key === 'wind').status, 'fallback');
  const c2 = stub({ '/wind/forecast': new Error('Crosspoint /wind/forecast HTTP 502'), '/metar': new Error('Crosspoint /metar HTTP 502') });
  const w2 = await xp.windProvider(c2, async () => ({ speed_ms: 5, gust_ms: 8, from_deg: 200, height_m: 60, source: 'Open-Meteo forecast' }))(-4.63, 55.46, 60);
  assert.equal(w2.provider, 'open-meteo'); assert.match(w2.fallback_reason, /502/);
});

// ── airspace ──
const EGPK_GRID = { type: 'Polygon', coordinates: [[[-4.590, 55.508], [-4.585, 55.508], [-4.585, 55.511], [-4.590, 55.511], [-4.590, 55.508]]] };
const box = (a, b, c, d) => ({ type: 'Polygon', coordinates: [[[a, b], [c, b], [c, d], [a, d], [a, b]]] });
const zone = (designator, name, kind, geometry, lower = { ft: 0, ref: 'SFC' }) => ({ type: 'Feature', properties: { designator, name, kind, lower, upper: { ft: 2000, ref: 'AGL' }, exact: true }, geometry });
const feed = (features, over = {}) => ({ type: 'FeatureCollection', schema: 'air.uk.airspace@1', source: 'NATS UK AIS UAS Flight Restrictions', cycle: '2026-11-26', effective_to: '2026-12-24T00:00:00Z', features, count: features.length, fetched_at: iso(NOW - 20 * 60e3), source_issued_at: '2026-11-26T00:00:00Z', max_age_s: 2592000, stale: false, ...over });
const base = { '/warnings/at': { warnings: [], available: true, stale: false }, '/notams': { notams: [], stale: false } };

async function planned(poly, takeoff) {
  const plan = await planMission('grid', { polygon: poly }, { terrain_follow: false, wind: { speed_ms: 2, gust_ms: 3, from_deg: 0 }, ...(takeoff ? { takeoff } : {}) });
  const air = checkAirspace(plan);
  plan.airspace = air.airspace; plan.airspace_source = air.source;
  plan.warnings.push(...air.warnings); plan.blocks = [...(plan.blocks || []), ...air.blocks];
  return { plan, air };
}

test('airspace: Crosspoint /airspace/uk with the padded route bbox is primary; Prestwick FRZ blocks; AIRAC cycle shown', async () => {
  const { plan, air } = await planned(EGPK_GRID, [-4.5875, 55.509]);
  const calls = [];
  const c = xp.makeClient({ now: () => NOW, fetchJson: async (p) => { calls.push(p); const k = p.split('?')[0]; const r = k === '/airspace/uk' ? feed([zone('EGR5U004A', 'PRESTWICK', 'FRZ', box(-4.62, 55.49, -4.55, 55.53)), zone('EGD219H', 'RPAS CORRIDOR', 'DANGER', box(-5, 55, -4, 56), { ft: 50000, ref: 'FL', fl: 500 })]) : base[k]; if (!r) throw new Error('404'); return { body: r }; } });
  await xp.applyExternal(plan, c, air);
  const ac = calls.find((p) => p.startsWith('/airspace/uk'));
  assert.match(ac, /^\/airspace\/uk\?bbox=-?\d+\.\d{5},-?\d+\.\d{5},-?\d+\.\d{5},-?\d+\.\d{5}$/);
  assert.ok(plan.blocked);
  assert.ok(plan.blocks.some((b) => b.code === 'airspace' && /PRESTWICK/.test(b.airspace) && b.type === 'FRZ'), JSON.stringify(plan.blocks));
  assert.ok(!plan.blocks.some((b) => /ATZ EGPK/.test(b.airspace || '')), 'local ATZ block replaced by the feed result');
  assert.ok(!plan.airspace.some((h) => /RPAS/.test(h.name)), 'FL500 danger area ignored');
  const ds = plan.data_sources.find((d) => d.key === 'airspace');
  assert.equal(ds.status, 'ok'); assert.equal(ds.provider, 'crosspoint'); assert.equal(ds.cycle, '2026-11-26'); assert.equal(ds.next_cycle, '2026-12-24');
  assert.match(ds.detail, /AIRAC 2026-11-26, next cycle 2026-12-24/);
  assert.ok(!plan.warnings.some((w) => w.code === 'airspace_local'));
  assert.equal(plan.airspace_source.provider, 'crosspoint');
});

test('airspace: a zone crossed only by a leg between waypoints is caught; restricted blocks, danger warns; Ayrshire field clear of FRZ', async () => {
  const plan = await planMission('waypoint', { points: [[-4.40, 55.32], [-4.30, 55.32]] }, { terrain_follow: false, takeoff: [-4.40, 55.32], wind: { speed_ms: 2, gust_ms: 3, from_deg: 0 } });
  const strip = box(-4.355, 55.30, -4.345, 55.34);
  const res = xp.checkFeedAirspace(plan, feed([zone('EGR999', 'MID', 'RESTRICTED', strip)]), []);
  assert.equal(res.blocks.length, 1);
  const dres = xp.checkFeedAirspace(plan, feed([zone('EGD999', 'D', 'DANGER', strip)]), []);
  assert.equal(dres.blocks.length, 0); assert.equal(dres.warnings.length, 1);
  const { plan: p2, air } = await planned(FIELD);
  const c = stub({ ...base, '/airspace/uk': feed([zone('EGR5U004A', 'PRESTWICK', 'FRZ', box(-4.62, 55.49, -4.55, 55.53))]) });
  await xp.applyExternal(p2, c, air);
  assert.ok(!p2.blocks.some((b) => b.code === 'airspace'));
  assert.equal(p2.data_sources.find((d) => d.key === 'airspace').status, 'ok');
});

test('airspace: unavailable, stale, empty or expired feed falls back visibly to the local file', async () => {
  for (const bad of [new Error('Crosspoint /airspace/uk HTTP 502'), { available: false, features: [], stale: true }, feed([], {}), feed([zone('X', 'X', 'FRZ', box(-5, 55, -4, 56))], { stale: true }), feed([zone('X', 'X', 'FRZ', box(-5, 55, -4, 56))], { effective_to: '2026-12-01T00:00:00Z' })]) {
    const { plan, air } = await planned(EGPK_GRID, [-4.5875, 55.509]);
    await xp.applyExternal(plan, stub({ ...base, '/airspace/uk': bad }), air);
    const ds = plan.data_sources.find((d) => d.key === 'airspace');
    assert.equal(ds.status, 'fallback', JSON.stringify(bad).slice(0, 80));
    assert.ok(plan.warnings.some((w) => w.code === 'airspace_local'));
    assert.ok(plan.blocks.some((b) => b.code === 'airspace' && /EGPK/.test(b.airspace)), 'local file still blocks Prestwick');
  }
});
