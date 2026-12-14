// Crosspoint data for the drone planner: wind (METAR + TAF), Met Office warnings
// and NOTAMs, read from Crosspoint's public read-only cache (crosspoint-public-cache,
// GET-only, loopback). Keyless; it is Crosspoint's own sanitised view of siphon's
// feeds, so search never talks to siphon or the weather providers directly for
// these. Every fetch reports its source and age so the planner can show it, and
// every failure is returned to the caller, which falls back VISIBLY (never silently).
//
//   GET /metar            {ICAO: {wind_direction, wind_speed, wind_gust, wind_unit, issued_utc, airport_lat/lon…}}
//   GET /taf/:icao        {periods:[{from,to,change,wind_dir,wind_kt,gust_kt}], issued, max_gust_kt}
//   GET /warnings/at?lat=&lon=          Met Office warnings covering one point (since 14 Dec 2026)
//   GET /notams?bbox=w,s,e,n&kind=uas   NATS PIB NOTAMs in a bbox, drone-relevant, with ISO validity
//                                       times (valid_from_utc/valid_to_utc) and shapes (geometry)
// Every route carries the freshness fields fetched_at, source_issued_at, max_age_s and stale.
const geo = require('./geo');
const windLib = require('./wind');
const localAir = require('./airspace');

const BASE = () => (process.env.CROSSPOINT_PUBLIC_URL || 'http://127.0.0.1:47920').replace(/\/$/, '');
const KT = 0.514444;
const LIMITS = {
  metarMaxAgeS: 90 * 60,       // METARs are half-hourly; older than 90 min is stale
  metarMaxKm: 80, metarWarnKm: 25,
  tafMaxAgeS: 12 * 3600,
  warningsMaxAgeS: 60 * 60,    // siphon refreshes every 2 min
  notamMaxAgeS: 3 * 3600,      // NATS PIB is re-issued hourly
  alpha: 0.22,                 // wind-profile exponent for rough open land (10 m -> flight height); estimate
  gustFactor: 1.5,             // used only when neither METAR nor TAF reports a gust
};

async function defaultFetchJson(path, timeoutMs = 12000) {
  const r = await fetch(BASE() + path, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: 'application/json' } });
  if (!r.ok) throw new Error('Crosspoint ' + path.split('?')[0] + ' HTTP ' + r.status);
  const body = await r.json();
  return { body, cacheAgeS: Number(r.headers.get('age')) || 0 };
}

const rad = Math.PI / 180;
const km = (a, b) => geo.haversine(a, b) / 1000;
const ageS = (iso, now) => { const t = Date.parse(iso); return Number.isFinite(t) ? Math.max(0, Math.round((now - t) / 1000)) : null; };
const parseMetarTime = (s) => { const m = /^(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2})$/.exec(String(s || '')); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : NaN; };

