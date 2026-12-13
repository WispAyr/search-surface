// Small local-plane geometry helpers (equirectangular about a reference point).
// Good to well under 1 m over a few km, which is all a single mission covers.
const R = 6371008.8;
const rad = (d) => (d * Math.PI) / 180;
const deg = (r) => (r * 180) / Math.PI;

function makeProjection(lat0, lon0) {
  const k = Math.cos(rad(lat0));
  return {
    toXY: ([lon, lat]) => [rad(lon - lon0) * R * k, rad(lat - lat0) * R],
    toLonLat: ([x, y]) => [lon0 + deg(x / (R * k)), lat0 + deg(y / R)],
  };
}
function haversine([lon1, lat1], [lon2, lat2]) {
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lon2 - lon1) / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}
function bearing([lon1, lat1], [lon2, lat2]) {
  const y = Math.sin(rad(lon2 - lon1)) * Math.cos(rad(lat2));
  const x = Math.cos(rad(lat1)) * Math.sin(rad(lat2)) - Math.sin(rad(lat1)) * Math.cos(rad(lat2)) * Math.cos(rad(lon2 - lon1));
  return (deg(Math.atan2(y, x)) + 360) % 360;
}
function rotate([x, y], a) {
  const c = Math.cos(a), s = Math.sin(a);
  return [x * c - y * s, x * s + y * c];
}
function centroid(ring) {
  let sx = 0, sy = 0; const n = ring.length;
  for (const [x, y] of ring) { sx += x; sy += y; }
  return [sx / n, sy / n];
}
function pointInRing([x, y], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function pointInGeometry(pt, g) {
  if (!g) return false;
  if (g.type === 'Polygon') return pointInRing(pt, g.coordinates[0]) && !g.coordinates.slice(1).some((h) => pointInRing(pt, h));
  if (g.type === 'MultiPolygon') return g.coordinates.some((p) => pointInGeometry(pt, { type: 'Polygon', coordinates: p }));
  return false;
}
function polylineLength(pts) {
  let d = 0; for (let i = 1; i < pts.length; i++) d += haversine(pts[i - 1], pts[i]); return d;
}
// Accept a Feature, Polygon, MultiPolygon (first polygon) or bare ring.
function outerRing(input) {
  const g = input?.geometry || input;
  if (Array.isArray(g)) return g;
  if (g?.type === 'Polygon') return g.coordinates[0];
  if (g?.type === 'MultiPolygon') return g.coordinates[0]?.[0];
  return null;
}
function lineCoords(input) {
  const g = input?.geometry || input;
  if (Array.isArray(g)) return g;
  if (g?.type === 'LineString') return g.coordinates;
  if (g?.type === 'MultiLineString') return g.coordinates[0];
  return null;
}
module.exports = { R, rad, deg, makeProjection, haversine, bearing, rotate, centroid, pointInRing, pointInGeometry, polylineLength, outerRing, lineCoords };
