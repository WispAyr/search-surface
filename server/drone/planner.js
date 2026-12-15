// Drone mission planner: turns a search zone, drawn polygon, line or point into
// DJI Fly waypoint missions (Air 3S first), with terrain-aware heights,
// camera-driven spacing, wind-aware timing and battery, return-to-home safety
// blocks, multiple launch sites (VLOS) and multi-drone sector splits.
//
// Every height in the output is metres ABOVE THAT PART'S TAKE-OFF POINT, because
// that is all DJI Fly understands (no terrain follow on the Air 3S). Terrain is
// baked in: height = target AGL + ground(wp) - ground(take-off) (+ drone stagger).
const { CAMERAS, AIRFRAMES, footprint, gsdCm, heightForGsd } = require('./camera');
const geo = require('./geo');
const wind = require('./wind');

const TYPES = ['grid', 'crosshatch', 'corridor', 'orbit', 'waypoint'];
const UK_MAX_AGL_M = 120;
const VLOS_M = 500;
const HARD_RESERVE_PCT = 20;   // block: home against the wind must leave ≥ 20 %
const PLAN_RESERVE_PCT = 30;   // parts are planned to land with ≥ 30 %

function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function round(v, d) { const k = 10 ** d; return Math.round(v * k) / k; }

function normaliseParams(p = {}) {
  const airframe = AIRFRAMES[p.airframe] || AIRFRAMES.air3s;
  const camera = CAMERAS[p.camera] || CAMERAS[airframe.defaultCamera];
  let altitude = num(p.altitude_agl_m, null);
  if (altitude == null && p.gsd_cm != null && p.gsd_cm !== '') altitude = heightForGsd(camera, num(p.gsd_cm, 2.5));
  if (altitude == null) altitude = 60;
  let drones = 1, droneNames = null;
  if (Array.isArray(p.drones)) { droneNames = p.drones.map((d) => String(d?.name || d?.slug || d).slice(0, 40)).slice(0, 8); drones = Math.max(1, droneNames.length); }
  else drones = clamp(Math.round(num(p.drones, 1)), 1, 8);
  return {
    airframe, camera,
    altitude: clamp(altitude, 5, 500),
    frontOverlap: clamp(num(p.front_overlap, 75), 0, 95) / 100,
    sideOverlap: clamp(num(p.side_overlap, 65), 0, 95) / 100,
    angleDeg: p.angle_deg === '' || p.angle_deg == null ? null : num(p.angle_deg, null),
    speed: clamp(num(p.speed_ms, 8), 1, airframe.maxSpeedMs),
    gimbalPitch: clamp(num(p.gimbal_pitch, -90), -90, 0),
    capture: ['photo', 'video', 'none'].includes(p.capture) ? p.capture : 'photo',
    terrainFollow: p.terrain_follow !== false,
    terrainStepM: clamp(num(p.terrain_step_m, 40), 10, 500),
    obstacleCheck: p.obstacle_check !== false,
    obstacleClearM: clamp(num(p.obstacle_clearance_m, 10), 3, 60),
    margin: clamp(num(p.margin_m, 0), 0, 500),
    corridorWidth: clamp(num(p.corridor_width_m, 60), 5, 2000),
    corridorPasses: p.corridor_passes != null ? clamp(Math.round(num(p.corridor_passes, 0)), 1, 20) : null,
    orbitRadius: clamp(num(p.orbit_radius_m, 50), 5, 2000),
    orbitPoints: p.orbit_points != null ? clamp(Math.round(num(p.orbit_points, 24)), 4, 72) : null,
    orbitClockwise: p.orbit_clockwise !== false,
    orbitLoops: clamp(Math.round(num(p.orbit_loops, 1)), 1, 5),
    takeoff: Array.isArray(p.takeoff) && p.takeoff.length >= 2 ? [Number(p.takeoff[0]), Number(p.takeoff[1])] : null,
    takeoffs: p.takeoffs && typeof p.takeoffs === 'object' ? p.takeoffs : {},
    finishAction: ['goHome', 'autoLand', 'noAction', 'gotoFirstWaypoint'].includes(p.finish_action) ? p.finish_action : 'goHome',
    rcLost: p.rc_lost === 'hover' ? 'hover' : 'goBack',
    takeoffSecurityHeight: clamp(num(p.takeoff_security_height_m, 30), 2, 120),
    name: String(p.name || 'Search mission').slice(0, 80),
    drones, droneNames,
    multiLaunch: p.multi_launch === false ? false : p.multi_launch === true ? true : 'auto',
    vlosM: clamp(num(p.vlos_m, VLOS_M), 100, 2000),
    stagger: p.altitude_stagger_m != null ? clamp(num(p.altitude_stagger_m, 10), 0, 30) : null,
    swapS: clamp(num(p.battery_swap_s, 180), 0, 1800),
    relocateS: clamp(num(p.relocate_s, 300), 0, 3600),
    rthSpeed: clamp(num(p.rth_speed_ms, 12), 3, airframe.maxSpeedMs),
    wind: wind.normaliseWind(p.wind),
  };
}

// ── pattern geometry (local XY metres) ──