function makeClient({ fetchJson = defaultFetchJson, now = () => Date.now() } = {}) {
  const cache = new Map(); // path -> { ts, p }
  const get = (path, ttlMs) => {
    const hit = cache.get(path);
    if (hit && now() - hit.ts < ttlMs) return hit.p;
    const p = fetchJson(path); cache.set(path, { ts: now(), p });
    p.catch(() => cache.delete(path));
    if (cache.size > 40) cache.delete(cache.keys().next().value);
    return p;
  };

  // ── wind: nearest fresh METAR (observed) + TAF gusts (forecast), scaled to flight height ──
  async function wind(lon, lat, heightM = 60) {
    const t = now();
    const { body } = await get('/metar', 120000);
    const cands = Object.values(body || {}).filter((m) => m && m.station && Number.isFinite(m.airport_lat) && Number.isFinite(m.airport_lon))
      .map((m) => ({ m, km: km([lon, lat], [m.airport_lon, m.airport_lat]), obs: parseMetarTime(m.issued_utc) }));
    const near = cands.filter((c) => c.km <= LIMITS.metarMaxKm).sort((a, b) => a.km - b.km);
    if (!near.length) throw new Error('no METAR station within ' + LIMITS.metarMaxKm + ' km in Crosspoint');
    const fresh = near.find((c) => Number.isFinite(c.obs) && (t - c.obs) / 1000 <= LIMITS.metarMaxAgeS && Number.isFinite(c.m.wind_speed) && Number.isFinite(c.m.wind_direction));
    if (!fresh) throw new Error('Crosspoint METARs near here are stale or have no fixed wind direction (nearest ' + near[0].m.station + ', ' + (Number.isFinite(near[0].obs) ? Math.round((t - near[0].obs) / 60000) + ' min old' : 'no time') + ')');
    const m = fresh.m, unit = String(m.wind_unit || 'KT').toUpperCase();
    const toMs = unit === 'MPS' ? 1 : unit === 'KMH' ? 1 / 3.6 : KT;
    const mean10 = m.wind_speed * toMs;
    let gust10 = Number.isFinite(m.wind_gust) ? m.wind_gust * toMs : null, gustFrom = gust10 != null ? 'METAR' : null, taf = null;
    try {
      const tb = (await get('/taf/' + m.station, 600000)).body;
      if (tb && tb.available !== false && Array.isArray(tb.periods) && ageS(tb.issued, t) != null && ageS(tb.issued, t) <= LIMITS.tafMaxAgeS) {
        const cover = tb.periods.filter((p) => Date.parse(p.from) <= t && t < Date.parse(p.to));
        const g = Math.max(0, ...cover.map((p) => (Number.isFinite(p.gust_kt) ? p.gust_kt : 0))) * KT;
        taf = { icao: m.station, issued: tb.issued, gust_ms: g || null };
        if (g > (gust10 || 0)) { gust10 = g; gustFrom = 'TAF'; }
      }
    } catch { /* TAF is optional */ }
    const scale = Math.pow(Math.max(heightM, 10) / 10, LIMITS.alpha);
    const speed = mean10 * scale;
    let gust = gust10 != null ? Math.max(gust10 * scale, speed) : speed * LIMITS.gustFactor;
    const est = gust10 == null;
    const obsIso = new Date(fresh.obs).toISOString();
    return {
      speed_ms: speed, gust_ms: gust, from_deg: m.wind_direction, height_m: heightM,
      source: 'Crosspoint METAR ' + m.station + ' ' + m.time + (gustFrom === 'TAF' ? ' + TAF gust' : '') + ', ' + Math.round(fresh.km) + ' km away, scaled 10 m -> ' + heightM + ' m',
      at: obsIso, provider: 'crosspoint', station: m.station, distance_km: Math.round(fresh.km * 10) / 10,
      age_s: Math.round((t - fresh.obs) / 1000), surface_ms: Math.round(mean10 * 10) / 10,
      note: 'Surface (10 m) wind ' + (Math.round(mean10 * 10) / 10) + ' m/s scaled to ' + heightM + ' m with a power law (α=' + LIMITS.alpha + ', estimate).' + (est ? ' No gust reported; gust estimated at ' + LIMITS.gustFactor + '× the mean.' : ' Gust from ' + gustFrom + '.') + (fresh.km > LIMITS.metarWarnKm ? ' Station is ' + Math.round(fresh.km) + ' km away; local wind may differ.' : ''),
      taf,
    };
  }

  // Freshness from Crosspoint's contract fields: stale flag first, then fetched_at vs max_age_s.
  function freshness(body, t, fallbackMaxAgeS, prefer) {
    const fetched = body.fetched_at || null;
    const age = prefer === 'fetched' ? ageS(fetched, t) : Number.isFinite(body.age_s) ? body.age_s : ageS(fetched, t);
    const maxAge = Number.isFinite(body.max_age_s) ? body.max_age_s : fallbackMaxAgeS;
    let stale;
    if (typeof body.stale === 'boolean') stale = body.stale;
    else stale = age == null ? true : age > maxAge;
    return { fetched_at: fetched, source_issued_at: body.source_issued_at || null, max_age_s: maxAge, age_s: age, stale };
  }

  // Met Office warnings at the launch points, the route centroid and samples along the route.
  async function warnings(points) {
    const t = now();
    const q = points.slice(0, 24).map(([lon, lat]) => '/warnings/at?lat=' + lat.toFixed(5) + '&lon=' + lon.toFixed(5));
    if (!q.length) throw new Error('no route points to check');
    const bodies = await Promise.all(q.map(async (path) => (await get(path, 120000)).body));
    for (const b of bodies) if (!b || b.available === false || !Array.isArray(b.warnings)) throw new Error('Crosspoint /warnings/at reports the warnings feed unavailable');
    const fr = bodies.map((b) => freshness(b, t, LIMITS.warningsMaxAgeS));
    const stale = fr.some((f) => f.stale);
    const oldest = fr.reduce((a, f) => (!a || (f.age_s ?? Infinity) > (a.age_s ?? -1) ? f : a), null);
    const meta = { key: 'warnings', provider: 'crosspoint', source: 'Met Office warnings via Crosspoint (/warnings/at, ' + q.length + ' point' + (q.length === 1 ? '' : 's') + ' on the route)', fetched_at: oldest?.fetched_at || null, source_issued_at: oldest?.source_issued_at || null, max_age_s: oldest?.max_age_s ?? null, age_s: oldest?.age_s ?? null, stale, status: stale ? 'stale' : 'ok', points_checked: q.length };
    const seen = new Map();
    bodies.forEach((b, i) => {
      for (const w of b.warnings) {
        const k = w.id || [w.severity, w.weather, w.label, w.region_name, w.valid_from].join('|');
        if (!seen.has(k)) seen.set(k, { id: w.id || null, severity: w.severity || null, weather: w.weather || null, label: w.label || null, region: w.region_name || null, synthesized: !!w.synthesized, valid_from: w.valid_from || null, valid_to: w.valid_to || null, points: [] });
        seen.get(k).points.push(i);
      }
    });
    return { meta, hits: [...seen.values()] };
  }

  async function notams(plan, points) {
    const t = now();
    const bb = routeBbox(plan, points);
    const path = '/notams?bbox=' + bb.join(',') + '&kind=uas';
    const { body } = await get(path, 600000);
    if (!body || !Array.isArray(body.notams) || body.available === false) throw new Error('Crosspoint /notams returned no NOTAM list');
    const f = freshness(body, t, LIMITS.notamMaxAgeS);
    const pibAge = Number.isFinite(body.pib_age_s) ? body.pib_age_s : ageS(body.source_issued_at || body.pib_issued, t);
    const meta = { key: 'notams', provider: 'crosspoint', source: 'NOTAMs: ' + (body.origin === 'nats' ? 'NATS PIB' : body.origin || 'unknown') + ' via Crosspoint (/notams?bbox=route&kind=uas)', fetched_at: f.fetched_at, source_issued_at: f.source_issued_at || body.pib_issued || null, max_age_s: f.max_age_s, age_s: f.age_s, stale: f.stale, pib_issued: body.pib_issued || null, pib_age_s: pibAge, status: f.stale ? 'stale' : 'ok', total: body.total ?? body.notams.length, bbox: bb };
    if (body.primary_error) meta.detail = 'primary source error: ' + String(body.primary_error).slice(0, 120);
    const g = plan.terrain?.available ? { lo: plan.terrain.minGroundM * 3.281, hi: (plan.terrain.maxGroundM + (plan.stats?.max_agl_m ?? 120)) * 3.281 } : { lo: 0, hi: 500 };
    const route = routeGeometry(plan, points);
    const win = flightWindow(plan, t);
    const hits = relevantShapedNotams(body.notams, route, g, win);
    meta.matched = hits.length;
    meta.window = { from: new Date(win.from).toISOString(), to: new Date(win.to).toISOString() };
    return { meta, hits };
  }

  // Wind forecast at 10/80/120 m from Crosspoint, interpolated to flight height; worst hour from now to the end of the window.
  async function windForecast(lon, lat, heightM = 60, windowH = 3) {
    const t = now();
    const { body } = await get('/wind/forecast?lat=' + lat.toFixed(5) + '&lon=' + lon.toFixed(5), 12000);
    if (!body || body.available === false || !Array.isArray(body.hours) || !body.hours.length) throw new Error('Crosspoint /wind/forecast returned no forecast');
    const fr = freshness(body, t, 3600, 'fetched');
    if (fr.age_s != null && fr.age_s > fr.max_age_s) fr.stale = true; // source_issued_at is null: judge by fetched_at too
    if (fr.stale) throw new Error('Crosspoint /wind/forecast is stale' + (fr.age_s != null ? ' (' + Math.round(fr.age_s / 60) + ' min old)' : ''));
    const hours = body.hours.map((x) => ({ ...x, ms: Date.parse(String(x.t).length === 14 ? x.t + ':00Z' : x.t) })).filter((x) => Number.isFinite(x.ms));
    let inWin = hours.filter((x) => x.ms + 3600e3 > t && x.ms <= t + windowH * 3600e3);
    if (!inWin.length) { const past = hours.filter((x) => x.ms <= t); if (past.length) inWin = [past[past.length - 1]]; }
    if (!inWin.length) throw new Error('Crosspoint /wind/forecast has no hours covering now');
    const at = (x) => {
      const s10 = x.wind_ms?.h10, s80 = x.wind_ms?.h80, s120 = x.wind_ms?.h120;
      if (!Number.isFinite(s10)) return null;
      const speed = windLib.interpHeight(heightM, s10, s80, s120);
      const g10 = Number.isFinite(x.gust_ms?.h10) ? x.gust_ms.h10 : null;
      const gust = g10 == null ? speed * LIMITS.gustFactor : s10 > 0.5 ? g10 * (speed / s10) : Math.max(g10, speed);
      const d = x.dir_deg || {};
      const dir = heightM >= 45 && Number.isFinite(d.h80) ? d.h80 : Number.isFinite(d.h10) ? d.h10 : d.h120;
      return { speed, gust: Math.max(gust, speed), dir, g10, t: x.t };
    };
    const vals = inWin.map(at).filter((v) => v && Number.isFinite(v.dir));
    if (!vals.length) throw new Error('Crosspoint /wind/forecast hours have no wind values');
    const worst = vals.reduce((a, v) => (v.gust > a.gust || (v.gust === a.gust && v.speed > a.speed) ? v : a), vals[0]);
    return {
      speed_ms: worst.speed, gust_ms: worst.gust, from_deg: worst.dir, height_m: heightM,
      source: 'Crosspoint wind forecast (/wind/forecast, ' + (body.model || 'model') + ') at 10/80/120 m, interpolated to ' + heightM + ' m, worst hour ' + worst.t + ' of the next ' + windowH + ' h',
      at: fr.fetched_at, provider: 'crosspoint', age_s: fr.age_s, stale: false, fetched_at: fr.fetched_at,
      note: 'Forecast wind at ' + heightM + ' m interpolated between the 10, 80 and 120 m levels (no power law). Gust only forecast at 10 m' + (worst.g10 == null ? '; none given, gust estimated at ' + LIMITS.gustFactor + '× the mean.' : ', scaled to ' + heightM + ' m by the same ratio as the mean wind.'),
    };
  }

  // UK airspace (air.uk.airspace@1) in the route bbox. Throws when unavailable, stale or empty so the caller uses the local file visibly.
  async function airspace(plan, points) {
    const t = now();
    const bb = routeBbox(plan, points, AIRSPACE_NEAR_DEG);
    const { body } = await get('/airspace/uk?bbox=' + bb.join(','), 15000);
    if (!body || body.available === false || !Array.isArray(body.features)) throw new Error('Crosspoint /airspace/uk reports the airspace feed unavailable');
    if (body.schema && body.schema !== 'air.uk.airspace@1') throw new Error('Crosspoint /airspace/uk schema ' + body.schema + ' not recognised');
    const fr = freshness(body, t, 30 * 86400);
    if (fr.stale) throw new Error('Crosspoint /airspace/uk is stale');
    const to = Date.parse(body.effective_to);
    if (Number.isFinite(to) && t >= to + 86400e3) throw new Error('Crosspoint airspace AIRAC cycle ' + (body.cycle || '?') + ' ended ' + body.effective_to + ' and has not been refreshed');
    if (!body.features.length) throw new Error('Crosspoint /airspace/uk returned no zones for the route area');
    return { body, fr, bbox: bb };
  }

  return { wind, windForecast, warnings, notams, airspace, _get: get };
}

