// Crosspoint point warnings (/warnings/at) and shaped NOTAMs (/notams?bbox&kind=uas) for the drone planner.
const test = require('node:test');
const assert = require('node:assert');
const xp = require('../drone/crosspoint');
const { planMission } = require('../drone/planner');

const NOW = Date.UTC(2026, 11, 14, 1, 0);
const iso = (ms) => new Date(ms).toISOString();
const FRESH = { fetched_at: iso(NOW - 60e3), source_issued_at: iso(NOW - 120e3), max_age_s: 900, stale: false, age_s: 60 };
const FIELD = { type: 'Polygon', coordinates: [[[-4.6300, 55.4600], [-4.6253, 55.4600], [-4.6253, 55.4618], [-4.6300, 55.4618], [-4.6300, 55.4600]]] };
const calls = [];
function stub(handler) {
  calls.length = 0;
  return xp.makeClient({ now: () => NOW, fetchJson: async (path) => { calls.push(path); const r = await handler(path); if (r instanceof Error) throw r; if (r === undefined) throw new Error('Crosspoint ' + path + ' HTTP 404'); return { body: r, cacheAgeS: 0 }; } });
}
const plan0 = () => planMission('grid', { polygon: FIELD }, { terrain_follow: false, wind: { speed_ms: 2, gust_ms: 3, from_deg: 0 } });
const warnBody = (warnings, over = {}) => ({ lat: 55.46, lon: -4.63, count: warnings.length, warnings, max_severity: null, available: true, ...FRESH, ...over });
const notamBody = (notams, over = {}) => ({ notams, total: notams.length, fetched_at: iso(NOW - 300e3), pib_issued: iso(NOW - 1800e3), source_issued_at: iso(NOW - 1800e3), pib_age_s: 1800, max_age_s: 10800, stale: false, origin: 'nats', filter: { kind: 'uas' }, ...over });

test('warnings: /warnings/at is queried at the launches, centroid and route samples; duplicates merge; amber is danger', async () => {
  const amber = { id: 'w1', severity: 'amber', weather: 'Wind', label: 'AMBER · Wind', region_name: 'SW Scotland', valid_to: '2026-12-14T18:00:00Z' };
  let n = 0;
  const c = stub((p) => p.startsWith('/warnings/at?') ? warnBody(n++ % 2 ? [amber] : [amber]) : p.startsWith('/notams?') ? notamBody([]) : undefined);
  const plan = await plan0();
  await xp.applyExternal(plan, c, null);
  const wcalls = calls.filter((p) => p.startsWith('/warnings/at?'));
  assert.ok(wcalls.length >= 3, 'launches + centroid + samples: ' + wcalls.length);
  assert.ok(wcalls.every((p) => /^\/warnings\/at\?lat=55\.\d{5}&lon=-4\.\d{5}$/.test(p)), wcalls[0]);
  assert.ok(!calls.some((p) => p.startsWith('/warnings/geo')), 'old warnings map is not used');
  const mw = plan.warnings.filter((w) => w.code === 'met_warning');
  assert.equal(mw.length, 1); assert.equal(mw[0].level, 'danger'); assert.match(mw[0].message, /AMBER/); assert.match(mw[0].message, /Valid until 2026-12-14 18:00Z/);
  const ds = plan.data_sources.find((d) => d.key === 'warnings');
  assert.equal(ds.status, 'ok'); assert.equal(ds.fetched_at, FRESH.fetched_at); assert.equal(ds.points_checked, wcalls.length);
});

test('warnings: stale flag and fetched_at drive the data-source status; available:false is missing', async () => {
  const c = stub((p) => p.startsWith('/warnings/at?') ? warnBody([], { stale: true, fetched_at: iso(NOW - 2 * 3600e3), age_s: 7200 }) : p.startsWith('/notams?') ? notamBody([]) : undefined);
  const plan = await plan0();
  await xp.applyExternal(plan, c, null);
  const ds = plan.data_sources.find((d) => d.key === 'warnings');
  assert.equal(ds.status, 'stale'); assert.equal(ds.stale, true); assert.equal(ds.age_s, 7200);
  assert.ok(plan.warnings.some((w) => w.code === 'warnings_stale' && /120 min/.test(w.message)));

  const c2 = stub((p) => p.startsWith('/warnings/at?') ? { warnings: [], available: false, stale: true, fetched_at: null } : p.startsWith('/notams?') ? notamBody([]) : undefined);
  const p2 = await plan0();
  await xp.applyExternal(p2, c2, null);
  assert.equal(p2.data_sources.find((d) => d.key === 'warnings').status, 'missing');
  assert.ok(p2.warnings.some((w) => w.code === 'warnings_unavailable'));
});