// Horizontal scan segments over a ring (already rotated so lines run along x).
function scanSegments(ring, spacing) {
  let minY = Infinity, maxY = -Infinity;
  for (const [, y] of ring) { minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  const n = Math.max(1, Math.ceil((maxY - minY) / spacing));
  const step = (maxY - minY) / n;
  const segs = [];
  for (let i = 0; i < n; i++) {
    const y = n === 1 ? (minY + maxY) / 2 : minY + step * (i + 0.5);
    const xs = [];
    for (let a = 0, b = ring.length - 1; a < ring.length; b = a++) {
      const [x1, y1] = ring[a], [x2, y2] = ring[b];
      if ((y1 > y) !== (y2 > y)) xs.push(x1 + ((y - y1) * (x2 - x1)) / (y2 - y1));
    }
    xs.sort((p, q) => p - q);
    for (let k = 0; k + 1 < xs.length; k += 2) if (xs[k + 1] - xs[k] > 0.5) segs.push({ y, x1: xs[k], x2: xs[k + 1] });
  }
  return segs;
}

// Order segments as a boustrophedon path. 'axis' h = segments along x at y; v = along y at x.
function boustrophedon(segs, axis) {
  const s = segs.slice().sort((p, q) => p.y - q.y || p.x1 - q.x1);
  const pts = [];
  s.forEach((l, i) => {
    const a = i % 2 === 0 ? [l.x1, l.y] : [l.x2, l.y];
    const b = i % 2 === 0 ? [l.x2, l.y] : [l.x1, l.y];
    const conv = (p) => (axis === 'h' ? p : [p[1], p[0]]);
    pts.push({ xy: conv(a), legStart: true }, { xy: conv(b) });
  });
  return { pts, lines: s.length };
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
  return ringXY.map(([x, y]) => { const dx = x - c[0], dy = y - c[1], d = Math.hypot(dx, dy) || 1; return [x + (dx / d) * m, y + (dy / d) * m]; });
}
function offsetPolyline(ptsXY, off) {
  return ptsXY.map((p, i) => {
    const a = ptsXY[Math.max(0, i - 1)], b = ptsXY[Math.min(ptsXY.length - 1, i + 1)];
    const dx = b[0] - a[0], dy = b[1] - a[1], d = Math.hypot(dx, dy) || 1;
    return [p[0] - (dy / d) * off, p[1] + (dx / d) * off];
  });
}
// Insert points so no survey-leg gap exceeds 'step'. Transit legs (next.legStart) are left alone.
function densify(points, step) {
  if (!step || points.length < 2) return points;
  const out = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1].xy, b = points[i].xy;
    if (points[i].legStart) { out.push(points[i]); continue; }
    const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const n = Math.floor(d / step);
    for (let k = 1; k < n; k++) { const t = k / n; out.push({ xy: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t] }); }
    out.push(points[i]);
  }
  return out;
}
function polygonArea(ringXY) {
  let a = 0;
  for (let i = 0, j = ringXY.length - 1; i < ringXY.length; j = i++) a += (ringXY[j][0] + ringXY[i][0]) * (ringXY[j][1] - ringXY[i][1]);
  return Math.abs(a / 2);
}

// Split rotated-frame segments into a grid of tiles so each tile can be flown
// from one launch site inside VLOS. Returns [{ tx, ty, rect:[x0,y0,x1,y1], h:[], v:[] }].
function tileSegments(hSegs, vSegs, tileW, tileH, minX, minY, nx, ny) {
  const tiles = [];
  for (let ty = 0; ty < ny; ty++) for (let tx = 0; tx < nx; tx++) {
    const x0 = minX + tx * tileW, x1 = x0 + tileW, y0 = minY + ty * tileH, y1 = y0 + tileH;
    const h = [], v = [];
    for (const s of hSegs) if (s.y >= y0 && s.y < y1) { const a = Math.max(s.x1, x0), b = Math.min(s.x2, x1); if (b - a > 1) h.push({ y: s.y, x1: a, x2: b }); }
    // v segments are stored in swapped frame: y field = x position, x1..x2 = y range
    for (const s of vSegs) if (s.y >= x0 && s.y < x1) { const a = Math.max(s.x1, y0), b = Math.min(s.x2, y1); if (b - a > 1) v.push({ y: s.y, x1: a, x2: b }); }
    if (h.length || v.length) tiles.push({ tx, ty, rect: [x0, y0, x1, y1], h, v });
  }
  return tiles;
}

// ── main entry ──
// input: { polygon } | { line } | { center } | { points }
// opts: { elevation(lonlats)→m[], elevationSource, access(lonlat, radiusM)→{lon,lat,kind,name}|null, wind(lon,lat,heightM)→wind }

