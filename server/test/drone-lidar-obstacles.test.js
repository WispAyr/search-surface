const test = require('node:test');
const assert = require('node:assert');
const { planMission } = require('../drone/planner');
const { provider } = require('../drone/lidar-obstacles');

const FIELD = { type: 'Polygon', coordinates: [[[-4.6300, 55.4600], [-4.6253, 55.4600], [-4.6253, 55.4618], [-4.6300, 55.4618], [-4.6300, 55.4600]]] };
const P = { altitude_agl_m: 60, terrain_follow: false, multi_launch: false, takeoff: [-4.6310, 55.4598] };

// Fake drones-admin answer shaped like lf-heights.py output.
const fake = (mut) => async (req) => {
  const waypoints = req.waypoints.map((w, i) => ({ i, lat: w.lat, lon: w.lon, ground_m: 10, surface_max_m: 10.2, obstacle_m: 0.2, los: { launch: w.launch, distance_m: 100, min_asl_m: 10, blocked_by: null } }));
  const data = { source: { name: 'Scottish Coastal LiDAR Survey 2025-26', capture: 'Feb-Mar 2026' }, launches: req.launches.map(() => ({ ground_m: 10 })), waypoints, objects: [{ kind: 'building', max_height_m: 17.1, lat: 55.46, lon: -4.63 }], caveat: 'test' };
  if (mut) mut(data);
  return { state: 'done', id: 7, data };
};

test('no obstacle provider: plan unchanged and obstacles reported unavailable', async () => {
  const plan = await planMission('grid', { polygon: FIELD }, P);
  assert.equal(plan.obstacles.available, false);
  assert.ok(plan.waypoints.every((w) => w.height === 60 && w.obstacle_m == null));
});

test('clear route: nothing lifted, all waypoints visible', async () => {
  const plan = await planMission('grid', { polygon: FIELD }, P, { obstacles: fake() });
  assert.equal(plan.obstacles.available, true);
  assert.equal(plan.obstacles.raised_waypoints, 0);
  assert.equal(plan.obstacles.los.blocked, 0);
  assert.ok(plan.waypoints.every((w) => w.height === 60 && w.los_ok === true));
});

test('a 70 m tree under a waypoint lifts it (10 m clearance) and trips the 120 m check only when needed', async () => {
  const plan = await planMission('grid', { polygon: FIELD }, P, { obstacles: fake((d) => { d.waypoints[3].surface_max_m = 80; d.waypoints[3].obstacle_m = 70; }) });
  assert.equal(plan.obstacles.raised_waypoints, 1);
  const w = plan.waypoints[3];
  assert.ok(Math.abs(w.height - 80) < 0.2, 'launch ground 10, surface 80, 10 m clearance => 80 above take-off: ' + w.height);
  assert.ok(plan.warnings.some((x) => x.code === 'obstacle_raise'));
  assert.ok(!plan.warnings.some((x) => x.code === 'over_120m_agl'));
});

test('a 130 m obstacle pushes the plan over 120 m AGL, which is flagged', async () => {
  const plan = await planMission('grid', { polygon: FIELD }, P, { obstacles: fake((d) => { d.waypoints[0].surface_max_m = 140; }) });
  assert.ok(plan.warnings.some((x) => x.code === 'over_120m_agl' && x.level === 'danger'));
});

test('line of sight: waypoints hidden behind a building are flagged with the blocker', async () => {
  const plan = await planMission('grid', { polygon: FIELD }, P, { obstacles: fake((d) => { d.waypoints.slice(0, 5).forEach((w) => { w.los.min_asl_m = 95; w.los.blocked_by = { lat: 55.46, lon: -4.63, top_m_odn: 40, height_m: 30, at_m: 50 }; }); }) });
  assert.equal(plan.obstacles.los.blocked, 5);
  const warn = plan.warnings.find((x) => x.code === 'los_blocked');
  assert.ok(warn && /5 of \d+ waypoints are hidden/.test(warn.message) && /30 m object/.test(warn.message));
  assert.equal(plan.waypoints[0].los_ok, false);
  assert.equal(plan.waypoints[6].los_ok, true);
});

test('with terrain-following the aircraft altitude is ground + AGL, not launch + height', async () => {
  const plan = await planMission('grid', { polygon: FIELD }, { ...P, terrain_follow: true }, {
    elevation: async (pts) => pts.map((_, i) => 10 + (i === 0 ? 0 : 0)), elevationSource: 'test',
    obstacles: fake((d) => { d.waypoints[2].ground_m = 30; d.waypoints[2].surface_max_m = 30.1; d.launches[0].ground_m = 10; d.waypoints[2].los.min_asl_m = 100; }),
  });
  // waypoint 2 sits on ground 30 m (LiDAR): aircraft ASL = 30 + 60 = 90 < 100 needed => hidden
  assert.equal(plan.waypoints[2].los_ok, false);
});

test('provider: polls until done, reports pending after the wait, treats 400 as uncovered', async () => {
  process.env.DRONES_ADMIN_SEARCH_KEY = 'k';
  const calls = [];
  let n = 0;
  const http = { post: async (u, b, h) => { calls.push(['post', u, h['X-Integration-Key']]); return { status: 200, data: { ok: true, id: 3 } }; }, get: async () => ({ status: 200, data: { state: ++n < 3 ? 'running' : 'done', data: { waypoints: [] } } }) };
  const r = await provider({ http, sleep: async () => {}, pollMs: 1 })({ waypoints: [{ lat: 55.4, lon: -4.6, launch: 0 }], launches: [{ lat: 55.4, lon: -4.6 }] });
  assert.equal(r.state, 'done'); assert.equal(calls[0][2], 'k'); assert.ok(/lidar-heights$/.test(calls[0][1]));
  const slow = { post: http.post, get: async () => ({ status: 200, data: { state: 'queued' } }) };
  const p = await provider({ http: slow, sleep: async () => {}, waitMs: 0 })({ waypoints: [], launches: [] });
  assert.deepEqual(p, { state: 'pending', id: 3 });
  const out = await provider({ http: { post: async () => ({ status: 400, data: {} }) } })({});
  assert.equal(out.state, 'uncovered');
});

test('pending / uncovered / failed lookups degrade to a visible note, never a block', async () => {
  for (const [state, code] of [['pending', 'obstacles_pending'], ['uncovered', 'obstacles_uncovered'], ['failed', 'obstacles_unavailable']]) {
    const plan = await planMission('grid', { polygon: FIELD }, P, { obstacles: async () => ({ state, id: 1 }) });
    assert.ok(plan.warnings.some((x) => x.code === code), state);
    assert.ok(!plan.blocks?.length);
  }
  const plan = await planMission('grid', { polygon: FIELD }, P, { obstacles: async () => { throw new Error('boom'); } });
  assert.ok(plan.warnings.some((x) => x.code === 'obstacles_unavailable'));
});