test('warningPoints includes every launch and the route centroid', async () => {
  const plan = await plan0();
  const pts = xp.warningPoints(plan);
  for (const l of plan.launches) assert.ok(pts.some((p) => p[0] === l.lon && p[1] === l.lat));
  assert.ok(pts.length >= plan.launches.length + 1);
});

const sq = (lon, lat, d) => [[[lon - d, lat - d], [lon + d, lat - d], [lon + d, lat + d], [lon - d, lat + d], [lon - d, lat - d]]];
const poly = (lon, lat, d, exact = true) => ({ type: 'Polygon', coordinates: sq(lon, lat, d), exact, from: exact ? 'text' : 'q-line' });
const circle = (lon, lat, rM, exact = true) => ({ type: 'Circle', center: [lon, lat], radius_m: rM, exact, from: exact ? 'text' : 'q-line' });
const NB = { location: 'EGPK', lower: '0', upper: '4', valid_from_utc: '2026-12-01T00:00:00Z', valid_to_utc: '2026-12-31T23:59:00Z', active: true, uas: true };

test('NOTAMs: route bbox + kind=uas requested; exact QRT polygon blocks, QW warns, coarse Q-line QRT warns; expired/future/high/outside ignored; duplicates merged', async () => {
  const here = { lon: -4.6277, lat: 55.4609 };
  const list = [
    { ...NB, id: 'A1/26', q_code: 'QRTCA', message: 'RESTRICTED AREA (TEMPORARY)', geometry: poly(here.lon, here.lat, 0.004) },
    { ...NB, id: 'A1/26', q_code: 'QRTCA', message: 'RESTRICTED AREA (TEMPORARY) duplicate row', geometry: poly(here.lon, here.lat, 0.004) },
    { ...NB, id: 'A2/26', q_code: 'QWULW', message: 'UAS OPR', geometry: circle(here.lon, here.lat, 500) },
    { ...NB, id: 'A3/26', q_code: 'QRTCA', message: 'RESTRICTED, Q-line circle only', geometry: circle(here.lon, here.lat, 3704, false) },
    { ...NB, id: 'A4/26', q_code: 'QRTCA', message: 'EXPIRED', valid_to_utc: '2026-12-01T01:00:00Z', geometry: poly(here.lon, here.lat, 0.004) },
    { ...NB, id: 'A5/26', q_code: 'QRTCA', message: 'HIGH', lower: '50', upper: '150', geometry: poly(here.lon, here.lat, 0.004) },
    { ...NB, id: 'A6/26', q_code: 'QRPCA', message: 'ELSEWHERE', geometry: poly(-1.9, 52.5, 0.01) },
    { ...NB, id: 'A7/26', q_code: 'QOBCE', message: 'CRANE', geometry: poly(here.lon, here.lat, 0.004) },
    { ...NB, id: 'A8/26', q_code: 'QRRCA', message: 'FUTURE, after the flight window', valid_from_utc: '2026-12-20T00:00:00Z', geometry: poly(here.lon, here.lat, 0.004) },
  ];
  const c = stub((p) => p.startsWith('/warnings/at?') ? warnBody([]) : p.startsWith('/notams?') ? notamBody(list) : undefined);
  const plan = await plan0();
  await xp.applyExternal(plan, c, null);
  const nc = calls.find((p) => p.startsWith('/notams'));
  assert.match(nc, /^\/notams\?bbox=-?\d+\.\d{5},-?\d+\.\d{5},-?\d+\.\d{5},-?\d+\.\d{5}&kind=uas$/);
  const [w, s, e, nn] = nc.split('bbox=')[1].split('&')[0].split(',').map(Number);
  for (const p of plan.waypoints) assert.ok(p.lon > w && p.lon < e && p.lat > s && p.lat < nn);
  assert.deepEqual(plan.notams.map((x) => x.id + ':' + x.level).sort(), ['A1/26:block', 'A2/26:warn', 'A3/26:warn']);
  assert.ok(plan.blocked); assert.ok(plan.blocks.some((b) => b.code === 'notam' && b.airspace === 'A1/26'));
  const ds = plan.data_sources.find((d) => d.key === 'notams');
  assert.equal(ds.status, 'ok'); assert.equal(ds.pib_age_s, 1800);
});

