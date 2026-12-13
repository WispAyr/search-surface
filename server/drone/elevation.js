// Ground elevation from public Terrarium DEM tiles (AWS Open Data, Mapzen
// "elevation-tiles-prod"), the same source the 3D map already uses for terrain.
// Tiles are decoded server-side (pure PNG decoder, no deps) and cached.
// Override with ELEVATION_TILE_URL (must serve Terrarium-encoded PNGs).
const https = require('https');
const http = require('http');
const zlib = require('zlib');

const TILE_URL = process.env.ELEVATION_TILE_URL || 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const ZOOM = Number(process.env.ELEVATION_ZOOM || 13); // ~13 m/px at 55°N
const cache = new Map();
const SOURCE = 'Terrarium DEM (AWS Open Data) z' + ZOOM;

function fetchBuf(url) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.get(url, { timeout: 10000 }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('tile HTTP ' + res.statusCode)); }
      const chunks = []; res.on('data', (c) => chunks.push(c)); res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('timeout', () => req.destroy(new Error('tile timeout')));
    req.on('error', reject);
  });
}

// Decode an 8-bit RGB/RGBA non-interlaced PNG to { width, height, channels, data }.
function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let p = 8, width, height, depth, ctype, interlace; const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), type = buf.toString('ascii', p + 4, p + 8), d = buf.slice(p + 8, p + 8 + len);
    if (type === 'IHDR') { width = d.readUInt32BE(0); height = d.readUInt32BE(4); depth = d[8]; ctype = d[9]; interlace = d[12]; }
    else if (type === 'IDAT') idat.push(d);
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  if (depth !== 8 || interlace || ![2, 6].includes(ctype)) throw new Error('unsupported PNG format');
  const ch = ctype === 6 ? 4 : 3, stride = width * ch;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const out = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)], src = y * (stride + 1) + 1, dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? out[dst + x - ch] : 0, b = y ? out[dst - stride + x] : 0, c = x >= ch && y ? out[dst - stride + x - ch] : 0;
      let v = raw[src + x];
      if (ft === 1) v += a; else if (ft === 2) v += b; else if (ft === 3) v += (a + b) >> 1;
      else if (ft === 4) { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      out[dst + x] = v & 0xff;
    }
  }
  return { width, height, channels: ch, data: out };
}

function tileFor(lon, lat, z) {
  const n = 2 ** z, x = ((lon + 180) / 360) * n;
  const r = (lat * Math.PI) / 180, y = ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n;
  return { tx: Math.floor(x), ty: Math.floor(y), fx: x - Math.floor(x), fy: y - Math.floor(y) };
}

async function getTile(z, x, y, fetcher = fetchBuf) {
  const key = z + '/' + x + '/' + y;
  if (!cache.has(key)) {
    const pr = fetcher(TILE_URL.replace('{z}', z).replace('{x}', x).replace('{y}', y)).then(decodePng);
    cache.set(key, pr);
    pr.catch(() => cache.delete(key));
    if (cache.size > 400) cache.delete(cache.keys().next().value);
  }
  return cache.get(key);
}

const terrarium = (d, i) => d[i] * 256 + d[i + 1] + d[i + 2] / 256 - 32768;

// lonlats: [[lon,lat],...] → metres AMSL (approx, EGM96-ish), bilinear.
async function elevations(lonlats, opts = {}) {
  const z = opts.zoom || ZOOM;
  return Promise.all(lonlats.map(async ([lon, lat]) => {
    const { tx, ty, fx, fy } = tileFor(lon, lat, z);
    const t = await getTile(z, tx, ty, opts.fetcher);
    const px = fx * (t.width - 1), py = fy * (t.height - 1);
    const x0 = Math.floor(px), y0 = Math.floor(py), x1 = Math.min(x0 + 1, t.width - 1), y1 = Math.min(y0 + 1, t.height - 1);
    const at = (x, y) => terrarium(t.data, (y * t.width + x) * t.channels);
    const ax = px - x0, ay = py - y0;
    return (at(x0, y0) * (1 - ax) + at(x1, y0) * ax) * (1 - ay) + (at(x0, y1) * (1 - ax) + at(x1, y1) * ax) * ay;
  }));
}

module.exports = { elevations, decodePng, tileFor, SOURCE, _cache: cache };
