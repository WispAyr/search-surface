// ─────────────────────────────────────────────────────────────────────────────
// Talkgroup embed token: implements WispAyr/poc-radio docs/embed-token-contract.md (PR #95)
// ─────────────────────────────────────────────────────────────────────────────
//   header  { alg: "EdDSA", typ: "JWT", kid }      Ed25519 only; kid REQUIRED (TALKGROUP_EMBED_KID)
//   iss     host id as registered with talkgroup   (TALKGROUP_EMBED_ISSUER, default search.wispayr.online)
//   aud     "talkgroup.tech"
//   sub     this host's stable user id
//   tenant  talkgroup tenant slug: the ACTIVE account link's talkgroup tenant, else our own tenant slug (shared key)
//   iat/exp exp - iat <= 60 s (TALKGROUP_EMBED_TTL_S can only shorten it)
//   jti     random UUID, unique per mint (talkgroup stores it: single use)
//   name, scope ("listen talk sos map calls" by default, TALKGROUP_EMBED_SCOPE), talkgroups (TALKGROUP_EMBED_TALKGROUPS), origin
//
// Private key: TALKGROUP_EMBED_KEY_FILE (PKCS#8 PEM path, preferred) or TALKGROUP_EMBED_KEY_PEM. Never committed,
// logged or returned. Generate with scripts/talkgroup-embed-keygen.mjs and register ONLY the public JWK with talkgroup.
// Off unless a usable Ed25519 key and a kid are both configured.
'use strict';
const crypto = require('crypto');
const fs = require('fs');

const AUDIENCE = 'talkgroup.tech';
const MAX_TTL_S = 60;
const DEFAULT_ISSUER = 'search.wispayr.online';
const DEFAULT_SCOPE = 'listen talk sos map calls';
const SCOPES = new Set(['listen', 'talk', 'sos', 'map', 'calls']);
const DEFAULT_PANEL_SCRIPT = 'https://ptt.talkgroup.tech/embed/talkgroup-panel.js';

let keyCache = { src: null, mtime: 0, key: null };
function loadKey(env) {
  const file = env.TALKGROUP_EMBED_KEY_FILE || '';
  try {
    if (file) {
      const st = fs.statSync(file);
      if (keyCache.src === file && keyCache.mtime === st.mtimeMs) return keyCache.key;
      const key = crypto.createPrivateKey(fs.readFileSync(file));
      keyCache = { src: file, mtime: st.mtimeMs, key: key.asymmetricKeyType === 'ed25519' ? key : null };
      return keyCache.key;
    }
    const pem = env.TALKGROUP_EMBED_KEY_PEM || '';
    if (!pem) return null;
    if (keyCache.src === 'env:' + pem.length && keyCache.key) return keyCache.key;
    const key = crypto.createPrivateKey(pem.replace(/\\n/g, '\n'));
    keyCache = { src: 'env:' + pem.length, mtime: 0, key: key.asymmetricKeyType === 'ed25519' ? key : null };
    return keyCache.key;
  } catch { return null; }   // never echo key material or the parse error (it can quote the input)
}