// ── NOTAM parsing ──
const DMS = /(\d{4}(?:\d{2})?(?:\.\d+)?)([NS])\s?(\d{5}(?:\d{2})?(?:\.\d+)?)([EW])/g;
function dmsToDeg(s, hemi, degDigits) {
  const d = +s.slice(0, degDigits), m = +s.slice(degDigits, degDigits + 2), sec = s.length > degDigits + 2 ? +s.slice(degDigits + 2) : 0;
  const v = d + m / 60 + sec / 3600; return hemi === 'S' || hemi === 'W' ? -v : v;
}
function coords(text) { const out = []; let m; DMS.lastIndex = 0; while ((m = DMS.exec(text))) out.push([dmsToDeg(m[3], m[4], 3), dmsToDeg(m[1], m[2], 2)]); return out; }
function notamTime(s) { const m = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(s || '')); return m ? Date.UTC(2000 + +m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : null; }

/** {kind:'polygon', ring} | {kind:'circle', c, rM} | {kind:'q-circle', c, rM} (coarse, from the Q line) | null */
function notamGeometry(n) {
  const msg = String(n.message || '').toUpperCase();
  const rad1 = /(\d+(?:\.\d+)?)\s*NM\s*RADIUS\s*(?:OF|CENTRED ON|CENTERED ON)?\s*(?:PSN\s*)?(\d{4,6}(?:\.\d+)?[NS]\s?\d{5,7}(?:\.\d+)?[EW])/.exec(msg);
  if (rad1) { const c = coords(rad1[2])[0]; if (c) return { kind: 'circle', c, rM: parseFloat(rad1[1]) * 1852 }; }
  const cs = coords(msg);
  if (cs.length >= 3 && /BOUNDED BY|WI AREA|AREA/.test(msg)) return { kind: 'polygon', ring: [...cs, cs[0]] };
  if (Number.isFinite(n.lat) && Number.isFinite(n.lon) && Number.isFinite(n.radius_nm) && n.radius_nm > 0 && n.radius_nm < 99) return { kind: 'q-circle', c: [n.lon, n.lat], rM: n.radius_nm * 1852 };
  return null;
}
function inGeom(g, p) {
  if (g.kind === 'polygon') return geo.pointInRing(p, g.ring) || g.ring.some((v) => geo.haversine(p, v) < 200);
  return geo.haversine(p, g.c) <= g.rM;
}
/** Which NOTAMs does the route touch? q: QR(P|T|R) block when the geometry is exact, QRD, QW-codes and other QR-codes warn. */
function relevantNotams(list, points, band, now) {
  const hits = [];
  for (const n of list) {
    const q = String(n.q_code || '').toUpperCase();
    if (!/^Q(R|W)/.test(q)) continue;
    const from = notamTime(n.valid_from), to = notamTime(n.valid_to);
    if (from != null && now < from) continue;
    if (to != null && now > to) continue;
    if (from == null && n.active === false) continue;
    const lo = Number(n.lower) * 100, hi = Number(n.upper) * 100;
    if (Number.isFinite(lo) && lo > band.hi) continue;
    if (Number.isFinite(hi) && hi > 0 && hi < band.lo) continue;
    const g = notamGeometry(n); if (!g) continue;
    if (!points.some((p) => inGeom(g, p))) continue;
    const restrictive = /^Q(RP|RT|RR)/.test(q);
    const level = restrictive && g.kind !== 'q-circle' ? 'block' : 'warn';
    hits.push({ id: n.id, location: n.location, q_code: q, level, geometry: g.kind, lower_ft: Number.isFinite(lo) ? lo : null, upper_ft: Number.isFinite(hi) ? hi : null, valid_from: n.valid_from, valid_to: n.valid_to, text: String(n.message || '').replace(/\s+/g, ' ').slice(0, 220) });
  }
  return hits;
}

