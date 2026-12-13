// Drone mission planner: turns a search zone, drawn polygon, line or point into
// a DJI Fly waypoint mission (Air 3S first), with terrain-aware heights,
// camera-driven spacing, flight-time/battery estimates and UK CAA warnings.
//
// Every height in the output is metres ABOVE THE TAKE-OFF POINT, because that
// is all DJI Fly understands (no terrain follow on the Air 3S). Terrain is
// baked in: height = target AGL + ground(wp) - ground(take-off).
const { CAMERAS, AIRFRAMES, footprint, gsdCm, heightForGsd } = require('./camera');
const geo = require('./geo');

const TYPES = ['grid', 'crosshatch', 'corridor', 'orbit', 'waypoint'];
const UK_MAX_AGL_M = 120;

function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

function normaliseParams(p = {}) {
  const airframe = AIRFRAMES[p.airframe] || AIRFRAMES.air3s;
  const camera = CAMERAS[p.camera] || CAMERAS[airframe.defaultCamera];
  let altitude = num(p.altitude_agl_m, null);
  if (altitude == null && p.gsd_cm != null) altitude = heightForGsd(camera, num(p.gsd_cm, 2.5));
  if (altitude == null) altitude = 60;
  return {
    airframe, camera,
    altitude: clamp(altitude, 5, 500),
    frontOverlap: clamp(num(p.front_overlap, 75), 0, 95) / 100,
    sideOverlap: clamp(num(p.side_overlap, 65), 0, 95) / 100,
    angleDeg: num(p.angle_deg, null), // null = auto (longest edge)
    speed: clamp(num(p.speed_ms, 8), 1, airframe.maxSpeedMs),
    gimbalPitch: clamp(num(p.gimbal_pitch, -90), -90, 0),
    capture: ['photo', 'video', 'none'].includes(p.capture) ? p.capture : 'photo',
    terrainFollow: p.terrain_follow !== false,
    terrainStepM: clamp(num(p.terrain_step_m, 40), 10, 500),
    margin: clamp(num(p.margin_m, 0), 0, 500),
    corridorWidth: clamp(num(p.corridor_width_m, 60), 5, 2000),
    corridorPasses: p.corridor_passes != null ? clamp(Math.round(num(p.corridor_passes, 0)), 1, 20) : null,
    orbitRadius: clamp(num(p.orbit_radius_m, 50), 5, 2000),
    orbitPoints: p.orbit_points != null ? clamp(Math.round(num(p.orbit_points, 24)), 4, 72) : null,
    orbitClockwise: p.orbit_clockwise !== false,
    orbitLoops: clamp(Math.round(num(p.orbit_loops, 1)), 1, 5),
    takeoff: Array.isArray(p.takeoff) && p.takeoff.length >= 2 ? [Number(p.takeoff[0]), Number(p.takeoff[1])] : null,
    finishAction: ['goHome', 'autoLand', 'noAction', 'gotoFirstWaypoint'].includes(p.finish_action) ? p.finish_action : 'goHome',
    rcLost: p.rc_lost === 'hover' ? 'hover' : 'goBack',
    takeoffSecurityHeight: clamp(num(p.takeoff_security_height_m, 30), 2, 120),
    name: String(p.name || 'Search mission').slice(0, 80),
  };
}

// ── pattern generators, in local XY metres ──

