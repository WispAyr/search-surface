// Crosspoint-sourced wind / warnings / NOTAMs for the drone planner (stubbed Crosspoint, no network).
const test = require('node:test');
const assert = require('node:assert');
const xp = require('../drone/crosspoint');
const { planMission } = require('../drone/planner');
const { normaliseWind } = require('../drone/wind');

const NOW = Date.UTC(2026, 11, 14, 1, 0);
const iso = (ms) => new Date(ms).toISOString();
const metarTime = (ms) => { const d = new Date(ms); const p = (n) => String(n).padStart(2, '0'); return d.getUTCFullYear() + '/' + p(d.getUTCMonth() + 1) + '/' + p(d.getUTCDate()) + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()); };
const EGPK = (over = {}) => ({ station: 'EGPK', time: '140020Z', wind_direction: 190, wind_speed: 12, wind_gust: null, wind_unit: 'KT', issued_utc: metarTime(NOW - 40 * 60000), airport_lat: 55.5094, airport_lon: -4.5867, ...over });
// Routes with query strings (/warnings/at?…, /notams?bbox=…) match on the path before '?'.
const stub = (routes) => xp.makeClient({ now: () => NOW, fetchJson: async (path) => { const r = routes[path] ?? routes[path.split('?')[0]]; if (r instanceof Error) throw r; if (r === undefined) throw new Error('Crosspoint ' + path + ' HTTP 404'); return { body: r, cacheAgeS: 0 }; } });
const FIELD = { type: 'Polygon', coordinates: [[[-4.6300, 55.4600], [-4.6253, 55.4600], [-4.6253, 55.4618], [-4.6300, 55.4618], [-4.6300, 55.4600]]] };

test('wind comes from the nearest fresh Crosspoint METAR, scaled to flight height, with age and station', async () => {
  const c = stub({ '/metar': { EGPK: EGPK(), EGPF: EGPK({ station: 'EGPF', airport_lat: 55.87, airport_lon: -4.43, wind_speed: 30 }) } });
  const w = await c.wind(-4.63, 55.46, 60);
  assert.equal(w.provider, 'crosspoint'); assert.equal(w.station, 'EGPK');
  assert.equal(w.from_deg, 190);
  const surface = 12 * 0.514444;
  assert.ok(Math.abs(w.speed_ms - surface * Math.pow(6, 0.22)) < 0.01, String(w.speed_ms));
  assert.equal(w.age_s, 40 * 60);
  assert.ok(Math.abs(w.gust_ms - w.speed_ms * 1.5) < 0.01); // no gust reported -> estimated, and says so
  assert.match(w.note, /gust estimated/);
  assert.match(w.source, /Crosspoint METAR EGPK/);
  assert.equal(normaliseWind(w).station, 'EGPK'); // provenance survives normaliseWind
});

test('TAF gust covering now raises the gust', async () => {
  const c = stub({ '/metar': { EGPK: EGPK() }, '/taf/EGPK': { available: true, issued: iso(NOW - 3600e3), periods: [{ from: iso(NOW - 3600e3), to: iso(NOW + 3600e3), change: 'TEMPO', gust_kt: 30 }, { from: iso(NOW + 5 * 3600e3), to: iso(NOW + 9 * 3600e3), gust_kt: 50 }] } });
  const w = await c.wind(-4.63, 55.46, 10);
  assert.ok(Math.abs(w.gust_ms - 30 * 0.514444) < 0.01, String(w.gust_ms)); // the later 50 kt period is ignored
  assert.match(w.source, /TAF gust/);
});

test('stale METAR, no station in range, or variable direction are errors (caller must fall back visibly)', async () => {
  await assert.rejects(stub({ '/metar': { EGPK: EGPK({ issued_utc: metarTime(NOW - 4 * 3600e3) }) } }).wind(-4.63, 55.46, 60), /stale/);
  await assert.rejects(stub({ '/metar': { EGPK: EGPK() } }).wind(-1.5, 52.5, 60), /no METAR station within/);
  await assert.rejects(stub({ '/metar': { EGPK: EGPK({ wind_direction: null }) } }).wind(-4.63, 55.46, 60), /stale|no fixed/);
  await assert.rejects(stub({ '/metar': new Error('Crosspoint /metar HTTP 502') }).wind(-4.63, 55.46, 60), /502/);
});