// ── shapes from Crosspoint (/notams geometry) and route intersection ──
/** Normalise a Crosspoint NOTAM geometry. exact=false means the coarse Q-line circle. */
function shapeOf(n) {
  const g = n.geometry;
  if (g && typeof g === 'object') {
    const exact = g.exact === true && g.from !== 'q-line';
    if (g.type === 'Circle' && Array.isArray(g.center) && Number.isFinite(g.radius_m) && g.radius_m > 0) {
      if (!exact) { // Q-line circle is coarse, but the NOTAM text may still give the real radius/area
        const t = notamGeometry(n);
        if (t && t.kind === 'circle') return { kind: 'circle', c: t.c, rM: t.rM, polys: null };
        if (t && t.kind === 'polygon') return { kind: 'polygon', polys: [[t.ring]] };
      }
      return { kind: exact ? 'circle' : 'q-circle', c: g.center, rM: g.radius_m, polys: null };
    }
    const gj = g.type === 'Polygon' || g.type === 'MultiPolygon' ? g : g.geojson;
    if (gj && gj.type === 'Polygon' && Array.isArray(gj.coordinates)) return { kind: exact ? 'polygon' : 'q-polygon', polys: [gj.coordinates] };
    if (gj && gj.type === 'MultiPolygon' && Array.isArray(gj.coordinates)) return { kind: exact ? 'polygon' : 'q-polygon', polys: gj.coordinates };
  }
  const t = notamGeometry(n); // older feed without shapes: parse the text as before
  if (!t) return null;
  if (t.kind === 'polygon') return { kind: 'polygon', polys: [[t.ring]] };
  return { kind: t.kind, c: t.c, rM: t.rM, polys: null };
}

const orient = (a, b, c) => Math.sign((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
const onSeg = (a, b, c) => Math.min(a[0], b[0]) <= c[0] && c[0] <= Math.max(a[0], b[0]) && Math.min(a[1], b[1]) <= c[1] && c[1] <= Math.max(a[1], b[1]);
function segsCross(p1, p2, p3, p4) {
  const d1 = orient(p3, p4, p1), d2 = orient(p3, p4, p2), d3 = orient(p1, p2, p3), d4 = orient(p1, p2, p4);
  if (d1 !== d2 && d3 !== d4) return true;
  return (d1 === 0 && onSeg(p3, p4, p1)) || (d2 === 0 && onSeg(p3, p4, p2)) || (d3 === 0 && onSeg(p1, p2, p3)) || (d4 === 0 && onSeg(p1, p2, p4));
}
function ringCrossesSeg(ring, a, b) { for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) if (segsCross(a, b, ring[j], ring[i])) return true; return false; }
function inPoly(p, poly) { return geo.pointInRing(p, poly[0]) && !poly.slice(1).some((h) => geo.pointInRing(p, h)); }
function ptSegDistM(c, a, b) { // metres, local plane about c
  const k = Math.cos(geo.rad(c[1])) * 111320, m = 110540;
  const ax = (a[0] - c[0]) * k, ay = (a[1] - c[1]) * m, bx = (b[0] - c[0]) * k, by = (b[1] - c[1]) * m;
  const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
  const t = L ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0;
  return Math.hypot(ax + t * dx, ay + t * dy);
}
/** Does the route (points + legs) intersect the shape? Legs are tested, so a NOTAM crossed between waypoints is caught. */
function routeHitsShape(shape, route) {
  if (shape.kind === 'circle' || shape.kind === 'q-circle') return route.segs.some(([a, b]) => ptSegDistM(shape.c, a, b) <= shape.rM);
  for (const poly of shape.polys) {
    if (route.pts.some((p) => inPoly(p, poly))) return true;
    for (const [a, b] of route.segs) if (poly.some((ring) => ringCrossesSeg(ring, a, b))) return true;
  }
  return false;
}

/** Route as points and legs (legs only within one part; no leg between a landing and the next take-off). */
function routeGeometry(plan, points) {
  const pts = [], segs = [];
  for (const l of plan.launches || []) { const p = [l.lon, l.lat]; pts.push(p); segs.push([p, p]); }
  if (!plan.launches?.length && plan.takeoff) { pts.push(plan.takeoff); segs.push([plan.takeoff, plan.takeoff]); }
  const w = plan.waypoints || [];
  for (let i = 0; i < w.length; i++) {
    const p = [w[i].lon, w[i].lat]; pts.push(p);
    const n = w[i + 1];
    if (n && n.part === w[i].part) segs.push([p, [n.lon, n.lat]]); else segs.push([p, p]);
  }
  if (!pts.length) for (const p of points || []) { pts.push(p); segs.push([p, p]); }
  return { pts, segs };
}

/** west,south,east,north around the whole route, padded ~1 km, 5 dp (Crosspoint bbox shape). */
function routeBbox(plan, points, pad = 0.01) {
  const r = routeGeometry(plan, points);
  const xs = r.pts.map((p) => p[0]), ys = r.pts.map((p) => p[1]);
  const f = (v) => (Math.round(v * 1e5) / 1e5).toFixed(5);
  return [f(Math.max(-180, Math.min(...xs) - pad)), f(Math.max(-90, Math.min(...ys) - pad)), f(Math.min(180, Math.max(...xs) + pad)), f(Math.min(90, Math.max(...ys) + pad))];
}

/** Time window the check covers: now until the end of the planned mission (single-drone total, at least 1 h). */
function flightWindow(plan, now) {
  const s = Math.max(plan.stats?.single_drone_total_s || 0, plan.stats?.est_time_s || 0, 3600);
  return { from: now, to: now + s * 1000 };
}
const isoMs = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? t : null; };