// Lawnmower over a polygon ring. Lines run along 'angle' (radians, from +x).
function lawnmowerXY(ringXY, spacing, angle) {
  const rot = ringXY.map((pt) => geo.rotate(pt, -angle));
  let minY = Infinity, maxY = -Infinity;
  for (const [, y] of rot) { minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  const lines = [];
  const n = Math.max(1, Math.ceil((maxY - minY) / spacing));
  const step = (maxY - minY) / n;
  const start = n === 1 ? (minY + maxY) / 2 : minY + step / 2;
  const count = n === 1 ? 1 : n;
  for (let i = 0; i < count; i++) {
    const y = n === 1 ? start : minY + step * (i + 0.5);
    const xs = [];
    for (let a = 0, b = rot.length - 1; a < rot.length; b = a++) {
      const [x1, y1] = rot[a], [x2, y2] = rot[b];
      if ((y1 > y) !== (y2 > y)) xs.push(x1 + ((y - y1) * (x2 - x1)) / (y2 - y1));
    }
    xs.sort((p, q) => p - q);
    for (let k = 0; k + 1 < xs.length; k += 2) lines.push({ y, x1: xs[k], x2: xs[k + 1] });
  }
  // Boustrophedon: alternate direction line to line.
  lines.sort((p, q) => p.y - q.y || p.x1 - q.x1);
  const pts = [];
  lines.forEach((l, i) => {
    const seg = i % 2 === 0 ? [[l.x1, l.y], [l.x2, l.y]] : [[l.x2, l.y], [l.x1, l.y]];
    for (const s of seg) pts.push({ xy: geo.rotate(s, angle), legEnd: true });
  });
  return { points: pts, lines: lines.length };
}

function longestEdgeAngle(ringXY) {
  let best = 0, ang = 0;
  for (let i = 1; i < ringXY.length; i++) {
    const dx = ringXY[i][0] - ringXY[i - 1][0], dy = ringXY[i][1] - ringXY[i - 1][1];
    const d = Math.hypot(dx, dy);
    if (d > best) { best = d; ang = Math.atan2(dy, dx); }
  }
  return ang;
}

function bufferRing(ringXY, m) {
  if (!m) return ringXY;
  const c = geo.centroid(ringXY);
  return ringXY.map(([x, y]) => {
    const dx = x - c[0], dy = y - c[1], d = Math.hypot(dx, dy) || 1;
    return [x + (dx / d) * m, y + (dy / d) * m];
  });
}

function offsetPolyline(ptsXY, off) {
  const out = [];
  for (let i = 0; i < ptsXY.length; i++) {
    const a = ptsXY[Math.max(0, i - 1)], b = ptsXY[Math.min(ptsXY.length - 1, i + 1)];
    const dx = b[0] - a[0], dy = b[1] - a[1], d = Math.hypot(dx, dy) || 1;
    out.push([ptsXY[i][0] - (dy / d) * off, ptsXY[i][1] + (dx / d) * off]);
  }
  return out;
}

// Insert points along each leg so no gap exceeds 'step' metres.
function densify(points, step) {
  if (!step || points.length < 2) return points;
  const out = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1].xy, b = points[i].xy;
    const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const n = Math.floor(d / step);
    // Only densify along survey legs (both ends on the same line) for photos.
    if (points[i].noDensify) { out.push(points[i]); continue; }
    for (let k = 1; k < n; k++) {
      const t = k / n;
      out.push({ xy: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], inserted: true });
    }
    if (n >= 1 && d - (n - 1) * (d / n) < 0.5) { /* coincident */ }
    out.push(points[i]);
  }
  return out;
}

