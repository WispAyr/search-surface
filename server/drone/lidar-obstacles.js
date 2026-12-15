// Obstacle heights and launch-point line of sight from Scottish LiDAR, via drones-admin (server-side; the key never reaches the browser).
//   POST {DRONES_ADMIN_URL}/api/integrations/search/lidar-heights   { launches:[{lat,lon}], waypoints:[{lat,lon,launch}] } -> { id, state }
//   GET  …/lidar-heights/:id                                          -> { state, data:{ source, launches, waypoints:[{ground_m, surface_max_m, obstacle_m, los}], objects } }
// Same env as drone/drones-admin.js: DRONES_ADMIN_URL, DRONES_ADMIN_SEARCH_KEY. Off with DRONE_LIDAR_OFF=1.
// drones-admin computes the heights as a low-priority job (about 15–40 s for a route), so provider() waits a short time and otherwise
// reports { state: 'pending' }; the same route asked again is served from drones-admin's cache. LiDAR is Scotland only (HTTP 400 => 'uncovered').
const BASE = () => (process.env.DRONES_ADMIN_URL || 'https://drones.wispayr.online').replace(/\/+$/, '');
const KEY = () => process.env.DRONES_ADMIN_SEARCH_KEY || '';
const configured = () => !!KEY() && !process.env.DRONE_LIDAR_OFF;

function defaultHttp() {
  const axios = require('axios').default || require('axios');
  return {
    post: (url, body, headers) => axios.post(url, body, { headers, timeout: 15000, validateStatus: () => true }),
    get: (url, headers) => axios.get(url, { headers, timeout: 15000, validateStatus: () => true }),
  };
}

// opts: { http, waitMs, pollMs, sleep } (injectable for tests)
function provider(opts = {}) {
  const http = opts.http || defaultHttp();
  const waitMs = opts.waitMs != null ? opts.waitMs : Number(process.env.DRONE_LIDAR_WAIT_MS || 30000);
  const pollMs = opts.pollMs || 2000;
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  return async function obstacles(req) {
    const h = { 'X-Integration-Key': KEY(), 'Content-Type': 'application/json' };
    const r = await http.post(BASE() + '/api/integrations/search/lidar-heights', req, h);
    if (r.status === 400) return { state: 'uncovered' };
    if (r.status !== 200 || !r.data?.ok) throw new Error('drones-admin HTTP ' + r.status);
    const id = r.data.id;
    const t0 = Date.now();
    for (;;) {
      const g = await http.get(BASE() + '/api/integrations/search/lidar-heights/' + id, h);
      if (g.status !== 200) throw new Error('drones-admin HTTP ' + g.status);
      if (g.data.state === 'done') return { state: 'done', id, data: g.data.data };
      if (g.data.state === 'failed') return { state: 'failed', id, note: g.data.note };
      if (Date.now() - t0 >= waitMs) return { state: 'pending', id };
      await sleep(pollMs);
    }
  };
}

module.exports = { provider, configured };
