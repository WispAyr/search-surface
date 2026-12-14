// Wind for drone planning: forecast at flight height, leg ground speed and
// battery drain. Source: Open-Meteo forecast API (the same provider search's
// conditions panel uses for wind_speed_10m / wind_gusts_10m), with its 80 m and
// 120 m model levels so the wind is read at flight height, not at 10 m.
const https = require('https');

const URL_BASE = process.env.WIND_FORECAST_URL || 'https://api.open-meteo.com/v1/forecast';
const cache = new Map();

function normaliseWind(w) {
  if (!w || typeof w !== 'object') return null;
  const speed = Number(w.speed_ms), gust = Number(w.gust_ms ?? w.speed_ms), from = Number(w.from_deg ?? w.direction_deg);
  if (!Number.isFinite(speed) || speed < 0 || !Number.isFinite(from)) return null;
  const out = { speed_ms: speed, gust_ms: Number.isFinite(gust) ? Math.max(gust, speed) : speed, from_deg: ((from % 360) + 360) % 360, height_m: w.height_m ?? null, source: w.source || 'operator', at: w.at || null };
  // provenance (Crosspoint station/age, or the reason we fell back) passes straight through for the UI
  for (const k of ['provider', 'station', 'distance_km', 'age_s', 'surface_ms', 'note', 'fallback_reason']) if (w[k] != null) out[k] = w[k];
  return out;
}

// Wind velocity (east, north) in m/s. Meteorological 'from' direction.
function windVec(W) { const r = (W.from_deg * Math.PI) / 180; return [-W.speed_ms * Math.sin(r), -W.speed_ms * Math.cos(r)]; }

// Ground speed along a track for a commanded speed, limited by max airspeed.
// DJI waypoint speed is a ground speed; in a headwind the aircraft needs more
// airspeed (va) to hold it, and if va would exceed maxAir it falls back to the
// best ground speed it can make. gs <= 0 means no headway.
function legGroundSpeed(trackDeg, commanded, W, maxAir) {
  if (!W || !W.speed_ms) return { gs: commanded, va: commanded };
  const r = (trackDeg * Math.PI) / 180, t = [Math.sin(r), Math.cos(r)], w = windVec(W);
  const along = t[0] * w[0] + t[1] * w[1];          // + = tailwind
  const cross2 = w[0] ** 2 + w[1] ** 2 - along ** 2;
  const va = Math.hypot(commanded * t[0] - w[0], commanded * t[1] - w[1]);
  if (va <= maxAir) return { gs: commanded, va, tail: along };
  const disc = maxAir ** 2 - cross2;
  if (disc <= 0) return { gs: 0, va: maxAir, tail: along };
  return { gs: Math.max(0, along + Math.sqrt(disc)), va: maxAir, tail: along };
}

// Battery % per second at airspeed va. Rated endurance is treated as hover/low
// speed; drain rises with the square of airspeed (≈ +50 % at max speed) and
// with turbulence from the mean wind. Deliberately conservative.
function drainPctPerS(va, af) {
  const base = 100 / (af.ratedFlightMin * 60);
  return base * (1 + 0.5 * Math.min(1.2, va / af.maxSpeedMs) ** 2);
}

function interpHeight(h, s10, s80, s120) {
  if (h <= 10 || s80 == null) return s10;
  if (h <= 80) return s10 + ((s80 - s10) * (h - 10)) / 70;
  if (s120 == null) return s80;
  return s80 + ((s120 - s80) * Math.min(h - 80, 40)) / 40;
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: 8000 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('wind HTTP ' + res.statusCode)); }
      let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    });
    req.on('timeout', () => req.destroy(new Error('wind timeout')));
    req.on('error', reject);
  });
}

// Forecast for the current hour at (lon, lat) and flight height. Cached 10 min.
async function forecast(lon, lat, heightM = 60, fetcher = getJson) {
  const key = lat.toFixed(2) + ',' + lon.toFixed(2);
  let hit = cache.get(key);
  if (!hit || Date.now() - hit.ts > 600000) {
    const url = URL_BASE + '?latitude=' + lat.toFixed(4) + '&longitude=' + lon.toFixed(4) +
      '&hourly=wind_speed_10m,wind_speed_80m,wind_speed_120m,wind_direction_10m,wind_direction_80m,wind_gusts_10m&wind_speed_unit=ms&forecast_days=1&timezone=UTC';
    hit = { ts: Date.now(), data: await fetcher(url) };
    cache.set(key, hit);
    if (cache.size > 200) cache.delete(cache.keys().next().value);
  }
  const h = hit.data.hourly; if (!h || !h.time) throw new Error('no hourly wind');
  const now = new Date().toISOString().slice(0, 13);
  let i = h.time.findIndex((t) => t.slice(0, 13) === now); if (i < 0) i = 0;
  const s10 = h.wind_speed_10m[i], s80 = h.wind_speed_80m?.[i], s120 = h.wind_speed_120m?.[i];
  const speed = interpHeight(heightM, s10, s80, s120);
  const g10 = h.wind_gusts_10m?.[i] ?? s10;
  const gust = s10 > 0.5 ? g10 * (speed / s10) : Math.max(g10, speed);
  const dir = heightM >= 45 && h.wind_direction_80m?.[i] != null ? h.wind_direction_80m[i] : h.wind_direction_10m[i];
  return { speed_ms: speed, gust_ms: Math.max(gust, speed), from_deg: dir, height_m: heightM, source: 'Open-Meteo forecast (10/80/120 m levels)', at: h.time[i] + 'Z' };
}

module.exports = { normaliseWind, legGroundSpeed, drainPctPerS, forecast, windVec, interpHeight, _cache: cache };
