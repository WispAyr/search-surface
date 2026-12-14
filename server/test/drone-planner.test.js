const test = require('node:test');
const assert = require('node:assert');
const zlib = require('zlib');
const { planMission } = require('../drone/planner');
const { buildKmz, buildWpml, validateKmz } = require('../drone/wpml');
const { createZip, readZip, crc32 } = require('../drone/zip');
const { toLitchiCsv, toKml, toGpx } = require('../drone/exporters');
const { checkAirspace } = require('../drone/airspace');
const { decodePng, elevations } = require('../drone/elevation');
const { CAMERAS, gsdCm, heightForGsd, footprint } = require('../drone/camera');

// ~300 x 200 m field near Ayr.
const FIELD = { type: 'Polygon', coordinates: [[[-4.6300, 55.4600], [-4.6253, 55.4600], [-4.6253, 55.4618], [-4.6300, 55.4618], [-4.6300, 55.4600]]] };
const flat = { terrain_follow: false };

test('Air 3S GSD maths matches published figures', () => {
  const cam = CAMERAS['air3s-wide'];
  assert.ok(Math.abs(gsdCm(cam, 60) - 2.14) < 0.05);
  assert.ok(Math.abs(heightForGsd(cam, 2) - 56) < 1.5);
  const fp = footprint(cam, 80);
  assert.ok(Math.abs(fp.widthM - 115) < 1.5 && Math.abs(fp.heightM - 86) < 1.5);
});

test('grid plan covers the field with lawnmower lines and photos', async () => {
  const plan = await planMission('grid', { polygon: FIELD }, { altitude_agl_m: 60, front_overlap: 75, side_overlap: 65, speed_ms: 6, ...flat });
  assert.ok(plan.stats.lines >= 3, 'lines ' + plan.stats.lines);
  assert.ok(plan.stats.photos > 10);
  assert.ok(plan.waypoints.every((w) => w.lon > -4.632 && w.lon < -4.623 && w.lat > 55.459 && w.lat < 55.463));
  assert.ok(plan.waypoints.every((w) => w.height === 60));
  assert.ok(plan.stats.est_time_s > 0 && plan.stats.battery_pct > 0);
  assert.ok(!plan.warnings.some((w) => w.code === 'over_120m_agl'));
});

test('GSD input drives altitude', async () => {
  const plan = await planMission('grid', { polygon: FIELD }, { gsd_cm: 2, ...flat });
  assert.ok(Math.abs(plan.params.altitude_agl_m - 56) < 1.5);
});

test('over 120 m AGL is flagged', async () => {
  const plan = await planMission('grid', { polygon: FIELD }, { altitude_agl_m: 150, ...flat });
  assert.ok(plan.warnings.some((w) => w.code === 'over_120m_agl' && w.level === 'danger'));
});

test('crosshatch has more lines than a grid', async () => {
  const g = await planMission('grid', { polygon: FIELD }, { altitude_agl_m: 60, capture: 'video', ...flat });
  const c = await planMission('crosshatch', { polygon: FIELD }, { altitude_agl_m: 60, capture: 'video', ...flat });
  assert.ok(c.stats.lines > g.stats.lines);
});

test('corridor builds multiple passes along a line', async () => {
  const line = { type: 'LineString', coordinates: [[-4.63, 55.46], [-4.62, 55.462], [-4.61, 55.461]] };
  const plan = await planMission('corridor', { line }, { altitude_agl_m: 50, corridor_width_m: 100, capture: 'video', ...flat });
  assert.ok(plan.stats.lines >= 2);
  assert.ok(plan.waypoints.length >= 6);
});

test('orbit faces the centre with auto gimbal', async () => {
  const plan = await planMission('orbit', { center: [-4.63, 55.46] }, { altitude_agl_m: 40, orbit_radius_m: 40, orbit_points: 12, ...flat });
  assert.equal(plan.waypoints.length, 13);
  assert.equal(plan.params.gimbal_pitch, -45);
  assert.ok(plan.poi);
});

test('waypoint mission keeps per-point AGL', async () => {
  const plan = await planMission('waypoint', { points: [[-4.63, 55.46, 30], [-4.629, 55.461, 45]] }, flat);
  assert.deepEqual(plan.waypoints.map((w) => w.height), [30, 45]);
});

test('large missions split into ≤200 waypoint parts, each a valid KMZ', async () => {
  const big = { type: 'Polygon', coordinates: [[[-4.66, 55.45], [-4.60, 55.45], [-4.60, 55.47], [-4.66, 55.47], [-4.66, 55.45]]] };
  const plan = await planMission('grid', { polygon: big }, { altitude_agl_m: 60, ...flat });
  assert.ok(plan.parts.length > 1);
  for (const p of plan.parts) assert.ok(p.waypoints <= 200);
  assert.equal(plan.parts.reduce((s, p) => s + p.waypoints, 0), plan.waypoints.length);
  for (let i = 0; i < plan.parts.length; i++) { const v = validateKmz(buildKmz(plan, i)); assert.ok(v.ok, JSON.stringify(v.errors)); }
});