test('windProvider falls back to Open-Meteo with the reason, and the plan shows a visible warning + data source', async () => {
  const client = stub({ '/metar': new Error('Crosspoint /metar HTTP 502'), '/warnings/at': { warnings: [], available: true, fetched_at: iso(NOW - 120e3), max_age_s: 900, stale: false }, '/notams': { notams: [], fetched_at: iso(NOW - 600e3), pib_issued: iso(NOW - 1800e3), stale: false, origin: 'nats' } });
  const fb = async () => ({ speed_ms: 5, gust_ms: 8, from_deg: 200, height_m: 60, source: 'Open-Meteo forecast', at: iso(NOW) });
  const plan = await planMission('grid', { polygon: FIELD }, { terrain_follow: false }, { wind: xp.windProvider(client, fb) });
  assert.equal(plan.wind.provider, 'open-meteo');
  await xp.applyExternal(plan, client, { source: { generated: '2026-12-14' } });
  assert.ok(plan.warnings.some((w) => w.code === 'wind_fallback' && /502/.test(w.message)));
  const wind = plan.data_sources.find((d) => d.key === 'wind');
  assert.equal(wind.status, 'fallback'); assert.equal(wind.provider, 'open-meteo');
  assert.ok(plan.data_sources.some((d) => d.key === 'airspace' && d.status === 'fallback'));
  assert.ok(plan.warnings.some((w) => w.code === 'airspace_local'));
});

test('without the Crosspoint wind forecast, METAR/TAF wind drives the plan as a visible fallback, with its age', async () => {
  const client = stub({ '/metar': { EGPK: EGPK() }, '/warnings/at': { warnings: [], available: true, fetched_at: iso(NOW - 60e3), max_age_s: 900, stale: false }, '/notams': { notams: [], fetched_at: iso(NOW - 60e3), pib_issued: iso(NOW - 1200e3), pib_age_s: 1200, stale: false, origin: 'nats' } });
  const plan = await planMission('grid', { polygon: FIELD }, { terrain_follow: false }, { wind: xp.windProvider(client, async () => { throw new Error('should not be called'); }) });
  await xp.applyExternal(plan, client, null);
  const ds = Object.fromEntries(plan.data_sources.map((d) => [d.key, d]));
  assert.equal(ds.wind.status, 'fallback'); assert.equal(ds.wind.provider, 'Crosspoint METAR/TAF'); assert.equal(ds.wind.age_s, 2400);
  assert.equal(ds.warnings.status, 'ok'); assert.equal(ds.notams.status, 'ok'); assert.equal(ds.notams.pib_age_s, 1200);
  assert.ok(plan.warnings.some((w) => w.code === 'wind_fallback' && /forecast unavailable/.test(w.message)));
  assert.equal(plan.wind.station, 'EGPK');
});

test('Met Office warnings: amber at a route point is a danger warning; stale is flagged from the stale field', async () => {
  const amber = { id: 'w1', severity: 'amber', weather: 'Wind', label: 'AMBER · Wind', region_name: 'SW Scotland' };
  const mk = (over) => stub({ '/metar': { EGPK: EGPK() }, '/warnings/at': { warnings: [amber], available: true, fetched_at: iso(NOW - 60e3), max_age_s: 900, stale: false, ...over }, '/notams': { notams: [], fetched_at: iso(NOW), pib_issued: iso(NOW), stale: false, origin: 'nats' } });
  const plan = await planMission('grid', { polygon: FIELD }, { terrain_follow: false, wind: { speed_ms: 2, gust_ms: 3, from_deg: 0 } });
  await xp.applyExternal(plan, mk({}), null);
  const mw = plan.warnings.filter((w) => w.code === 'met_warning');
  assert.equal(mw.length, 1); assert.equal(mw[0].level, 'danger'); assert.match(mw[0].message, /AMBER/);
  const plan2 = await planMission('grid', { polygon: FIELD }, { terrain_follow: false, wind: { speed_ms: 2, gust_ms: 3, from_deg: 0 } });
  await xp.applyExternal(plan2, mk({ stale: true }), null);
  assert.ok(plan2.warnings.some((w) => w.code === 'warnings_stale'));
  assert.equal(plan2.data_sources.find((d) => d.key === 'warnings').status, 'stale');
});

test('NOTAM geometry: polygon, circle and coarse Q-circle are parsed from the text', () => {
  const poly = xp.notamGeometry({ message: 'RESTRICTED AREA (TEMPORARY) INSTALLED FOR UAS ONLY WI AREA BOUNDED BY 522852N 0015455W - 522856N 0015446W - 522900N 0015500W' });
  assert.equal(poly.kind, 'polygon'); assert.equal(poly.ring.length, 4);
  assert.ok(Math.abs(poly.ring[0][1] - (52 + 28 / 60 + 52 / 3600)) < 1e-6 && poly.ring[0][0] < 0);
  const circ = xp.notamGeometry({ message: 'TEMPO DANGER AREA INSTALLED WI 1.65NM RADIUS OF 523022N 0015244W (ASTON)' });
  assert.equal(circ.kind, 'circle'); assert.ok(Math.abs(circ.rM - 1.65 * 1852) < 1);
  assert.equal(xp.notamGeometry({ message: 'NO COORDS', lat: 55.5, lon: -4.6, radius_nm: 5 }).kind, 'q-circle');
  assert.equal(xp.notamGeometry({ message: 'FIR WIDE', lat: 55.5, lon: -4.6, radius_nm: 999 }), null);
});