// Fold the drones-admin LiDAR result into the plan: lift any waypoint closer than P.obstacleClearM to the highest surface (tree/roof) under it,
// and check each waypoint can be seen from its launch point. Heights stay relative to take-off, as everywhere else in this planner.
function applyObstacles({ data, wl, sectors, terrain, P, warnings }) {
  const clr = P.obstacleClearM;
  let raised = 0, maxRaise = 0, losChecked = 0, losBlocked = 0, worst = null, maxObstacle = 0;
  wl.forEach(({ w, si }, k) => {
    const d = data.waypoints[k]; const L = data.launches?.[si];
    if (!d || !Number.isFinite(d.ground_m)) return;
    const launchGround = L && Number.isFinite(L.ground_m) ? L.ground_m : d.ground_m;
    const aslOf = () => (terrain.available ? d.ground_m + w.aglEff : launchGround + w.height);
    w.obstacleM = d.obstacle_m;
    maxObstacle = Math.max(maxObstacle, d.obstacle_m || 0);
    const room = aslOf() - d.surface_max_m;
    if (room < clr) { const up = clr - room; w.height += up; w.aglEff += up; raised++; maxRaise = Math.max(maxRaise, up); }
    if (d.los) {
      losChecked++;
      const margin = aslOf() - d.los.min_asl_m;
      w.losOk = margin >= 1;
      if (!w.losOk) { losBlocked++; if (!worst || margin < worst.margin_m) worst = { waypoint: k, launch: si, margin_m: round(margin, 1), distance_m: d.los.distance_m, blocker: d.los.blocked_by }; }
    }
  });
  const src = data.source ? data.source.name + ' (' + data.source.capture + ')' : 'Scottish LiDAR';
  if (raised) warnings.push({ level: 'info', code: 'obstacle_raise', message: raised + ' waypoint(s) lifted by up to ' + round(maxRaise, 1) + ' m to keep ' + clr + ' m over the highest tree or roof under them (' + src + ').' });
  if (losBlocked) {
    const b = worst.blocker;
    warnings.push({ level: 'warn', code: 'los_blocked', message: losBlocked + ' of ' + losChecked + ' waypoints are hidden from their launch point behind trees or buildings (worst: waypoint ' + (worst.waypoint + 1) + ', ' + Math.abs(worst.margin_m) + ' m too low' + (b ? ', behind a ' + b.height_m + ' m object at ' + b.lat.toFixed(5) + ', ' + b.lon.toFixed(5) : '') + '). Move the launch site, add an observer, or raise those legs.' });
  }
  return { available: true, checked: true, source: src, licence: 'Open Government Licence v3.0 (Scottish Government / Scottish Remote Sensing Portal)', clearance_m: clr, raised_waypoints: raised, max_raise_m: round(maxRaise, 1), max_obstacle_m: round(maxObstacle, 1),
    los: { checked: losChecked, blocked: losBlocked, worst }, tallest: (data.objects || []).slice(0, 5), caveat: data.caveat };
}

