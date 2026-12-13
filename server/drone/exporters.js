// Litchi CSV, Google Earth KML and GPX exports of a planned mission.
const esc = (s) => String(s).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));

function partWaypoints(plan, partIndex) {
  if (partIndex == null) return plan.waypoints;
  const p = plan.parts?.[partIndex];
  return p ? plan.waypoints.slice(p.from, p.to + 1) : plan.waypoints;
}

// Litchi Mission Hub CSV. altitudemode 0 = above take-off (matches our heights).
// Actions: 1 = take photo, -1 = none. gimbalmode 2 = interpolate.
function toLitchiCsv(plan, partIndex) {
  const head = ['latitude', 'longitude', 'altitude(m)', 'heading(deg)', 'curvesize(m)', 'rotationdir', 'gimbalmode', 'gimbalpitchangle'];
  for (let i = 1; i <= 15; i++) head.push('actiontype' + i, 'actionparam' + i);
  head.push('altitudemode', 'speed(m/s)', 'poi_latitude', 'poi_longitude', 'poi_altitude(m)', 'poi_altitudemode', 'photo_timeinterval', 'photo_distinterval');
  const rows = [head.join(',')];
  for (const w of partWaypoints(plan, partIndex)) {
    const r = [w.lat.toFixed(7), w.lon.toFixed(7), w.height.toFixed(1), ((w.heading % 360) + 360) % 360 | 0, 0, 0, 2, Math.round(w.gimbal)];
    const acts = w.photo && plan.params.capture === 'photo' ? [[1, 0]] : [];
    for (let i = 0; i < 15; i++) r.push(...(acts[i] || [-1, 0]));
    r.push(0, plan.params.speed_ms, 0, 0, 0, 0, -1, -1);
    rows.push(r.join(','));
  }
  return rows.join('\n') + '\n';
}

// KML with absolute altitudes when terrain is known (take-off ground + height),
// otherwise relativeToGround using the AGL target.
function toKml(plan, partIndex) {
  const wps = partWaypoints(plan, partIndex);
  const t0 = plan.terrain?.available ? plan.terrain.takeoffGroundM : null;
  const mode = t0 != null ? 'absolute' : 'relativeToGround';
  const alt = (w) => (t0 != null ? t0 + w.height : w.agl);
  const coords = wps.map((w) => w.lon + ',' + w.lat + ',' + alt(w).toFixed(1)).join(' ');
  return '<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document>' +
    '<name>' + esc(plan.name) + '</name>' +
    '<Style id="path"><LineStyle><color>ff00d4ff</color><width>3</width></LineStyle></Style>' +
    '<Placemark><name>Take-off</name><Point><coordinates>' + plan.takeoff[0] + ',' + plan.takeoff[1] + ',0</coordinates></Point></Placemark>' +
    '<Placemark><name>' + esc(plan.name) + ' path</name><styleUrl>#path</styleUrl><LineString><extrude>1</extrude><altitudeMode>' + mode + '</altitudeMode><coordinates>' + coords + '</coordinates></LineString></Placemark>' +
    '<Folder><name>Waypoints</name>' + wps.map((w) => '<Placemark><name>' + (w.i + 1) + '</name><description>' + w.height + ' m above take-off, ' + w.agl + ' m AGL' + (w.photo ? ', photo' : '') + '</description><Point><altitudeMode>' + mode + '</altitudeMode><coordinates>' + w.lon + ',' + w.lat + ',' + alt(w).toFixed(1) + '</coordinates></Point></Placemark>').join('') + '</Folder>' +
    '</Document></kml>\n';
}

function toGpx(plan, partIndex) {
  const wps = partWaypoints(plan, partIndex);
  const t0 = plan.terrain?.available ? plan.terrain.takeoffGroundM : 0;
  return '<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="search.wispayr.online" xmlns="http://www.topografix.com/GPX/1/1">' +
    '<metadata><name>' + esc(plan.name) + '</name></metadata><rte><name>' + esc(plan.name) + '</name>' +
    wps.map((w) => '<rtept lat="' + w.lat + '" lon="' + w.lon + '"><ele>' + (t0 + w.height).toFixed(1) + '</ele><name>WP' + (w.i + 1) + '</name></rtept>').join('') +
    '</rte></gpx>\n';
}

module.exports = { toLitchiCsv, toKml, toGpx };