// Main entry. 'input' carries the geometry: { polygon } | { line } | { center } | { points }.
// 'elevation' is an optional async (lonlats[]) => metres[]|null.
async function planMission(type, input, rawParams = {}, opts = {}) {
  if (!TYPES.includes(type)) throw Object.assign(new Error('Unknown mission type: ' + type), { status: 400 });
  const P = normaliseParams(rawParams);
  const warnings = [];
  const cam = P.camera;
  const fp = footprint(cam, P.altitude);
  const photoSpacing = fp.heightM * (1 - P.frontOverlap); // portrait-of-travel: image height along track
  const lineSpacing = fp.widthM * (1 - P.sideOverlap);

  // Pick a reference point and project.
  let ref;
  const ring = input.polygon ? geo.outerRing(input.polygon) : null;
  const line = input.line ? geo.lineCoords(input.line) : null;
  if ((type === 'grid' || type === 'crosshatch') && !(ring && ring.length >= 4)) throw Object.assign(new Error('A polygon (zone or drawn area) is needed for ' + type), { status: 400 });
  if (type === 'corridor' && !(line && line.length >= 2)) throw Object.assign(new Error('A line with at least two points is needed for a corridor'), { status: 400 });
  if (type === 'orbit' && !input.center) throw Object.assign(new Error('A centre point is needed for an orbit'), { status: 400 });
  if (type === 'waypoint' && !(Array.isArray(input.points) && input.points.length >= 1)) throw Object.assign(new Error('At least one waypoint is needed'), { status: 400 });
  if (ring) ref = ring[0]; else if (line) ref = line[0]; else if (input.center) ref = input.center; else ref = input.points[0];
  const proj = geo.makeProjection(ref[1], ref[0]);

  let pts = []; // {xy, legEnd?, heading?, gimbal?, photo?}
  let meta = { lines: 0 };
  let photoMode = P.capture === 'photo';
  let poi = null;

  if (type === 'grid' || type === 'crosshatch') {
    const rxy = bufferRing(ring.map(proj.toXY), P.margin);
    const angle = P.angleDeg != null ? geo.rad(90 - P.angleDeg) : longestEdgeAngle(rxy); // angle_deg is a compass bearing
    const a = lawnmowerXY(rxy, lineSpacing, angle);
    pts = a.points; meta.lines = a.lines;
    if (type === 'crosshatch') {
      const b = lawnmowerXY(rxy, lineSpacing, angle + Math.PI / 2);
      // join: start the cross pass from whichever end is nearer
      const last = pts[pts.length - 1].xy;
      const d0 = Math.hypot(b.points[0].xy[0] - last[0], b.points[0].xy[1] - last[1]);
      const d1 = Math.hypot(b.points[b.points.length - 1].xy[0] - last[0], b.points[b.points.length - 1].xy[1] - last[1]);
      const bp = d1 < d0 ? b.points.slice().reverse() : b.points;
      if (bp[0]) bp[0] = { ...bp[0], noDensify: true };
      pts = pts.concat(bp); meta.lines += b.lines;
      if (P.gimbalPitch === -90) warnings.push({ level: 'info', code: 'crosshatch_oblique', message: 'Crosshatch is normally flown with an oblique gimbal (-60° to -70°) for 3D models; nadir is set.' });
    }
    // Survey legs: transit between lines shouldn't be photographed/densified.
    for (let i = 1; i < pts.length; i += 2) { /* odd index = leg end; next point starts a new leg */ if (pts[i + 1]) pts[i + 1].noDensify = true; }
  } else if (type === 'corridor') {
    const lxy = line.map(proj.toXY);
    const passes = P.corridorPasses || Math.max(1, Math.ceil(P.corridorWidth / Math.max(lineSpacing, 1)));
    const span = (passes - 1) * lineSpacing;
    for (let i = 0; i < passes; i++) {
      const off = -span / 2 + i * lineSpacing;
      let pl = offsetPolyline(lxy, off);
      if (i % 2 === 1) pl = pl.reverse();
      pl.forEach((xy, k) => pts.push({ xy, noDensify: k === 0 && i > 0 }));
    }
    meta.lines = passes;
  } else if (type === 'orbit') {
    const c = proj.toXY(input.center);
    poi = input.center;
    const n = P.orbitPoints || clamp(Math.round((2 * Math.PI * P.orbitRadius) / 25), 8, 36);
    const total = n * P.orbitLoops;
    for (let i = 0; i <= total; i++) {
      const t = (i / n) * 2 * Math.PI * (P.orbitClockwise ? -1 : 1);
      const xy = [c[0] + P.orbitRadius * Math.cos(t), c[1] + P.orbitRadius * Math.sin(t)];
      pts.push({ xy, noDensify: true });
    }
    // Gimbal looks at the centre unless set: atan(height / radius).
    if (rawParams.gimbal_pitch == null) P.gimbalPitch = -Math.round(geo.deg(Math.atan2(P.altitude, P.orbitRadius)));
    photoMode = P.capture === 'photo';
  } else if (type === 'waypoint') {
    pts = input.points.map((p) => ({ xy: proj.toXY(p), noDensify: true, aglOverride: Number.isFinite(Number(p[2])) ? Number(p[2]) : null }));
  }

  // Densify: photo positions along survey legs, plus terrain steps.
  if (photoMode && (type === 'grid' || type === 'crosshatch' || type === 'corridor')) {
    pts = densify(pts, Math.max(1, photoSpacing));
    for (const p of pts) p.photo = true;
    // Transit legs (noDensify) don't get a photo at their start point's
    // predecessor; keep photos on every survey point.
  } else if (P.terrainFollow && type !== 'orbit' && type !== 'waypoint') {
    pts = densify(pts, P.terrainStepM);
  }
  if (type === 'orbit' && photoMode) for (const p of pts) p.photo = true;

  // Back to lon/lat and headings.
  let wps = pts.map((p) => ({ lonlat: proj.toLonLat(p.xy), photo: !!p.photo, agl: p.aglOverride ?? P.altitude }));
  for (let i = 0; i < wps.length; i++) {
    if (poi) wps[i].heading = geo.bearing(wps[i].lonlat, poi);
    else if (i < wps.length - 1) wps[i].heading = geo.bearing(wps[i].lonlat, wps[i + 1].lonlat);
    else wps[i].heading = wps[i - 1]?.heading ?? 0;
    wps[i].gimbal = P.gimbalPitch;
  }

  // Terrain.
  const takeoff = P.takeoff || wps[0].lonlat;
  let terrain = { source: null, available: false };
  if (P.terrainFollow && typeof opts.elevation === 'function') {
    try {
      const elev = await opts.elevation([takeoff, ...wps.map((w) => w.lonlat)]);
      if (elev && elev.every((e) => Number.isFinite(e))) {
        const t0 = elev[0];
        wps.forEach((w, i) => { w.ground = elev[i + 1]; });
        terrain = { source: opts.elevationSource || 'dem', available: true, takeoffGroundM: round(t0, 1), minGroundM: round(Math.min(...elev), 1), maxGroundM: round(Math.max(...elev), 1) };
        for (const w of wps) w.height = w.agl + (w.ground - t0);
      }
    } catch (e) {
      warnings.push({ level: 'warn', code: 'terrain_unavailable', message: 'Elevation lookup failed (' + e.message + '); heights assume flat ground.' });
    }
  }
  if (!terrain.available) {
    for (const w of wps) w.height = w.agl;
    if (P.terrainFollow) warnings.push({ level: 'warn', code: 'terrain_flat', message: 'No terrain data: heights assume flat ground from take-off. Check the site for slopes before flying.' });
  }
  for (const w of wps) {
    if (w.height < 5) {
      warnings.push({ level: 'warn', code: 'low_waypoint', message: 'A waypoint would be below 5 m above take-off (ground rises/falls steeply); raised to 5 m.' });
      w.height = 5;
    }
  }

  // ── UK CAA sense ──
  const maxAgl = Math.max(...wps.map((w) => (terrain.available ? w.height - (w.ground - terrain.takeoffGroundM) : w.height)));
  const maxRel = Math.max(...wps.map((w) => w.height));
  if (maxAgl > UK_MAX_AGL_M) warnings.push({ level: 'danger', code: 'over_120m_agl', message: 'Planned height reaches ' + Math.round(maxAgl) + ' m above ground: over the UK 120 m (400 ft) open-category limit. Needs specific-category authorisation (or an exemption for emergency services).' });
  if (maxRel > UK_MAX_AGL_M && maxAgl <= UK_MAX_AGL_M) warnings.push({ level: 'warn', code: 'over_120m_rel', message: 'Some waypoints are ' + Math.round(maxRel) + ' m above take-off (falling ground). DJI Fly\'s max altitude must be raised to fly them, and heights are still ≤120 m above the ground below.' });
  const dEdge = wps.map((w) => geo.haversine(takeoff, w.lonlat));
  const maxRange = Math.max(...dEdge);
  if (maxRange > 500) warnings.push({ level: 'warn', code: 'vlos', message: 'Mission reaches ' + Math.round(maxRange) + ' m from take-off. Keep visual line of sight (or use observers / BVLOS authorisation).' });

  // ── Timing / battery ──
  let dist = geo.haversine(takeoff, wps[0].lonlat);
  for (let i = 1; i < wps.length; i++) dist += geo.haversine(wps[i - 1].lonlat, wps[i].lonlat);
  dist += geo.haversine(wps[wps.length - 1].lonlat, takeoff);
  const climb = P.takeoffSecurityHeight / P.airframe.climbMs + Math.max(...wps.map((w) => w.height)) / P.airframe.climbMs + Math.max(...wps.map((w) => w.height)) / P.airframe.descendMs;
  const photoStops = wps.filter((w) => w.photo).length;
  const turnPenalty = (type === 'orbit' ? 0 : 3) * (meta.lines || wps.length / 4);
  const timeS = dist / P.speed + climb + photoStops * 1.0 + turnPenalty;
  const batteryBudgetS = P.airframe.plannedFlightMin * 60;

  if (photoMode && type !== 'orbit' && type !== 'waypoint') {
    const interval = photoSpacing / P.speed;
    if (interval < cam.minPhotoIntervalS) {
      const vmax = Math.floor((photoSpacing / cam.minPhotoIntervalS) * 10) / 10;
      warnings.push({ level: 'warn', code: 'photo_interval', message: 'Photos would be ' + interval.toFixed(1) + ' s apart; the camera needs ~' + cam.minPhotoIntervalS + ' s. Slow to ' + vmax + ' m/s or reduce front overlap.' });
    }
  }

  // ── Split into DJI Fly missions: ≤200 waypoints and ≤ one battery each ──
  const maxWp = Math.min(P.airframe.maxWaypoints, num(rawParams.max_waypoints_per_mission, 200));
  const parts = splitParts(wps, takeoff, P, maxWp, batteryBudgetS);
  if (parts.length > 1) warnings.push({ level: 'info', code: 'split', message: 'Mission split into ' + parts.length + ' DJI Fly missions (≤' + maxWp + ' waypoints, ≤' + P.airframe.plannedFlightMin + ' min each). Fly them in order, swapping batteries between.' });

  const areaM2 = ring ? polygonArea(ring.map(proj.toXY)) : null;
  return {
    type, name: P.name,
    params: {
      airframe: P.airframe.id, camera: cam.id, altitude_agl_m: round(P.altitude, 1), gsd_cm: round(gsdCm(cam, P.altitude), 2),
      front_overlap: Math.round(P.frontOverlap * 100), side_overlap: Math.round(P.sideOverlap * 100), speed_ms: P.speed,
      gimbal_pitch: P.gimbalPitch, capture: P.capture, terrain_follow: P.terrainFollow, finish_action: P.finishAction,
      rc_lost: P.rcLost, takeoff_security_height_m: P.takeoffSecurityHeight,
    },
    camera: { label: cam.label, footprint_w_m: round(fp.widthM, 1), footprint_h_m: round(fp.heightM, 1), photo_spacing_m: round(photoSpacing, 1), line_spacing_m: round(lineSpacing, 1) },
    takeoff, terrain,
    stats: {
      waypoints: wps.length, photos: photoStops, lines: meta.lines, distance_m: Math.round(dist), est_time_s: Math.round(timeS),
      battery_pct: Math.round((timeS / batteryBudgetS) * 100), batteries: parts.length, area_m2: areaM2 != null ? Math.round(areaM2) : null,
      max_agl_m: round(maxAgl, 1), max_height_rel_takeoff_m: round(maxRel, 1), max_range_m: Math.round(maxRange),
    },
    waypoints: wps.map((w, i) => ({ i, lon: round(w.lonlat[0], 7), lat: round(w.lonlat[1], 7), height: round(w.height, 1), agl: round(w.agl, 1), ground: w.ground != null ? round(w.ground, 1) : null, heading: round(w.heading, 1), gimbal: w.gimbal, photo: w.photo })),
    parts,
    poi: poi ? { lon: poi[0], lat: poi[1] } : null,
    warnings,
  };
}