/**
 * Which NOTAMs does the route touch, checked against Crosspoint's shapes and ISO validity?
 * Active at any time in the flight window. QR(P|T|R) block when the shape is exact;
 * a coarse Q-line circle, QRD, QW-codes and other QR-codes warn. Duplicate ids are merged.
 */
function relevantShapedNotams(list, route, band, win) {
  const hits = new Map();
  for (const n of list) {
    const q = String(n.q_code || '').toUpperCase();
    if (!/^Q(R|W)/.test(q)) continue;
    const from = isoMs(n.valid_from_utc) ?? notamTime(n.valid_from);
    const to = n.permanent ? null : (isoMs(n.valid_to_utc) ?? notamTime(n.valid_to));
    if (from != null && from > win.to) continue;          // starts after the flight
    if (to != null && to < win.from) continue;            // already ended
    if (from == null && to == null && n.active === false) continue;
    const lo = n.lower === '' || n.lower == null ? NaN : Number(n.lower) * 100, hi = n.upper === '' || n.upper == null ? NaN : Number(n.upper) * 100;
    if (Number.isFinite(lo) && lo > band.hi) continue;
    if (Number.isFinite(hi) && hi > 0 && hi < band.lo) continue;
    const shape = shapeOf(n); if (!shape) continue;
    if (!routeHitsShape(shape, route)) continue;
    const restrictive = /^Q(RP|RT|RR)/.test(q);
    const exact = shape.kind === 'polygon' || shape.kind === 'circle';
    const level = restrictive && exact ? 'block' : 'warn';
    const key = n.id + '|' + q;
    const prev = hits.get(key);
    if (prev && !(prev.level === 'warn' && level === 'block')) continue;
    hits.set(key, { id: n.id, location: n.location, q_code: q, level, geometry: shape.kind, shape_from: exact && n.geometry?.from === 'q-line' ? 'text' : (n.geometry?.from || 'text-parsed'), lower_ft: Number.isFinite(lo) ? lo : null, upper_ft: Number.isFinite(hi) ? hi : null, valid_from: n.valid_from_utc || n.valid_from, valid_to: n.permanent ? 'PERM' : (n.valid_to_utc || n.valid_to), starts_later: from != null && from > win.from, text: String(n.message || '').replace(/\s+/g, ' ').slice(0, 220) });
  }
  return [...hits.values()];
}

// Points for the warnings look-up: every launch, the route centroid, and up to 8 samples along the route.
function warningPoints(plan) {
  const pts = [];
  for (const l of plan.launches || []) pts.push([l.lon, l.lat]);
  if (!plan.launches?.length && plan.takeoff) pts.push(plan.takeoff);
  const w = plan.waypoints || [];
  if (w.length) {
    pts.push([w.reduce((a, p) => a + p.lon, 0) / w.length, w.reduce((a, p) => a + p.lat, 0) / w.length]);
    const k = Math.min(8, w.length);
    for (let i = 0; i < k; i++) { const p = w[Math.round((i * (w.length - 1)) / Math.max(1, k - 1))]; pts.push([p.lon, p.lat]); }
  }
  const seen = new Set();
  return pts.filter(([lon, lat]) => { const key = lon.toFixed(4) + ',' + lat.toFixed(4); if (seen.has(key)) return false; seen.add(key); return Number.isFinite(lon) && Number.isFinite(lat); });
}

// Route points for area look-ups: launches, waypoints (thinned) — max ~120.
function planPoints(plan) {
  const pts = (plan.launches || []).map((l) => [l.lon, l.lat]);
  const w = plan.waypoints || [], step = Math.max(1, Math.ceil(w.length / 120));
  for (let i = 0; i < w.length; i += step) pts.push([w[i].lon, w[i].lat]);
  if (!pts.length && plan.takeoff) pts.push(plan.takeoff);
  return pts;
}

/**
 * Wind provider for the planner.
 *  1. Crosspoint /wind/forecast (10/80/120 m), interpolated to flight height, worst hour in the
 *     mission window; combined with the fresh METAR/TAF check, keeping the higher values.
 *  2. Fresh Crosspoint METAR/TAF scaled by the power law (visible fallback).
 *  3. Open-Meteo direct (visible fallback).
 */
function windProvider(client, fallback) {
  return async (lon, lat, h) => {
    let fc = null, fcErr = null;
    try { fc = await client.windForecast(lon, lat, h); } catch (e) { fcErr = String(e.message || e).slice(0, 160); }
    let mt = null, mtErr = null;
    try { mt = await client.wind(lon, lat, h); } catch (e) { mtErr = String(e.message || e).slice(0, 160); }
    if (fc) {
      if (!mt) return { ...fc, note: fc.note + ' METAR/TAF cross-check unavailable (' + mtErr + ').' };
      const speed = Math.max(fc.speed_ms, mt.speed_ms), gust = Math.max(fc.gust_ms, mt.gust_ms, speed);
      const higher = mt.gust_ms > fc.gust_ms || mt.speed_ms > fc.speed_ms;
      return { ...fc, speed_ms: speed, gust_ms: gust, from_deg: fc.speed_ms >= mt.speed_ms ? fc.from_deg : mt.from_deg,
        station: mt.station, surface_ms: mt.surface_ms,
        note: fc.note + ' METAR/TAF check: ' + mt.speed_ms.toFixed(1) + ' m/s, gust ' + mt.gust_ms.toFixed(1) + ' m/s (' + mt.station + '). ' + (higher ? 'METAR/TAF is higher, so its values are used.' : 'Forecast is higher or equal, so its values are used.') };
    }
    if (mt) return { ...mt, provider: 'crosspoint-metar', fallback_reason: 'Crosspoint wind forecast unavailable (' + fcErr + '); using METAR/TAF scaled to flight height.' };
    try {
      const w = await fallback(lon, lat, h);
      return { ...w, provider: 'open-meteo', fallback_reason: 'Crosspoint wind forecast unavailable (' + fcErr + ') and METAR/TAF unavailable (' + mtErr + ')' };
    } catch (e) {
      throw new Error('Crosspoint wind forecast (' + fcErr + '), METAR/TAF (' + mtErr + ') and Open-Meteo (' + String(e.message || e).slice(0, 80) + ') all unavailable');
    }
  };
}