test('NOTAMs: an active QRT over the route blocks; QW warns; coarse Q-circle QRT only warns; expired/other-height/outside are ignored', async () => {
  const around = (lon, lat, d = 0.004) => 'WI AREA BOUNDED BY ' + [[lon - d, lat - d], [lon + d, lat - d], [lon + d, lat + d], [lon - d, lat + d]].map(([x, y]) => { const f = (v, w, dg) => { const a = Math.abs(v), D = Math.floor(a), M = Math.floor((a - D) * 60), S = Math.round(((a - D) * 60 - M) * 60); return String(D).padStart(dg, '0') + String(M).padStart(2, '0') + String(S).padStart(2, '0') + w; }; return f(y, y < 0 ? 'S' : 'N', 2) + ' ' + f(x, x < 0 ? 'W' : 'E', 3); }).join(' - ');
  const base = { fir: 'EGPX', lower: '0', upper: '4', valid_from: '2612010000', valid_to: '2612312359', active: true };
  const here = { lon: -4.6277, lat: 55.4609 };
  const list = [
    { ...base, id: 'A1/26', location: 'EGPK', q_code: 'QRTCA', message: 'RESTRICTED AREA (TEMPORARY) ' + around(here.lon, here.lat), lat: here.lat, lon: here.lon, radius_nm: 1 },
    { ...base, id: 'A2/26', location: 'EGPK', q_code: 'QWULW', message: 'UAS OPR ' + around(here.lon, here.lat), lat: here.lat, lon: here.lon, radius_nm: 1 },
    { ...base, id: 'A3/26', location: 'EGPK', q_code: 'QRTCA', message: 'RESTRICTED AREA TEMPORARY, NO COORDINATES', lat: here.lat, lon: here.lon, radius_nm: 2 },
    { ...base, id: 'A4/26', location: 'EGPK', q_code: 'QRTCA', message: 'EXPIRED ' + around(here.lon, here.lat), valid_to: '2612010100', lat: here.lat, lon: here.lon, radius_nm: 1 },
    { ...base, id: 'A5/26', location: 'EGPK', q_code: 'QRTCA', message: 'HIGH ' + around(here.lon, here.lat), lower: '50', upper: '150', lat: here.lat, lon: here.lon, radius_nm: 1 },
    { ...base, id: 'A6/26', location: 'EGBB', q_code: 'QRTCA', message: 'ELSEWHERE ' + around(-1.9, 52.5), lat: 52.5, lon: -1.9, radius_nm: 1 },
    { ...base, id: 'A7/26', location: 'EGPK', q_code: 'QOBCE', message: 'CRANE ' + around(here.lon, here.lat), lat: here.lat, lon: here.lon, radius_nm: 1 },
  ];
  const client = stub({ '/metar': { EGPK: EGPK() }, '/warnings/at': { warnings: [], available: true, fetched_at: iso(NOW), max_age_s: 900, stale: false }, '/notams': { notams: list, fetched_at: iso(NOW - 120e3), pib_issued: iso(NOW - 1800e3), stale: false, origin: 'nats' } });
  const plan = await planMission('grid', { polygon: FIELD }, { terrain_follow: false, wind: { speed_ms: 2, gust_ms: 3, from_deg: 0 } });
  await xp.applyExternal(plan, client, null);
  assert.deepEqual(plan.notams.map((n) => n.id + ':' + n.level).sort(), ['A1/26:block', 'A2/26:warn', 'A3/26:warn']);
  assert.ok(plan.blocked); assert.ok(plan.blocks.some((b) => b.code === 'notam' && b.airspace === 'A1/26'));
});

test('missing NOTAMs / warnings are loud, never silent', async () => {
  const client = stub({ '/warnings/at': new Error('Crosspoint /warnings/at HTTP 502'), '/notams': new Error('Crosspoint /notams HTTP 502') });
  const plan = await planMission('grid', { polygon: FIELD }, { terrain_follow: false, wind: { speed_ms: 2, gust_ms: 3, from_deg: 0 } });
  await xp.applyExternal(plan, client, null);
  assert.ok(plan.warnings.some((w) => w.code === 'notam_unavailable' && w.level === 'danger' && /NOT checked/.test(w.message)));
  assert.ok(plan.warnings.some((w) => w.code === 'warnings_unavailable'));
  assert.equal(plan.data_sources.find((d) => d.key === 'notams').status, 'missing');
  assert.equal(plan.data_sources.find((d) => d.key === 'warnings').status, 'missing');
  // stale NOTAM feed
  const stale = stub({ '/warnings/at': { warnings: [], available: true, fetched_at: iso(NOW), max_age_s: 900, stale: false }, '/notams': { notams: [], fetched_at: iso(NOW - 9 * 3600e3), pib_issued: iso(NOW - 9 * 3600e3), stale: true, origin: 'nats' } });
  const p2 = await planMission('grid', { polygon: FIELD }, { terrain_follow: false, wind: { speed_ms: 2, gust_ms: 3, from_deg: 0 } });
  await xp.applyExternal(p2, stale, null);
  assert.ok(p2.warnings.some((w) => w.code === 'notam_stale')); assert.equal(p2.data_sources.find((d) => d.key === 'notams').status, 'stale');
});