function splitParts(wps, takeoff, P, maxWp, budgetS) {
  const parts = [];
  let start = 0;
  while (start < wps.length) {
    let end = start, t = 0;
    while (end < wps.length && end - start < maxWp) {
      const prev = end === start ? takeoff : [wps[end - 1].lonlat[0], wps[end - 1].lonlat[1]];
      const leg = geo.haversine(prev, wps[end].lonlat) / P.speed + (wps[end].photo ? 1 : 0);
      const home = geo.haversine(wps[end].lonlat, takeoff) / P.speed + 60; // RTH + landing reserve
      if (end > start + 1 && t + leg + home > budgetS) break;
      t += leg; end++;
    }
    parts.push({ index: parts.length, from: start, to: end - 1, waypoints: end - start, est_time_s: Math.round(t + geo.haversine(wps[end - 1].lonlat, takeoff) / P.speed + 60) });
    start = end;
  }
  return parts;
}

function polygonArea(ringXY) {
  let a = 0;
  for (let i = 0, j = ringXY.length - 1; i < ringXY.length; j = i++) a += (ringXY[j][0] + ringXY[i][0]) * (ringXY[j][1] - ringXY[i][1]);
  return Math.abs(a / 2);
}
function round(v, d) { const k = 10 ** d; return Math.round(v * k) / k; }

module.exports = { planMission, normaliseParams, TYPES, UK_MAX_AGL_M, _internal: { lawnmowerXY, densify, splitParts, polygonArea } };