// ── FRZ supersedes the aerodrome's ATZ / CTR / MATZ (Ewan, 14 Dec 2026: "prestwick the only restriction is the frz") ──
// Where an FRZ exists for an aerodrome, the FRZ and its runway protection zones are the drone restriction.
// ATZ, CTR, MATZ and TMA entries for that aerodrome are not shown or acted on, from the feed or the local file.
const AIRSPACE_NEAR_DEG = 0.12;        // ~13 km: how far around the route to look for an FRZ
const AERODROME_ZONE_KM = 15;
function ctxIcaoHasRpz(name) { const ic = (/\b(EG[A-Z0-9]{2})\b/.exec(String(name)) || [])[1]; return !!ic && frzContext([]).icaos.has(ic); }          // CTR/MATZ/TMA within this distance of an FRZ count as that aerodrome's
const FRZ_KINDS = new Set(['FRZ', 'FRZ_RPZ']);
const SUPERSEDED = new Set(['ATZ', 'CTR', 'MATZ', 'TMA']);
const polysOf = (g) => !g ? [] : g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
const vertsOf = (f) => polysOf(f.geometry).flat(1);
const insideFeature = (p, f) => polysOf(f.geometry).some((poly) => geo.pointInGeometry(p, { type: 'Polygon', coordinates: poly }));
function ptSegM(p, a, b) {
  const k = Math.cos(geo.rad(p[1])) * 111320, m = 110540;
  const ax = (a[0] - p[0]) * k, ay = (a[1] - p[1]) * m, bx = (b[0] - p[0]) * k, by = (b[1] - p[1]) * m;
  const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy, t = L ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0;
  return Math.hypot(ax + t * dx, ay + t * dy);
}
function featureDistM(a, b) {
  if (vertsOf(a).some((p) => insideFeature(p, b)) || vertsOf(b).some((p) => insideFeature(p, a))) return 0;
  let best = Infinity;
  for (const pa of polysOf(a.geometry)) for (const ra of pa) for (const pb of polysOf(b.geometry)) for (const rb of pb)
    for (let i = 1; i < ra.length; i++) for (let j = 1; j < rb.length; j++) best = Math.min(best, ptSegM(ra[i], rb[j - 1], rb[j]), ptSegM(rb[j], ra[i - 1], ra[i]));
  return best;
}
const icaoOf = (pr) => pr.icao || (/\b(EG[A-Z0-9]{2})\b/.exec(String(pr.name || '')) || [])[1] || null;
const isFrzFeature = (f) => FRZ_KINDS.has(String(f.properties?.kind || f.properties?.type || '').toUpperCase());

/** Aerodromes whose FRZ is in play: feed FRZ/RPZ features, plus local RPZs (their ATZ is the FRZ core in the local file). */
function frzContext(feedFeatures) {
  const local = localAir && localAir.layerFeatures ? localAir.layerFeatures() : [];
  const feedFrz = (feedFeatures || []).filter(isFrzFeature);
  const localRpz = local.filter((f) => f.properties?.type === 'FRZ_RPZ');
  const icaos = new Set(localRpz.map((f) => icaoOf(f.properties)).filter(Boolean));
  // local ATZs of aerodromes that have RPZs are FRZ cores
  const localCore = local.filter((f) => (f.properties?.type === 'FRZ_RPZ') || (f.properties?.type === 'ATZ' && icaos.has(icaoOf(f.properties))));
  return { feedFrz, localCore, icaos, any: feedFrz.length > 0 || localCore.length > 0 };
}
const nearFrz = (f, ctx) => [...ctx.feedFrz, ...ctx.localCore].some((z) => featureDistM(f, z) <= AERODROME_ZONE_KM * 1000);

/** Feed hits: drop ATZ entries superseded by an FRZ. */
function dropSupersededFeedHits(res, ctx) {
  if (!ctx.feedFrz.length) return res;
  const drop = (h) => SUPERSEDED.has(String(h.type).toUpperCase());
  const gone = res.airspace.filter(drop).map((h) => h.name);
  if (!gone.length) return res;
  return { airspace: res.airspace.filter((h) => !drop(h)), blocks: res.blocks.filter((b) => !SUPERSEDED.has(String(b.type).toUpperCase())), warnings: res.warnings, superseded: gone };
}

/**
 * Local-file results: for aerodromes with an FRZ, keep the ATZ (the FRZ core) and RPZs as blocks labelled FRZ,
 * and drop CTR/MATZ/TMA entries belonging to that aerodrome. air = checkAirspace(plan) result.
 */
function filterLocalAirspace(plan, air, ctx) {
  if (!air || !ctx.localCore.length) return { blocks: air?.blocks || [], warnings: air?.warnings || [], airspace: air?.airspace || [], superseded: [] };
  const local = localAir.layerFeatures();
  const superseded = [];
  const dropKeys = new Set();
  for (const h of air.airspace || []) {
    const t = String(h.type || '');
    if (!SUPERSEDED.has(t)) continue;
    const f = local.find((x) => x.properties?.name === h.name && x.properties?.type === h.type);
    if (t === 'ATZ') {
      const ic = f ? icaoOf(f.properties) : null;
      if (ic && ctx.icaos.has(ic)) { h.type = 'FRZ'; h.label_as = 'FRZ'; }   // ATZ of an FRZ aerodrome is the FRZ core: still blocks, shown as FRZ
      continue;
    }
    if (f && nearFrz(f, ctx)) { dropKeys.add(h.name + '|' + t); superseded.push(h.name); }
  }
  if (!dropKeys.size && !(air.airspace || []).some((h) => h.label_as)) return { blocks: air.blocks || [], warnings: air.warnings || [], airspace: air.airspace || [], superseded };
  const dropped = (air.airspace || []).filter((h) => dropKeys.has(h.name + '|' + h.type));
  const msgHas = (m, h) => String(m).includes(h.name + ' (');
  return {
    blocks: (air.blocks || []).filter((b) => b.code !== 'airspace' || !dropped.some((h) => msgHas(b.message, h))),
    warnings: (air.warnings || []).filter((w) => w.code !== 'airspace' || !dropped.some((h) => msgHas(w.message, h))),
    airspace: (air.airspace || []).filter((h) => !dropKeys.has(h.name + '|' + h.type)),
    superseded,
  };
}

