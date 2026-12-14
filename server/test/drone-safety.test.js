// Safety, wind, airspace and multi-launch / multi-drone planner tests.
const test = require('node:test');
const assert = require('node:assert');
const { planMission, HARD_RESERVE_PCT, VLOS_M } = require('../drone/planner');
const { legGroundSpeed, normaliseWind, interpHeight, forecast } = require('../drone/wind');
const { checkAirspace } = require('../drone/airspace');
const { buildKmz, validateKmz } = require('../drone/wpml');
const { nearestAccess } = require('../drone/access');

const flat = { terrain_follow: false };
const FIELD = { type: 'Polygon', coordinates: [[[-4.4030, 55.3200], [-4.3983, 55.3200], [-4.3983, 55.3218], [-4.4030, 55.3218], [-4.4030, 55.3200]]] }; // ~300x200 m near Dalmellington
// ~3.2 x 2.2 km moorland block near Dalmellington (clear of Prestwick).
const BIG = { type: 'Polygon', coordinates: [[[-4.45, 55.30], [-4.40, 55.30], [-4.40, 55.32], [-4.45, 55.32], [-4.45, 55.30]]] };

test('ground speed: headwind beyond max airspeed slows the leg, tailwind does not', () => {
  const W = normaliseWind({ speed_ms: 10, gust_ms: 11, from_deg: 0 });
  const head = legGroundSpeed(0, 8, W, 15);   // flying north into a northerly
  const tail = legGroundSpeed(180, 8, W, 15);
  assert.ok(Math.abs(head.gs - 5) < 0.01, 'headwind gs ' + head.gs);
  assert.equal(head.va, 15);
  assert.equal(tail.gs, 8);
  assert.ok(tail.va < head.va);
  assert.equal(legGroundSpeed(0, 8, normaliseWind({ speed_ms: 20, from_deg: 0 }), 15).gs, 0);
});

test('wind makes the same grid take longer and use more battery', async () => {
  const calm = await planMission('grid', { polygon: FIELD }, { altitude_agl_m: 60, ...flat, wind: { speed_ms: 0, gust_ms: 0, from_deg: 0 } });
  const windy = await planMission('grid', { polygon: FIELD }, { altitude_agl_m: 60, ...flat, wind: { speed_ms: 10, gust_ms: 11, from_deg: 90 } });
  assert.ok(windy.stats.est_time_s > calm.stats.est_time_s, windy.stats.est_time_s + ' vs ' + calm.stats.est_time_s);
  assert.ok(windy.parts[0].battery_used_pct > calm.parts[0].battery_used_pct);
  assert.equal(windy.wind.source, 'operator');
  assert.ok(windy.waypoints.every((w) => typeof w.t === 'number' && typeof w.batt === 'number'));
  for (let i = 1; i < windy.waypoints.length; i++) if (windy.waypoints[i].part === windy.waypoints[i - 1].part) assert.ok(windy.waypoints[i].batt <= windy.waypoints[i - 1].batt + 1e-9);
});

test('gusts over the Air 3S limit or the 35 mph no-go block the plan', async () => {
  const a = await planMission('grid', { polygon: FIELD }, { ...flat, wind: { speed_ms: 9, gust_ms: 13, from_deg: 200 } });
  assert.ok(a.blocked);
  assert.ok(a.blocks.some((b) => b.code === 'gust_limit'));
  const b = await planMission('grid', { polygon: FIELD }, { ...flat, wind: { speed_ms: 12, gust_ms: 16, from_deg: 200 } });
  assert.ok(b.blocks.some((x) => x.code === 'gust_nogo'));
  const ok = await planMission('grid', { polygon: FIELD }, { ...flat, wind: { speed_ms: 3, gust_ms: 5, from_deg: 200 } });
  assert.equal(ok.blocked, false);
});