async function planMission(type, input, rawParams = {}, opts = {}) {
  if (!TYPES.includes(type)) throw Object.assign(new Error('Unknown mission type: ' + type), { status: 400 });
  const P = normaliseParams(rawParams);
  const warnings = [], blocks = [];
  const cam = P.camera;
  const fp = footprint(cam, P.altitude);
  const photoSpacing = fp.heightM * (1 - P.frontOverlap);
  const lineSpacing = fp.widthM * (1 - P.sideOverlap);

  const ring = input.polygon ? geo.outerRing(input.polygon) : null;
  const line = input.line ? geo.lineCoords(input.line) : null;
  if ((type === 'grid' || type === 'crosshatch') && !(ring && ring.length >= 4)) throw Object.assign(new Error('A polygon (zone or drawn area) is needed for ' + type), { status: 400 });
  if (type === 'corridor' && !(line && line.length >= 2)) throw Object.assign(new Error('A line with at least two points is needed for a corridor'), { status: 400 });
  if (type === 'orbit' && !input.center) throw Object.assign(new Error('A centre point is needed for an orbit'), { status: 400 });
  if (type === 'waypoint' && !(Array.isArray(input.points) && input.points.length >= 1)) throw Object.assign(new Error('At least one waypoint is needed'), { status: 400 });
  const ref = ring ? ring[0] : line ? line[0] : input.center || input.points[0];
  const proj = geo.makeProjection(ref[1], ref[0]);
  const photoMode = P.capture === 'photo';
  let poi = null;
  let sectors = []; // [{ pts:[{xy,legStart?,photo?,aglOverride?}], lines, rectXY? }]
  let rotAngle = 0;

  if (type === 'grid' || type === 'crosshatch') {
    const rxy = bufferRing(ring.map(proj.toXY), P.margin);
    rotAngle = P.angleDeg != null ? geo.rad(90 - P.angleDeg) : longestEdgeAngle(rxy);
    const rot = rxy.map((pt) => geo.rotate(pt, -rotAngle));
    const hSegs = scanSegments(rot, lineSpacing);
    const vSegs = type === 'crosshatch' ? scanSegments(rot.map(([x, y]) => [y, x]), lineSpacing) : [];
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const [x, y] of rot) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
    const W = maxX - minX, H = maxY - minY;
    // Does the whole area fit one launch inside VLOS? (half-diagonal from centre)
    const fitsOne = Math.hypot(W, H) / 2 <= P.vlosM * 0.9;
    const wantSplit = P.multiLaunch === true || P.drones > 1 || (P.multiLaunch === 'auto' && !fitsOne && !P.takeoff);
    let nx = 1, ny = 1;
    if (wantSplit) {
      const maxTile = (P.vlosM * 0.9 * 2) / Math.SQRT2; // a square tile whose half-diagonal is 90 % of VLOS
      nx = Math.max(1, Math.ceil(W / maxTile)); ny = Math.max(1, Math.ceil(H / maxTile));
      while (nx * ny < P.drones) { if (W / nx >= H / ny) nx++; else ny++; }
    }
    const tiles = tileSegments(hSegs, vSegs, W / nx, H / ny, minX, minY, nx, ny);
    for (const t of tiles) {
      const a = boustrophedon(t.h, 'h');
      const b = boustrophedon(t.v, 'v');
      let pts = a.pts;
      if (b.pts.length) {
        if (pts.length) {
          const last = pts[pts.length - 1].xy;
          const d0 = Math.hypot(b.pts[0].xy[0] - last[0], b.pts[0].xy[1] - last[1]);
          const d1 = Math.hypot(b.pts[b.pts.length - 1].xy[0] - last[0], b.pts[b.pts.length - 1].xy[1] - last[1]);
          let bp = b.pts;
          if (d1 < d0) { bp = b.pts.slice().reverse().map((p, i, arr) => ({ xy: p.xy, legStart: i % 2 === 0 })); }
          pts = pts.concat(bp);
        } else pts = b.pts;
      }
      pts = pts.map((p) => ({ ...p, xy: geo.rotate(p.xy, rotAngle) }));
      const [x0, y0, x1, y1] = t.rect;
      sectors.push({ pts, lines: a.lines + b.lines, rectXY: [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]].map((p) => geo.rotate(p, rotAngle)), tile: [t.tx, t.ty] });
    }
    if (type === 'crosshatch' && P.gimbalPitch === -90) warnings.push({ level: 'info', code: 'crosshatch_oblique', message: 'Crosshatch is normally flown with an oblique gimbal (-60° to -70°) for 3D models; nadir is set.' });
    if (!sectors.length) throw Object.assign(new Error('The area is too small for this line spacing'), { status: 400 });
  } else if (type === 'corridor') {
    const lxy = line.map(proj.toXY);
    const passes = P.corridorPasses || Math.max(1, Math.ceil(P.corridorWidth / Math.max(lineSpacing, 1)));
    const span = (passes - 1) * lineSpacing;
    const pts = [];
    for (let i = 0; i < passes; i++) {
      let pl = offsetPolyline(lxy, -span / 2 + i * lineSpacing);
      if (i % 2 === 1) pl = pl.reverse();
      pl.forEach((xy, k) => pts.push({ xy, legStart: k === 0 && i > 0 }));
    }
    sectors.push({ pts, lines: passes });
  } else if (type === 'orbit') {
    const c = proj.toXY(input.center);
    poi = input.center;
    const n = P.orbitPoints || clamp(Math.round((2 * Math.PI * P.orbitRadius) / 25), 8, 36);
    const pts = [];
    for (let i = 0; i <= n * P.orbitLoops; i++) {
      const t = (i / n) * 2 * Math.PI * (P.orbitClockwise ? -1 : 1);
      pts.push({ xy: [c[0] + P.orbitRadius * Math.cos(t), c[1] + P.orbitRadius * Math.sin(t)], legStart: true });
    }
    if (rawParams.gimbal_pitch == null) P.gimbalPitch = -Math.round(geo.deg(Math.atan2(P.altitude, P.orbitRadius)));
    sectors.push({ pts, lines: 0 });
  } else {
    sectors.push({ pts: input.points.map((p) => ({ xy: proj.toXY(p), legStart: true, aglOverride: Number.isFinite(Number(p[2])) ? Number(p[2]) : null })), lines: 0 });
  }

  // Densify (photos on survey legs, else terrain steps) and mark photos.
  for (const s of sectors) {
    if (photoMode && (type === 'grid' || type === 'crosshatch' || type === 'corridor')) { s.pts = densify(s.pts, Math.max(1, photoSpacing)); s.pts.forEach((p) => { p.photo = true; }); }
    else if (P.terrainFollow && (type === 'grid' || type === 'crosshatch' || type === 'corridor')) s.pts = densify(s.pts, P.terrainStepM);
    if (type === 'orbit' && photoMode) s.pts.forEach((p) => { p.photo = true; });
    s.wps = s.pts.map((p) => ({ lonlat: proj.toLonLat(p.xy), photo: !!p.photo, agl: p.aglOverride ?? P.altitude }));
    s.wps.forEach((w, i) => {
      if (poi) w.heading = geo.bearing(w.lonlat, poi);
      else if (i < s.wps.length - 1) w.heading = geo.bearing(w.lonlat, s.wps[i + 1].lonlat);
      else w.heading = s.wps[i - 1]?.heading ?? 0;
      w.gimbal = P.gimbalPitch;
    });
  }

  // ── launch sites ──
  let accessFailed = false;
  const launchSuggest = sectors.length > 1 || (!P.takeoff && (type === 'grid' || type === 'crosshatch' || type === 'corridor'));
  for (let si = 0; si < sectors.length; si++) {
    const s = sectors[si];
    const op = P.takeoffs[si] || P.takeoffs[String(si)];
    if (Array.isArray(op) && op.length >= 2) { s.takeoff = [Number(op[0]), Number(op[1])]; s.launchSource = 'operator'; continue; }
    if (sectors.length === 1 && P.takeoff) { s.takeoff = P.takeoff; s.launchSource = 'operator'; continue; }
    if (!launchSuggest) { s.takeoff = s.wps[0].lonlat; s.launchSource = 'first-waypoint'; continue; }
    // centre of the sector's waypoints, nudged onto accessible ground if we can
    const xy = s.wps.map((w) => proj.toXY(w.lonlat));
    const c = proj.toLonLat(geo.centroid(xy));
    s.takeoff = c; s.launchSource = 'centre';
    if (typeof opts.access === 'function') {
      try {
        const a = await opts.access(c, Math.min(400, P.vlosM * 0.5));
        if (a && Number.isFinite(a.lon) && Number.isFinite(a.lat)) {
          const range = Math.max(...s.wps.map((w) => geo.haversine([a.lon, a.lat], w.lonlat)));
          if (range <= P.vlosM) { s.takeoff = [a.lon, a.lat]; s.launchSource = 'osm-' + (a.kind || 'access'); s.launchLabel = a.name || null; }
        }
      } catch (e) {
        // Best-effort, but tell the operator the H is the bare sector centre.
        if (!accessFailed) { accessFailed = true; warnings.push({ level: 'info', code: 'launch_access_unavailable', message: 'Road / car park lookup (OpenStreetMap) unavailable (' + String(e.message).slice(0, 160) + '); launch sites are sector centres — drag the H markers onto accessible ground.' }); }
      }
    }
  }

  // ── wind ──
  let W = P.wind;
  if (!W && typeof opts.wind === 'function') {
    try { const c = sectors[0].takeoff; W = wind.normaliseWind(await opts.wind(c[0], c[1], P.altitude)); } catch (e) { warnings.push({ level: 'warn', code: 'wind_unavailable', message: 'Wind forecast unavailable (' + e.message + '); timings assume still air. Check the wind before flying.' }); }
  }
  if (!W) { W = { speed_ms: 0, gust_ms: 0, from_deg: 0, source: 'none (still air assumed)' }; if (!P.wind && typeof opts.wind !== 'function') warnings.push({ level: 'warn', code: 'wind_none', message: 'No wind data: timings assume still air.' }); }
  const af = P.airframe;
  if (W.gust_ms > af.maxWindMs) blocks.push({ code: 'gust_limit', message: 'Gusts ' + W.gust_ms.toFixed(1) + ' m/s (' + Math.round(W.gust_ms * 2.237) + ' mph) exceed the ' + af.label + ' wind resistance of ' + af.maxWindMs + ' m/s.' });
  if (W.gust_ms * 2.237 > 35) blocks.push({ code: 'gust_nogo', message: 'Gusts over 35 mph — search no-go threshold.' });
  if (W.speed_ms > af.maxWindMs * 0.75 && W.gust_ms <= af.maxWindMs) warnings.push({ level: 'warn', code: 'wind_high', message: 'Mean wind ' + W.speed_ms.toFixed(1) + ' m/s is over 75% of the airframe limit; expect short parts and slow legs home.' });

  // ── terrain (one batch for every waypoint and launch site) ──
  let terrain = { source: null, available: false };
  if (P.terrainFollow && typeof opts.elevation === 'function') {
    try {
      const all = [];
      for (const s of sectors) { all.push(s.takeoff); for (const w of s.wps) all.push(w.lonlat); }
      const elev = await opts.elevation(all);
      if (elev && elev.every((e) => Number.isFinite(e))) {
        let k = 0;
        for (const s of sectors) { s.takeoffGround = elev[k++]; for (const w of s.wps) w.ground = elev[k++]; }
        terrain = { source: opts.elevationSource || 'dem', available: true, minGroundM: round(Math.min(...elev), 1), maxGroundM: round(Math.max(...elev), 1), takeoffGroundM: round(sectors[0].takeoffGround, 1) };
      }
    } catch (e) { warnings.push({ level: 'warn', code: 'terrain_unavailable', message: 'Elevation lookup failed (' + e.message + '); heights assume flat ground.' }); }
  }
  if (!terrain.available && P.terrainFollow) warnings.push({ level: 'warn', code: 'terrain_flat', message: 'No terrain data: heights assume flat ground from take-off. Check the site for slopes before flying.' });

  // ── drones: balance sectors (longest first onto the least-loaded drone) ──
  for (const s of sectors) s.workS = s.wps.length * 2 + geo.polylineLength(s.wps.map((w) => w.lonlat)) / P.speed;
  const loads = Array.from({ length: P.drones }, () => 0);
  sectors.map((s, i) => i).sort((a, b) => sectors[b].workS - sectors[a].workS).forEach((i) => {
    let d = 0; for (let k = 1; k < loads.length; k++) if (loads[k] < loads[d]) d = k;
    sectors[i].drone = d; loads[d] += sectors[i].workS;
  });
  const stagger = P.stagger != null ? P.stagger : P.drones > 1 ? 10 : 0;

  // Heights per sector (relative to its own launch) + drone stagger.
  for (const s of sectors) {
    const off = s.drone * stagger;
    for (const w of s.wps) {
      w.height = terrain.available ? w.agl + (w.ground - s.takeoffGround) + off : w.agl + off;
      w.aglEff = w.agl + off;
      if (w.height < 5) { w.height = 5; if (!warnings.some((x) => x.code === 'low_waypoint')) warnings.push({ level: 'warn', code: 'low_waypoint', message: 'Ground falls steeply below a launch site; some waypoints raised to 5 m above take-off.' }); }
    }
  }

  // ── LiDAR obstacle heights + launch-point line of sight (drones-admin, Scottish LiDAR; optional) ──
  let obstacles = { available: false, checked: false };
  if (P.obstacleCheck && typeof opts.obstacles === 'function') {
    const wl = [];
    sectors.forEach((s, si) => s.wps.forEach((w) => wl.push({ w, si })));
    try {
      const r = await opts.obstacles({ launches: sectors.map((s) => ({ lat: s.takeoff[1], lon: s.takeoff[0] })), waypoints: wl.map(({ w, si }) => ({ lat: w.lonlat[1], lon: w.lonlat[0], launch: si })) });
      if (r && r.state === 'done' && r.data && Array.isArray(r.data.waypoints) && r.data.waypoints.length === wl.length) {
        obstacles = applyObstacles({ data: r.data, wl, sectors, terrain, P, warnings });
      } else if (r && r.state === 'uncovered') {
        obstacles = { available: false, checked: true, reason: 'outside Scottish LiDAR coverage' };
        warnings.push({ level: 'info', code: 'obstacles_uncovered', message: 'Obstacle heights and launch line of sight were not checked: this area is outside the Scottish LiDAR coverage. Check trees, masts and buildings on site.' });
      } else if (r && r.state === 'pending') {
        obstacles = { available: false, checked: false, pending: true, job: r.id };
        warnings.push({ level: 'info', code: 'obstacles_pending', message: 'LiDAR obstacle heights are still being computed for this route; plan again in a minute for the clearance and line-of-sight check. Heights shown ignore trees and buildings until then.' });
      } else if (r && r.state === 'failed') {
        warnings.push({ level: 'warn', code: 'obstacles_unavailable', message: 'LiDAR obstacle check failed (' + String(r.note || 'job failed').slice(0, 120) + '); heights ignore trees and buildings.' });
      }
    } catch (e) { warnings.push({ level: 'warn', code: 'obstacles_unavailable', message: 'LiDAR obstacle check unavailable (' + String(e.message).slice(0, 120) + '); heights ignore trees and buildings.' }); }
  }

  // ── timing, battery and parts (per sector, wind-aware) ──
  const waypoints = [], parts = [];
  let totalDist = 0, worstReserve = 100;
  for (let si = 0; si < sectors.length; si++) {
    const s = sectors[si];
    const sp = splitSector(s, P, W, af);
    for (const p of sp) {
      const from = waypoints.length;
      s.wps.slice(p.from, p.to + 1).forEach((w, k) => {
        const tl = p.timeline[k];
        waypoints.push({ i: waypoints.length, lon: round(w.lonlat[0], 7), lat: round(w.lonlat[1], 7), height: round(w.height, 1), agl: round(w.aglEff, 1), ground: w.ground != null ? round(w.ground, 1) : null, obstacle_m: w.obstacleM != null ? round(w.obstacleM, 1) : null, los_ok: w.losOk != null ? w.losOk : null, heading: round(w.heading, 1), gimbal: w.gimbal, photo: w.photo, part: parts.length, t: Math.round(tl.t), batt: round(tl.batt, 1), rth_reserve: round(tl.reserve, 1) });
      });
      worstReserve = Math.min(worstReserve, p.minReserve);
      totalDist += p.distance;
      parts.push({ index: parts.length, sector: si, drone: s.drone, launch: si, takeoff: [round(s.takeoff[0], 7), round(s.takeoff[1], 7)], takeoff_ground: s.takeoffGround != null ? round(s.takeoffGround, 1) : null, from, to: waypoints.length - 1, waypoints: p.to - p.from + 1, est_time_s: Math.round(p.timeS), distance_m: Math.round(p.distance), battery_used_pct: round(p.usedPct, 1), landing_pct: round(100 - p.usedPct, 1), min_reserve_after_rth_pct: round(p.minReserve, 1), altitude_offset_m: s.drone * stagger, blocked: p.minReserve < HARD_RESERVE_PCT });
    }
  }
  const blockedParts = parts.filter((p) => p.blocked);
  if (blockedParts.length) blocks.push({ code: 'rth_reserve', message: blockedParts.length + ' part(s) have a point where flying home into the ' + W.speed_ms.toFixed(1) + ' m/s wind would leave under ' + HARD_RESERVE_PCT + '% battery (worst ' + Math.max(0, worstReserve).toFixed(0) + '%). Move the launch site closer, lower the speed or wait for less wind.' });

  // ── launches, drones, totals ──
  const launches = sectors.map((s, si) => ({ index: si, lon: round(s.takeoff[0], 7), lat: round(s.takeoff[1], 7), source: s.launchSource, label: s.launchLabel || null, ground: s.takeoffGround != null ? round(s.takeoffGround, 1) : null, drone: s.drone, parts: parts.filter((p) => p.sector === si).map((p) => p.index), rect: s.rectXY ? s.rectXY.map((p) => proj.toLonLat(p).map((v) => round(v, 7))) : null, max_range_m: Math.round(Math.max(...s.wps.map((w) => geo.haversine(s.takeoff, w.lonlat)))) }));
  const droneList = Array.from({ length: P.drones }, (_, d) => {
    const ps = parts.filter((p) => p.drone === d);
    const sites = new Set(ps.map((p) => p.launch)).size;
    const time = ps.reduce((a, p) => a + p.est_time_s, 0) + Math.max(0, ps.length - 1) * P.swapS + Math.max(0, sites - 1) * P.relocateS;
    return { index: d, name: P.droneNames?.[d] || 'Drone ' + (d + 1), parts: ps.map((p) => p.index), launches: [...new Set(ps.map((p) => p.launch))], batteries: ps.length, est_total_s: Math.round(time), altitude_offset_m: d * stagger };
  });
  const singleDroneS = parts.reduce((a, p) => a + p.est_time_s, 0) + Math.max(0, parts.length - 1) * P.swapS + Math.max(0, sectors.length - 1) * P.relocateS;
  const multiS = Math.max(...droneList.map((d) => d.est_total_s));

  // separation between drones in neighbouring sectors
  if (P.drones > 1) {
    const adj = [];
    for (let a = 0; a < sectors.length; a++) for (let b = a + 1; b < sectors.length; b++) {
      if (sectors[a].drone === sectors[b].drone || !sectors[a].tile || !sectors[b].tile) continue;
      if (Math.abs(sectors[a].tile[0] - sectors[b].tile[0]) <= 1 && Math.abs(sectors[a].tile[1] - sectors[b].tile[1]) <= 1) adj.push([a, b]);
    }
    if (adj.length && stagger < 10) warnings.push({ level: 'warn', code: 'separation', message: adj.length + ' neighbouring sector pair(s) are flown by different drones at the same height. Set a height stagger (≥10 m) or don\'t fly neighbours at the same time.' });
    else if (adj.length) warnings.push({ level: 'info', code: 'separation', message: 'Neighbouring sectors flown by different drones are separated by a ' + stagger + ' m height stagger per drone. Pilots keep visual contact at the shared edges.' });
    warnings.push({ level: 'info', code: 'multi_drone', message: P.drones + ' drones: about ' + Math.round(multiS / 60) + ' min total vs ' + Math.round(singleDroneS / 60) + ' min with one drone.' });
  }
  if (sectors.length > 1) warnings.push({ level: 'info', code: 'launches', message: sectors.length + ' launch sites suggested so every part stays within ' + P.vlosM + ' m of its pilot. Drag an H marker to move one.' });

  // ── UK CAA sense ──
  const maxAgl = Math.max(...waypoints.map((w) => w.agl));
  const maxRel = Math.max(...waypoints.map((w) => w.height));
  if (maxAgl > UK_MAX_AGL_M) warnings.push({ level: 'danger', code: 'over_120m_agl', message: 'Planned height reaches ' + Math.round(maxAgl) + ' m above ground: over the UK 120 m (400 ft) open-category limit. Needs specific-category authorisation (or an exemption for emergency services).' });
  if (maxRel > UK_MAX_AGL_M && maxAgl <= UK_MAX_AGL_M) warnings.push({ level: 'warn', code: 'over_120m_rel', message: 'Some waypoints are ' + Math.round(maxRel) + ' m above take-off (falling ground). DJI Fly\'s max altitude must be raised to fly them; heights stay ≤120 m above the ground below.' });
  const maxRange = Math.max(...launches.map((l) => l.max_range_m));
  if (maxRange > P.vlosM) warnings.push({ level: 'warn', code: 'vlos', message: 'Mission reaches ' + maxRange + ' m from a launch site. Keep visual line of sight (use more launch sites, observers or BVLOS authorisation).' });
  if (photoMode && (type === 'grid' || type === 'crosshatch' || type === 'corridor')) {
    const interval = photoSpacing / P.speed;
    if (interval < cam.minPhotoIntervalS) warnings.push({ level: 'warn', code: 'photo_interval', message: 'Photos would be ' + interval.toFixed(1) + ' s apart; the camera needs ~' + cam.minPhotoIntervalS + ' s. Slow to ' + Math.floor((photoSpacing / cam.minPhotoIntervalS) * 10) / 10 + ' m/s or reduce front overlap.' });
  }
  if (parts.length > sectors.length) warnings.push({ level: 'info', code: 'split', message: 'Mission split into ' + parts.length + ' DJI Fly missions (≤' + af.maxWaypoints + ' waypoints, landing with ≥' + PLAN_RESERVE_PCT + '% battery). Fly them in order, swapping batteries between.' });

  const areaM2 = ring ? polygonArea(ring.map(proj.toXY)) : null;
  const totalPhotos = waypoints.filter((w) => w.photo).length;
  return {
    type, name: P.name,
    params: {
      airframe: af.id, camera: cam.id, altitude_agl_m: round(P.altitude, 1), gsd_cm: round(gsdCm(cam, P.altitude), 2),
      front_overlap: Math.round(P.frontOverlap * 100), side_overlap: Math.round(P.sideOverlap * 100), speed_ms: P.speed,
      gimbal_pitch: P.gimbalPitch, capture: P.capture, terrain_follow: P.terrainFollow, finish_action: P.finishAction,
      rc_lost: P.rcLost, takeoff_security_height_m: P.takeoffSecurityHeight, drones: P.drones, altitude_stagger_m: stagger,
      vlos_m: P.vlosM, rth_speed_ms: P.rthSpeed,
    },
    camera: { label: cam.label, footprint_w_m: round(fp.widthM, 1), footprint_h_m: round(fp.heightM, 1), photo_spacing_m: round(photoSpacing, 1), line_spacing_m: round(lineSpacing, 1) },
    takeoff: launches[0] ? [launches[0].lon, launches[0].lat] : null,
    terrain,
    obstacles,
    wind: { speed_ms: round(W.speed_ms, 1), gust_ms: round(W.gust_ms, 1), from_deg: Math.round(W.from_deg), height_m: W.height_m ?? null, source: W.source || null, at: W.at || null, ...Object.fromEntries(['provider', 'station', 'distance_km', 'age_s', 'surface_ms', 'note', 'fallback_reason'].filter((k) => W[k] != null).map((k) => [k, W[k]])) },
    stats: {
      waypoints: waypoints.length, photos: totalPhotos, lines: sectors.reduce((a, s) => a + s.lines, 0), distance_m: Math.round(totalDist),
      est_time_s: Math.round(parts.reduce((a, p) => a + p.est_time_s, 0)), battery_pct: Math.round(parts.reduce((a, p) => a + p.battery_used_pct, 0)),
      batteries: parts.length, area_m2: areaM2 != null ? Math.round(areaM2) : null, max_agl_m: round(maxAgl, 1), max_height_rel_takeoff_m: round(maxRel, 1), max_range_m: maxRange,
      launches: launches.length, drones: P.drones, single_drone_total_s: Math.round(singleDroneS), multi_drone_total_s: Math.round(multiS), min_rth_reserve_pct: round(worstReserve, 1),
    },
    waypoints, parts, launches, drones: droneList,
    poi: poi ? { lon: poi[0], lat: poi[1] } : null,
    blocks, blocked: blocks.length > 0,
    warnings,
  };
}