test('terrain is baked into heights relative to take-off', async () => {
  const elev = async (pts) => pts.map(([lon]) => 10 + (lon + 4.63) * 111320 * Math.cos(55.46 * Math.PI / 180) / 10);
  const plan = await planMission('grid', { polygon: FIELD }, { altitude_agl_m: 60, takeoff: [-4.63, 55.46], capture: 'video' }, { elevation: elev, elevationSource: 'fake' });
  assert.ok(plan.terrain.available);
  const east = plan.waypoints.reduce((a, b) => (b.lon > a.lon ? b : a));
  assert.ok(east.height > 80, 'eastern waypoint should climb with ground: ' + east.height);
  assert.ok(plan.stats.max_agl_m <= 60.5);
});

test('KMZ is a valid WPML package', async () => {
  const plan = await planMission('grid', { polygon: FIELD }, { altitude_agl_m: 60, ...flat });
  const buf = buildKmz(plan, 0);
  const v = validateKmz(buf);
  assert.ok(v.ok, JSON.stringify(v.errors));
  assert.deepEqual(readZip(buf).map((e) => e.name).sort(), ['wpmz/template.kml', 'wpmz/waylines.wpml']);
  const { template, waylines } = buildWpml(plan, 0);
  assert.match(template, /<wpml:templateType>waypoint<\/wpml:templateType>/);
  assert.match(template, /<wpml:heightMode>relativeToStartPoint<\/wpml:heightMode>/);
  assert.match(waylines, /<wpml:executeHeightMode>relativeToStartPoint<\/wpml:executeHeightMode>/);
  assert.match(waylines, /takePhoto/);
  assert.match(waylines, /<wpml:droneEnumValue>\d+<\/wpml:droneEnumValue>/);
});

test('validator catches broken packages', () => {
  assert.equal(validateKmz(Buffer.from('nope')).ok, false);
  const v = validateKmz(createZip([{ name: 'wpmz/template.kml', data: '<?xml version="1.0"?><kml><Document></Document></kml>' }]));
  assert.equal(v.ok, false);
  assert.ok(v.errors.some((e) => /missing wpmz\/waylines.wpml/.test(e)));
});

test('zip round trip and crc', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  const out = readZip(createZip([{ name: 'a.txt', data: 'hello' }, { name: 'b/c.txt', data: Buffer.alloc(1000, 7) }]));
  assert.equal(out[0].data.toString(), 'hello');
  assert.equal(out[1].data.length, 1000);
});

test('Litchi CSV, KML and GPX exports', async () => {
  const plan = await planMission('grid', { polygon: FIELD }, { altitude_agl_m: 60, ...flat });
  const csv = toLitchiCsv(plan).trim().split('\n');
  assert.equal(csv[0].split(',').length, 46);
  assert.equal(csv.length, plan.waypoints.length + 1);
  assert.ok(csv.slice(1).every((r) => r.split(',').length === 46));
  assert.match(toKml(plan), /<LineString>/);
  assert.match(toGpx(plan), /<rtept lat=/);
});

test('airspace check flags waypoints inside a zone', async () => {
  const plan = await planMission('grid', { polygon: FIELD }, { altitude_agl_m: 60, ...flat });
  const fc = { features: [{ properties: { name: 'Test ATZ', type: 'ATZ' }, geometry: { type: 'Polygon', coordinates: [[[-4.7, 55.4], [-4.5, 55.4], [-4.5, 55.5], [-4.7, 55.5], [-4.7, 55.4]]] } }] };
  const r = checkAirspace(plan, fc);
  assert.equal(r.airspace.length, 1);
  assert.equal(r.blocks[0].code, 'airspace'); // ATZ = part of an FRZ -> blocks export
  assert.equal(checkAirspace(plan, { features: [] }).airspace.length, 0);
});

function terrariumPng(w, h, metres) {
  const v = metres + 32768, px = [Math.floor(v / 256), Math.floor(v % 256), Math.round((v % 1) * 256)];
  const stride = w * 3 + 1, raw = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    if (y % 2) { raw[y * stride] = 2; continue; } // Up filter, zero deltas = copy row above
    raw[y * stride] = 1; // Sub filter: first pixel holds value, rest zero deltas
    if (y === 0) { raw[1] = px[0]; raw[2] = px[1]; raw[3] = px[2]; }
    else { raw[y * stride] = 2; }
  }
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(Buffer.concat([Buffer.from(t), d]))); return Buffer.concat([l, Buffer.from(t), d, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

test('PNG decoder reads Terrarium elevation through Sub/Up filters', async () => {
  const png = terrariumPng(8, 8, 123.5);
  const img = decodePng(png);
  assert.equal(img.width, 8);
  const at = (x, y) => { const i = (y * 8 + x) * 3; return img.data[i] * 256 + img.data[i + 1] + img.data[i + 2] / 256 - 32768; };
  assert.ok(Math.abs(at(5, 5) - 123.5) < 0.01);
  const e = await elevations([[-4.63, 55.46]], { fetcher: async () => png, zoom: 5 });
  assert.ok(Math.abs(e[0] - 123.5) < 0.01);
});