function embedConfig(env = process.env) {
  const kid = env.TALKGROUP_EMBED_KID || '';
  const key = loadKey(env);
  const scope = String(env.TALKGROUP_EMBED_SCOPE || DEFAULT_SCOPE).split(/\s+/).filter((s) => SCOPES.has(s)).join(' ') || 'listen';
  const talkgroups = String(env.TALKGROUP_EMBED_TALKGROUPS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const ttl = Math.max(10, Math.min(MAX_TTL_S, parseInt(env.TALKGROUP_EMBED_TTL_S || '', 10) || MAX_TTL_S));
  return {
    enabled: !!key && !!kid && kid.length <= 128,
    key, kid, ttl, scope, talkgroups: talkgroups.length ? talkgroups : null,
    issuer: env.TALKGROUP_EMBED_ISSUER || DEFAULT_ISSUER,
    origin: env.TALKGROUP_EMBED_ORIGIN || 'https://' + (env.TALKGROUP_EMBED_ISSUER || DEFAULT_ISSUER),
    panelScript: env.TALKGROUP_PANEL_SCRIPT || DEFAULT_PANEL_SCRIPT,
    // Global Zello kill switch only; the per-organisation switch is tenants.zello_enabled (auth-db).
    zelloEnabled: env.ZELLO_PANEL !== '0',
  };
}

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

/** user = { id, name? }; tenant = talkgroup tenant slug. Returns { token, expires_at, claims } (claims are safe to inspect; no key). */
function mintEmbedToken(user, { tenant, env = process.env, now = Date.now(), talkgroups = null } = {}) {
  const cfg = embedConfig(env);
  if (!cfg.enabled) throw Object.assign(new Error('talkgroup embed is not configured'), { status: 503 });
  if (!tenant || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(tenant)) throw Object.assign(new Error('no talkgroup tenant'), { status: 409 });
  const iat = Math.floor(now / 1000);
  const claims = {
    iss: cfg.issuer, aud: AUDIENCE, sub: String(user.id).slice(0, 128), tenant,
    ...(user.name ? { name: String(user.name).slice(0, 80) } : {}),
    scope: cfg.scope,
    ...(talkgroups && talkgroups.length ? { talkgroups: [...new Set([...talkgroups, ...(cfg.talkgroups || [])])] } : cfg.talkgroups ? { talkgroups: cfg.talkgroups } : {}),
    origin: cfg.origin,
    iat, exp: iat + cfg.ttl, jti: crypto.randomUUID(),
  };
  const head = b64({ alg: 'EdDSA', typ: 'JWT', kid: cfg.kid });
  const body = b64(claims);
  const sig = crypto.sign(null, Buffer.from(head + '.' + body), cfg.key).toString('base64url');
  return { token: head + '.' + body + '.' + sig, expires_at: new Date(claims.exp * 1000).toISOString(), claims };
}

/**
 * Server-to-server token for poc-radio's incident-talkgroup API (docs/embed-incident-talkgroups.md): same key, kid, iss, aud and
 * <= 60 s TTL as a panel token, scope "talkgroups:manage", sub = the calling service (audited), single-use jti. Sent as
 * "Authorization: Bearer"; mint a fresh one for EVERY request and never log it. Returns the compact JWT string only.
 */
function mintHostToken({ tenant, sub = 'search-service', env = process.env, now = Date.now() } = {}) {
  const cfg = embedConfig(env);
  if (!cfg.enabled) throw Object.assign(new Error('talkgroup embed is not configured'), { status: 503 });
  if (!tenant || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(tenant)) throw Object.assign(new Error('no talkgroup tenant'), { status: 409 });
  const iat = Math.floor(now / 1000);
  const claims = { iss: cfg.issuer, aud: AUDIENCE, sub: String(sub).slice(0, 128), tenant, scope: 'talkgroups:manage', iat, exp: iat + cfg.ttl, jti: crypto.randomUUID() };
  const head = b64({ alg: 'EdDSA', typ: 'JWT', kid: cfg.kid });
  const body = b64(claims);
  return head + '.' + body + '.' + crypto.sign(null, Buffer.from(head + '.' + body), cfg.key).toString('base64url');
}

/** CSRF guard for the mint endpoint: a cross-site POST carries a foreign Origin. Same-origin or no Origin header passes. */
function sameOrigin(req) {
  const o = req.headers.origin;
  if (!o) return true;
  try { const host = req.headers['x-forwarded-host'] || req.headers.host; return new URL(o).host === String(host).split(',')[0].trim(); } catch { return false; }
}

module.exports = { AUDIENCE, MAX_TTL_S, DEFAULT_SCOPE, embedConfig, mintEmbedToken, mintHostToken, sameOrigin };