// Airspace kinds from air.uk.airspace@1. FRZ, RPZ, ATZ, restricted and prohibited block; danger warns.
const FEED_BLOCK = new Set(['FRZ', 'FRZ_RPZ', 'ATZ', 'RESTRICTED', 'PROHIBITED']);
const FT = 0.3048;
function checkFeedAirspace(plan, fc, points) {
  const route = routeGeometry(plan, points);
  const topM = plan.terrain?.available ? (plan.terrain.maxGroundM || 0) + (plan.stats?.max_agl_m ?? 120) : null;
  const hits = [];
  for (const f of fc.features || []) {
    const p = f.properties || {}, g = f.geometry;
    if (!g) continue;
    const lo = p.lower || {};
    // Skip zones whose base is above the drone: flight levels, or AMSL bases above the highest ground + height.
    if (lo.ref === 'FL' && (lo.fl ?? lo.ft / 100) >= 10) continue;
    if (lo.ref === 'AMSL' && Number.isFinite(lo.ft) && lo.ft > 500 && (topM == null || lo.ft * FT > topM + 100)) continue;
    let shape = null;
    if (g.type === 'Polygon') shape = { kind: 'polygon', polys: [g.coordinates] };
    else if (g.type === 'MultiPolygon') shape = { kind: 'polygon', polys: g.coordinates };
    if (!shape || !routeHitsShape(shape, route)) continue;
    const kind = String(p.kind || '').toUpperCase();
    hits.push({ name: (p.designator ? p.designator + ' ' : '') + (p.name || ''), type: kind, level: FEED_BLOCK.has(kind) ? 'block' : 'warn', lower: lo.ft ?? null, upper: p.upper?.ft ?? null, source: 'Crosspoint air.uk.airspace@1' });
  }
  const blocks = [], warnings = [];
  for (const h of hits) {
    const label = h.name + ' (' + (h.type === 'FRZ_RPZ' ? 'Flight Restriction Zone runway protection zone' : h.type === 'FRZ' ? 'Flight Restriction Zone' : h.type === 'ATZ' ? 'aerodrome traffic zone' : h.type.toLowerCase().replace(/_/g, ' ') + ' area') + ')';
    if (h.level === 'block') blocks.push({ code: 'airspace', airspace: h.name, type: h.type, message: 'Route enters ' + label + '. Flying here needs permission from the aerodrome / controlling authority (FRZ: ATC permission via the CAA process).' });
    else warnings.push({ level: 'danger', code: 'airspace', message: 'Route enters ' + label + '. Check activation/NOTAMs and get permission where needed.' });
  }
  return { airspace: hits, blocks, warnings };
}

/**
 * After planning: add warnings + NOTAMs from Crosspoint and a data_sources
 * list (source, age, status) for the UI. Mutates and returns plan.
 *  air = result of checkAirspace(plan) (static layer), already merged by the caller.
 */
