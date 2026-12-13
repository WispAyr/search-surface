// Server-side client for drones-admin's search integration API
// (drones-admin-live: src/search-integration.js). The key never reaches the
// browser; the browser only ever talks to search-api's own proxy.
//   DRONES_ADMIN_URL          default https://drones.wispayr.online
//   DRONES_ADMIN_SEARCH_KEY   shared key (= SEARCH_INTEGRATION_KEY on drones-admin)
//   DRONES_TENANT_MAP         JSON {"<search tenant id>": "<drones-admin tenant id>"}
const https = require('https');
const http = require('http');
const axios = require('axios').default || require('axios');

const BASE = (process.env.DRONES_ADMIN_URL || 'https://drones.wispayr.online').replace(/\/+$/, '');
const KEY = () => process.env.DRONES_ADMIN_SEARCH_KEY || '';
function tenantMap() { try { return JSON.parse(process.env.DRONES_TENANT_MAP || '{}'); } catch { return {}; } }
function dronesTenantFor(searchTenantId) { const m = tenantMap(); return m[searchTenantId] != null ? String(m[searchTenantId]) : null; }
function configured() { return !!KEY(); }

let cache = new Map();
async function listSlots(dronesTenant) {
  if (!configured()) throw Object.assign(new Error('Drone fleet link not configured (DRONES_ADMIN_SEARCH_KEY)'), { status: 503 });
  const hit = cache.get(dronesTenant);
  if (hit && Date.now() - hit.ts < 5000) return hit.data;
  const r = await axios.get(BASE + '/api/integrations/search/slots', { params: { tenant: dronesTenant }, headers: { 'X-Integration-Key': KEY() }, timeout: 8000 });
  const data = r.data?.slots || [];
  cache.set(dronesTenant, { ts: Date.now(), data });
  return data;
}

// Stream an HLS file from drones-admin to the client response.
function pipeHls(slug, dronesTenant, file, res) {
  if (!/^(index\.m3u8|init\.mp4|[A-Za-z0-9_.-]+\.(ts|m4s|m3u8|mp4))$/.test(file)) return res.sendStatus(400);
  const u = new URL(BASE + '/api/integrations/search/slots/' + encodeURIComponent(slug) + '/hls/' + file);
  u.searchParams.set('tenant', dronesTenant);
  const mod = u.protocol === 'https:' ? https : http;
  const up = mod.get(u, { headers: { 'X-Integration-Key': KEY() }, timeout: 10000 }, (r) => {
    res.status(r.statusCode || 502);
    for (const h of ['content-type', 'content-length', 'cache-control']) if (r.headers[h]) res.set(h, r.headers[h]);
    r.pipe(res);
  });
  up.on('timeout', () => up.destroy(new Error('timeout')));
  up.on('error', () => { if (!res.headersSent) res.sendStatus(504); });
}

module.exports = { listSlots, pipeHls, dronesTenantFor, configured, _reset: () => { cache = new Map(); } };