// Walk a sector's waypoints, cutting parts so each lands with ≥ PLAN_RESERVE_PCT
// and ≤ max waypoints. Every point also gets the battery left if the drone had
// to fly home from there against the wind (reserve). A single point that can't
// be reached and returned from with ≥ HARD_RESERVE_PCT marks the part blocked.
function splitSector(s, P, W, af) {
  const parts = [];
  const home = s.takeoff;
  const climbS = (h) => (P.takeoffSecurityHeight + h) / af.climbMs;
  const rthPct = (lonlat, h) => {
    const d = geo.haversine(lonlat, home);
    const leg = d < 1 ? { gs: P.rthSpeed, va: 0 } : wind.legGroundSpeed(geo.bearing(lonlat, home), P.rthSpeed, W, af.maxSpeedMs);
    if (leg.gs <= 0.3) return Infinity;
    const t = d / leg.gs + h / af.descendMs + 20;
    return t * wind.drainPctPerS(leg.va, af, W);
  };
  let start = 0;
  const n = s.wps.length;
  while (start < n) {
    let used = 0, t = 0, dist = 0, prev = home, prevH = 0, k = start, minReserve = 100;
    const timeline = [];
    // climb out
    const first = s.wps[start];
    used += climbS(first.height) * wind.drainPctPerS(0, af, W); t += climbS(first.height);
    while (k < n && k - start < af.maxWaypoints) {
      const w = s.wps[k];
      const d = geo.haversine(prev, w.lonlat);
      const leg = d < 0.5 ? { gs: P.speed, va: 0 } : wind.legGroundSpeed(geo.bearing(prev, w.lonlat), prev === home ? P.rthSpeed : P.speed, W, af.maxSpeedMs);
      const legS = (leg.gs > 0.3 ? d / leg.gs : Infinity) + Math.abs(w.height - prevH) / af.climbMs + (w.photo ? 1 : 0) + (w.legStartTurn ? 3 : 0);
      const legPct = legS * wind.drainPctPerS(leg.va, af, W);
      const reserveHere = 100 - (used + legPct) - rthPct(w.lonlat, w.height);
      if (k > start && (reserveHere < PLAN_RESERVE_PCT)) break; // land and swap before this point
      used += legPct; t += legS; dist += d;
      timeline.push({ t, batt: 100 - used, reserve: reserveHere });
      minReserve = Math.min(minReserve, reserveHere);
      prev = w.lonlat; prevH = w.height; k++;
      if (!Number.isFinite(legS)) break;
    }
    const last = s.wps[k - 1];
    const backPct = rthPct(last.lonlat, last.height);
    const dHome = geo.haversine(last.lonlat, home);
    const backLeg = dHome < 1 ? { gs: P.rthSpeed } : wind.legGroundSpeed(geo.bearing(last.lonlat, home), P.rthSpeed, W, af.maxSpeedMs);
    const backS = backLeg.gs > 0.3 ? dHome / backLeg.gs + last.height / af.descendMs + 20 : Infinity;
    parts.push({ from: start, to: k - 1, timeS: t + backS, usedPct: used + backPct, distance: dist + dHome, minReserve, timeline });
    start = k;
  }
  return parts;
}

module.exports = { planMission, normaliseParams, TYPES, UK_MAX_AGL_M, VLOS_M, HARD_RESERVE_PCT, PLAN_RESERVE_PCT, _internal: { scanSegments, boustrophedon, densify, polygonArea, splitSector, tileSegments } };