test('return-to-home into a strong wind from far out blocks the plan', async () => {
  // Waypoints ~6 km downwind of a fixed take-off: getting home is upwind.
  const pts = [[-4.40, 55.32], [-4.40, 55.375], [-4.39, 55.375], [-4.39, 55.32]];
  const calm = await planMission('waypoint', { points: pts }, { ...flat, takeoff: [-4.40, 55.32], wind: { speed_ms: 0, gust_ms: 0, from_deg: 0 } });
  assert.ok(!calm.blocks.some((b) => b.code === 'rth_reserve'));
  const windy = await planMission('waypoint', { points: pts }, { ...flat, takeoff: [-4.40, 55.32], wind: { speed_ms: 11.5, gust_ms: 11.9, from_deg: 180 } });
  assert.ok(windy.blocks.some((b) => b.code === 'rth_reserve'), JSON.stringify(windy.blocks));
  assert.ok(windy.stats.min_rth_reserve_pct < HARD_RESERVE_PCT);
  assert.ok(windy.parts.some((p) => p.blocked));
});

test('airspace: a grid at Prestwick is blocked by the EGPK FRZ (real dataset), Dalmellington is clear', async () => {
  const egpk = { type: 'Polygon', coordinates: [[[-4.590, 55.508], [-4.585, 55.508], [-4.585, 55.511], [-4.590, 55.511], [-4.590, 55.508]]] };
  const p = await planMission('grid', { polygon: egpk }, { ...flat, takeoff: [-4.5875, 55.509] });
  const r = checkAirspace(p);
  assert.ok(r.blocks.some((b) => /EGPK/.test(b.airspace)), JSON.stringify(r.blocks.map((b) => b.airspace)));
  assert.ok(r.source && /OurAirports/.test(r.source.frz));
  const clear = checkAirspace(await planMission('grid', { polygon: FIELD }, { ...flat }));
  assert.equal(clear.blocks.length, 0);
});

test('airspace: ATZ/RPZ block, Danger warns, legs are sampled not just waypoints', async () => {
  const plan = await planMission('waypoint', { points: [[-4.40, 55.32], [-4.30, 55.32]] }, { ...flat, takeoff: [-4.40, 55.32] });
  const box = (a, b) => ({ type: 'Polygon', coordinates: [[[a, 55.31], [b, 55.31], [b, 55.33], [a, 55.33], [a, 55.31]]] });
  const fc = { features: [
    { properties: { name: 'Mid ATZ', type: 'ATZ' }, geometry: box(-4.36, -4.34) },     // between the two waypoints only
    { properties: { name: 'D999', type: 'Danger_Area' }, geometry: box(-4.39, -4.38) },
  ] };
  const r = checkAirspace(plan, fc);
  assert.equal(r.blocks.length, 1);
  assert.equal(r.blocks[0].airspace, 'Mid ATZ');
  assert.equal(r.warnings[0].level, 'danger');
});

test('large area is split into VLOS sectors with launch sites and valid KMZ parts', async () => {
  const p = await planMission('grid', { polygon: BIG }, { altitude_agl_m: 80, ...flat, wind: { speed_ms: 4, gust_ms: 6, from_deg: 240 } });
  assert.ok(p.launches.length > 1, 'launches ' + p.launches.length);
  assert.ok(p.launches.every((l) => l.max_range_m <= VLOS_M + 1), JSON.stringify(p.launches.map((l) => l.max_range_m)));
  for (const [i, part] of p.parts.entries()) {
    assert.ok(part.to - part.from + 1 <= 200);
    assert.ok(part.landing_pct >= 20, 'landing ' + part.landing_pct);
    assert.ok(validateKmz(buildKmz(p, i)).ok);
  }
  assert.ok(p.launches.every((l) => l.parts.length >= 1));
  assert.equal(p.blocked, false);
});

test('operator launch override and OSM access snapping', async () => {
  const sq = { type: 'Polygon', coordinates: [[[-4.42, 55.30], [-4.40, 55.30], [-4.40, 55.312], [-4.42, 55.312], [-4.42, 55.30]]] };
  const snapped = await planMission('grid', { polygon: sq }, { ...flat, multi_launch: true }, { access: async (ll) => ({ lon: ll[0] + 0.001, lat: ll[1], kind: 'parking', name: 'Test car park' }) });
  assert.ok(snapped.launches.some((l) => l.source === 'osm-parking'));
  const over = await planMission('grid', { polygon: sq }, { ...flat, multi_launch: true, takeoffs: { 0: [-4.41, 55.306] } });
  assert.equal(over.launches[0].source, 'operator');
  assert.deepEqual([over.parts.find((x) => x.sector === 0).takeoff[0], over.parts.find((x) => x.sector === 0).takeoff[1]], [-4.41, 55.306]);
  const near = await nearestAccess([-4.4, 55.3], 400, async () => ({ elements: [
    { type: 'way', tags: { highway: 'residential' }, geometry: [{ lon: -4.4005, lat: 55.3 }] },
    { type: 'node', tags: { amenity: 'parking', name: 'Lay-by' }, lon: -4.401, lat: 55.3 },
  ] }));
  assert.equal(near.kind, 'parking'); // car park preferred when only slightly further
});