async function applyExternal(plan, client, air, samplePts) {
  const now = Date.now();
  const src = [];
  const w = plan.wind;
  if (w) {
    const prov = w.provider || (w.source === 'operator' ? 'operator' : 'unknown');
    const fb = prov === 'open-meteo' || prov === 'crosspoint-metar';
    if (prov === 'open-meteo') plan.warnings.push({ level: 'warn', code: 'wind_fallback', message: 'Crosspoint wind unavailable (' + w.fallback_reason + '). Using Open-Meteo directly instead — cross-check the wind before flying.' });
    if (prov === 'crosspoint-metar') plan.warnings.push({ level: 'warn', code: 'wind_fallback', message: w.fallback_reason + ' Check the wind before flying.' });
    const label = prov === 'crosspoint' ? 'Crosspoint forecast' : prov === 'crosspoint-metar' ? 'Crosspoint METAR/TAF' : prov;
    src.push({ key: 'wind', label: 'Wind', provider: label, source: w.source, fetched_at: w.at || null, age_s: w.age_s ?? (w.at ? ageS(w.at, now) : null), status: fb ? 'fallback' : prov === 'operator' ? 'operator' : 'ok', detail: fb ? w.fallback_reason : w.note || null });
  } else src.push({ key: 'wind', label: 'Wind', provider: 'none', source: 'none (still air assumed)', status: 'missing', detail: 'No wind from Crosspoint or the fallback; timings assume still air.' });

  const pts = samplePts || planPoints(plan);
  const wpts = samplePts || warningPoints(plan);
  const [wr, nr] = await Promise.allSettled([client.warnings(wpts.length ? wpts : pts), client.notams(plan, pts)]);
  if (wr.status === 'fulfilled') {
    const { meta, hits } = wr.value;
    for (const h of hits) {
      const lvl = h.severity === 'red' || h.severity === 'amber' ? 'danger' : h.severity === 'yellow' ? 'info' : 'warn';
      plan.warnings.push({ level: lvl, code: 'met_warning', message: 'Met Office ' + (h.label || (String(h.severity).toUpperCase() + ' ' + h.weather)) + (h.region ? ' — ' + h.region : '') + (h.synthesized ? ' (area approximated from council boundaries)' : '') + (h.valid_to ? ' Valid until ' + String(h.valid_to).replace('T', ' ').slice(0, 16) + 'Z.' : '') });
    }
    if (meta.status === 'stale') plan.warnings.push({ level: 'warn', code: 'warnings_stale', message: 'Met Office warnings from Crosspoint are marked stale' + (meta.age_s != null ? ' (' + Math.round(meta.age_s / 60) + ' min since last fetch)' : '') + ' — check the Met Office site.' });
    src.push({ ...meta, label: 'Weather warnings', detail: hits.length ? hits.length + ' warning(s) cover the route' : 'none cover the route' });
  } else {
    const msg = String(wr.reason?.message || wr.reason).slice(0, 160);
    plan.warnings.push({ level: 'warn', code: 'warnings_unavailable', message: 'Met Office warnings unavailable from Crosspoint (' + msg + '). Check the Met Office warnings page before flying.' });
    src.push({ key: 'warnings', label: 'Weather warnings', provider: 'crosspoint', source: 'Crosspoint /warnings/at', status: 'missing', detail: msg });
  }
  if (nr.status === 'fulfilled') {
    const { meta, hits } = nr.value;
    plan.notams = hits;
    for (const h of hits) {
      const text = h.location + ' ' + h.id + ' (' + h.q_code + (String(h.geometry).startsWith('q-') ? ', position approximate' : '') + (h.starts_later ? ', starts ' + String(h.valid_from).replace('T', ' ').slice(0, 16) + 'Z, during the planned flight window' : '') + '): ' + h.text;
      if (h.level === 'block') plan.blocks.push({ code: 'notam', airspace: h.id, type: h.q_code, message: 'Route enters an active restriction NOTAM — ' + text });
      else plan.warnings.push({ level: 'warn', code: 'notam', message: 'Active NOTAM on the route — ' + text });
    }
    if (meta.status === 'stale') plan.warnings.push({ level: 'warn', code: 'notam_stale', message: 'NOTAM data from Crosspoint is stale (PIB issued ' + (meta.pib_issued || 'unknown') + '). Get a fresh briefing (NATS PIB / Drone Assist) before flying.' });
    src.push({ ...meta, label: 'NOTAMs', detail: (meta.detail ? meta.detail + '. ' : '') + hits.length + ' relevant to the route' });
  } else {
    const msg = String(nr.reason?.message || nr.reason).slice(0, 160);
    plan.warnings.push({ level: 'danger', code: 'notam_unavailable', message: 'NOTAMs unavailable from Crosspoint (' + msg + '). NOT checked — get a NOTAM briefing before flying.' });
    src.push({ key: 'notams', label: 'NOTAMs', provider: 'crosspoint', source: 'Crosspoint /notams?bbox&kind=uas', status: 'missing', detail: msg });
  }

  const lmeta = air?.source || null;
  let airDone = false;
  if (typeof client.airspace === 'function') {
    try {
      const { body, fr, bbox } = await client.airspace(plan, pts);
      const ctx = frzContext(body.features);
      const res = dropSupersededFeedHits(checkFeedAirspace(plan, body, pts), ctx);
      // Feed is primary for FRZ/ATZ/restricted/prohibited/danger. CTR/MATZ are not in the feed, so local CTR/MATZ warnings
      // are kept, except those belonging to an aerodrome whose FRZ is in the feed (the FRZ supersedes them).
      const loc = filterLocalAirspace(plan, air, ctx);
      const keepLocal = (air?.warnings || []).filter((x) => x.code === 'airspace' && /CTR|MATZ/.test(x.message) && loc.warnings.includes(x));
      plan.blocks = (plan.blocks || []).filter((b) => b.code !== 'airspace');
      plan.warnings = plan.warnings.filter((x) => x.code !== 'airspace');
      plan.blocks.push(...res.blocks);
      plan.warnings.push(...res.warnings, ...keepLocal);
      plan.airspace = [...res.airspace, ...((loc.airspace || []).filter((h) => h.type === 'CTR' || h.type === 'MATZ'))];
      plan.airspace_source = { provider: 'crosspoint', schema: body.schema, cycle: body.cycle || null, effective_to: body.effective_to || null, fetched_at: fr.fetched_at, bbox };
      const nextCycle = body.effective_to ? String(body.effective_to).slice(0, 10) : null;
      src.push({ key: 'airspace', label: 'Airspace boundaries', provider: 'crosspoint', source: 'UK airspace via Crosspoint (/airspace/uk, ' + (body.source || 'NATS UAS dataset') + ')', fetched_at: fr.fetched_at, source_issued_at: fr.source_issued_at, age_s: fr.age_s, stale: false, status: 'ok', cycle: body.cycle || null, next_cycle: nextCycle, detail: 'AIRAC ' + (body.cycle || 'unknown') + (nextCycle ? ', next cycle ' + nextCycle : '') + '. ' + body.features.length + ' zones near the route, ' + res.airspace.length + ' on it.' + (keepLocal.length ? ' CTR/MATZ warnings still come from the local file.' : '') + (loc.superseded.length || res.superseded?.length ? ' ATZ/CTR/MATZ superseded by the FRZ: ' + [...(res.superseded || []), ...loc.superseded].join(', ') + '.' : '') });
      airDone = true;
    } catch (e) {
      var airErr = String(e.message || e).slice(0, 160);
    }
  }
  if (!airDone) {
    const why = typeof airErr === 'string' ? airErr : 'Crosspoint airspace not checked';
    // Same FRZ rule on the local file: ATZ of an FRZ aerodrome is shown as FRZ; its CTR/MATZ are dropped.
    if (air) {
      const loc = filterLocalAirspace(plan, air, frzContext([]));
      const droppedW = (air.warnings || []).filter((x) => x.code === 'airspace' && !loc.warnings.includes(x));
      const droppedB = (air.blocks || []).filter((x) => x.code === 'airspace' && !loc.blocks.includes(x));
      plan.warnings = plan.warnings.filter((x) => !droppedW.includes(x));
      plan.blocks = plan.blocks.filter((x) => !droppedB.includes(x));
      for (const b of plan.blocks) if (b.code === 'airspace' && /^ATZ /.test(String(b.airspace)) && ctxIcaoHasRpz(b.airspace)) { b.type = 'FRZ'; b.message = b.message.replace('(aerodrome traffic zone — part of the FRZ)', '(Flight Restriction Zone)'); }
      plan.airspace = loc.airspace;
    }
    plan.warnings.push({ level: 'warn', code: 'airspace_local', message: 'Airspace boundaries (FRZ/ATZ/restricted/danger) come from a local file' + (lmeta?.generated ? ' generated ' + lmeta.generated : '') + ', not from Crosspoint (' + why + '). Changes since that file was built are not picked up — check an approved FRZ app before flying.' });
    src.push({ key: 'airspace', label: 'Airspace boundaries', provider: 'local', source: 'server/data/uk-airspace-drone.json (estate dataset dated 2026-07-31 + FRZ runway zones from OurAirports)', fetched_at: lmeta?.generated || null, age_s: lmeta?.generated ? ageS(lmeta.generated, now) : null, status: 'fallback', detail: 'FALLBACK: ' + why + '; this static file is used.' });
  }
  plan.data_sources = src;
  plan.blocked = plan.blocks.length > 0;
  return plan;
}

module.exports = { makeClient, windProvider, checkFeedAirspace, frzContext, filterLocalAirspace, applyExternal, planPoints, warningPoints, routeGeometry, routeBbox, flightWindow, shapeOf, routeHitsShape, notamGeometry, relevantNotams, relevantShapedNotams, coords, notamTime, LIMITS, defaultFetchJson };