test('NOTAMs: a restriction crossed by a leg between waypoints is caught; one starting during the flight window counts', async () => {
  const route = { pts: [[-4.630, 55.460], [-4.620, 55.460]], segs: [[[-4.630, 55.460], [-4.620, 55.460]]] };
  const thin = { kind: 'polygon', polys: [sq(-4.625, 55.460, 0.0005)] }; // between the two points, contains neither
  assert.ok(xp.routeHitsShape(thin, route));
  assert.ok(!xp.routeHitsShape({ kind: 'polygon', polys: [sq(-4.625, 55.470, 0.0005)] }, route));
  assert.ok(xp.routeHitsShape({ kind: 'circle', c: [-4.625, 55.4605], rM: 60 }, route));
  assert.ok(!xp.routeHitsShape({ kind: 'circle', c: [-4.625, 55.4650], rM: 60 }, route));

  const plan = await plan0();
  const wps = plan.waypoints;
  const a = wps[0], b = wps[1];
  const mid = [(a.lon + b.lon) / 2, (a.lat + b.lat) / 2];
  const list = [{ ...NB, id: 'B1/26', q_code: 'QRPCA', message: 'PROHIBITED', valid_from_utc: iso(NOW + 20 * 60e3), geometry: circle(mid[0], mid[1], 3) }];
  const c = stub((p) => p.startsWith('/warnings/at?') ? warnBody([]) : p.startsWith('/notams?') ? notamBody(list) : undefined);
  await xp.applyExternal(plan, c, null);
  const hit = plan.notams.find((x) => x.id === 'B1/26');
  assert.ok(hit, 'leg intersection'); assert.equal(hit.level, 'block'); assert.equal(hit.starts_later, true);
  assert.ok(plan.blocks.some((x) => /during the planned flight window/.test(x.message)));
});

test('NOTAMs: stale flag from Crosspoint marks the source stale; failures are loud', async () => {
  const c = stub((p) => p.startsWith('/warnings/at?') ? warnBody([]) : p.startsWith('/notams?') ? notamBody([], { stale: true, pib_issued: iso(NOW - 9 * 3600e3) }) : undefined);
  const plan = await plan0();
  await xp.applyExternal(plan, c, null);
  assert.equal(plan.data_sources.find((d) => d.key === 'notams').status, 'stale');
  assert.ok(plan.warnings.some((w) => w.code === 'notam_stale'));

  const bad = stub((p) => new Error('Crosspoint ' + p.split('?')[0] + ' HTTP 502'));
  const p2 = await plan0();
  await xp.applyExternal(p2, bad, null);
  assert.ok(p2.warnings.some((w) => w.code === 'notam_unavailable' && w.level === 'danger' && /NOT checked/.test(w.message)));
  assert.ok(p2.warnings.some((w) => w.code === 'warnings_unavailable'));
  assert.equal(p2.data_sources.find((d) => d.key === 'notams').status, 'missing');
  assert.equal(p2.data_sources.find((d) => d.key === 'warnings').status, 'missing');
});

test('shapeOf: exact polygon/circle vs coarse Q-line; falls back to text parsing when no shape', () => {
  assert.equal(xp.shapeOf({ geometry: poly(-4.6, 55.4, 0.01) }).kind, 'polygon');
  assert.equal(xp.shapeOf({ geometry: circle(-4.6, 55.4, 900) }).kind, 'circle');
  assert.equal(xp.shapeOf({ geometry: circle(-4.6, 55.4, 9000, false) }).kind, 'q-circle');
  assert.equal(xp.shapeOf({ message: 'TEMPO DANGER AREA INSTALLED WI 1.65NM RADIUS OF 523022N 0015244W', lat: 52.5, lon: -1.9, radius_nm: 2 }).kind, 'circle');
  assert.equal(xp.shapeOf({ message: 'FIR WIDE', lat: 55.5, lon: -4.6, radius_nm: 999 }), null);
});