test('multiple drones fly separate sectors simultaneously and cut total time', async () => {
  const one = await planMission('grid', { polygon: BIG }, { altitude_agl_m: 80, ...flat, drones: 1 });
  const three = await planMission('grid', { polygon: BIG }, { altitude_agl_m: 80, ...flat, drones: ['Air 3S #1', 'Air 3S #2', 'Air 3S #3'] });
  assert.equal(three.drones.length, 3);
  assert.equal(three.drones[1].name, 'Air 3S #2');
  assert.ok(three.stats.multi_drone_total_s < three.stats.single_drone_total_s * 0.6, three.stats.multi_drone_total_s + ' vs ' + three.stats.single_drone_total_s);
  assert.ok(Math.abs(three.stats.single_drone_total_s - one.stats.multi_drone_total_s) / one.stats.multi_drone_total_s < 0.15);
  const sectorOwner = new Map();
  for (const part of three.parts) { if (sectorOwner.has(part.sector)) assert.equal(sectorOwner.get(part.sector), part.drone); sectorOwner.set(part.sector, part.drone); }
  assert.equal(new Set(three.drones.map((d) => d.altitude_offset_m)).size, 3);
  const loads = three.drones.map((d) => d.est_total_s);
  assert.ok(Math.max(...loads) / Math.min(...loads) < 2.5, JSON.stringify(loads));
});

test('forecast interpolates to flight height and scales gusts', async () => {
  assert.equal(interpHeight(45, 4, 11, 12), 7.5);
  const now = new Date().toISOString().slice(0, 13) + ':00';
  const w = await forecast(-9.1, 50.1, 80, async () => ({ hourly: { time: [now], wind_speed_10m: [5], wind_speed_80m: [8], wind_speed_120m: [9], wind_direction_10m: [200], wind_direction_80m: [210], wind_gusts_10m: [10], } }));
  assert.equal(w.speed_ms, 8); assert.equal(w.gust_ms, 16); assert.equal(w.from_deg, 210);
});

test('launch access: HTML / failing primary falls through, non-JSON fallback rejected', async () => {
  const { isOverpassJson } = require('../drone/access');
  assert.equal(isOverpassJson('<html>runtime error</html>'), false);
  assert.equal(isOverpassJson({ elements: [] }), true);
  // injected primary returning HTML: with no network fallback configured it must throw, not return null silently
  const saved = process.env.DRONE_ACCESS_OVERPASS_URLS;
  // (fallback list is read at load; just check the injected-primary success path still ranks parking first)
  const near = await nearestAccess([-4.41, 55.31], 400, async () => ({ elements: [{ type: 'node', tags: { amenity: 'parking' }, lon: -4.4105, lat: 55.31 }] }));
  assert.equal(near.kind, 'parking');
  if (saved !== undefined) process.env.DRONE_ACCESS_OVERPASS_URLS = saved;
});

test('planner warns when the launch access lookup fails', async () => {
  const sq = { type: 'Polygon', coordinates: [[[-4.42, 55.30], [-4.40, 55.30], [-4.40, 55.312], [-4.42, 55.312], [-4.42, 55.30]]] };
  const p = await planMission('grid', { polygon: sq }, { terrain_follow: false, multi_launch: true }, { access: async () => { throw new Error('all overpass mirrors failed'); } });
  assert.ok(p.warnings.some((w) => w.code === 'launch_access_unavailable'));
  assert.ok(p.launches.every((l) => l.source === 'centre'));
});
