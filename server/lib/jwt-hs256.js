// Minimal HS256 JWT sign/verify (node:crypto only). Used by account linking and the
// talkgroup embed token. Never logs a token or a secret.
'use strict';
const crypto = require('crypto');

const b64u = (buf) => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const fromB64u = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

function sign(payload, secret) {
  if (!secret || String(secret).length < 32) throw new Error('signing secret missing or shorter than 32 characters');
  const head = b64u(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64u(JSON.stringify(payload));
  const mac = b64u(crypto.createHmac('sha256', secret).update(head + '.' + body).digest());
  return head + '.' + body + '.' + mac;
}

/** Returns the payload, or throws Error(reason). Checks alg, signature, exp/nbf (with skew), and optional iss/aud. */
function verify(token, secret, { aud = null, iss = null, skewS = 30, now = Date.now() } = {}) {
  if (!secret || String(secret).length < 32) throw new Error('verification secret missing');
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('malformed token');
  let head, payload;
  try { head = JSON.parse(fromB64u(parts[0]).toString('utf8')); payload = JSON.parse(fromB64u(parts[1]).toString('utf8')); }
  catch { throw new Error('malformed token'); }
  if (!head || head.alg !== 'HS256') throw new Error('unsupported alg');
  const want = crypto.createHmac('sha256', secret).update(parts[0] + '.' + parts[1]).digest();
  const got = fromB64u(parts[2]);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) throw new Error('bad signature');
  const t = Math.floor(now / 1000);
  if (typeof payload.exp !== 'number' || payload.exp + skewS < t) throw new Error('expired');
  if (typeof payload.nbf === 'number' && payload.nbf - skewS > t) throw new Error('not yet valid');
  if (aud != null) {
    const auds = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!auds.includes(aud)) throw new Error('wrong audience');
  }
  if (iss != null) {
    const allowed = Array.isArray(iss) ? iss : [iss];
    if (!allowed.includes(payload.iss)) throw new Error('wrong issuer');
  }
  return payload;
}

module.exports = { sign, verify };
