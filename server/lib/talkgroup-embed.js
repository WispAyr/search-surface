// ─────────────────────────────────────────────────────────────────────────────
// PROVISIONAL CONTRACT: talkgroup embed token (search-surface → talkgroup.tech)
// ─────────────────────────────────────────────────────────────────────────────
// The PoC Radio bot owns talkgroup (WispAyr/poc-radio) and has not published its
// embed-token contract yet. Everything talkgroup-specific lives in THIS file so it
// can be aligned in one place once it does. See docs/TALKGROUP-EMBED-CONTRACT.md.
//
//   alg  HS256, secret = TALKGROUP_EMBED_SECRET (env only; >= 32 chars; never logged)
//   iss  "search"            (this app; PROVISIONAL)
//   aud  "talkgroup"
//   sub  "search:<user id>"  (stable local user id)
//   email, name              (display only; talkgroup must not trust email as identity)
//   tenant                   local tenant slug (the shared tenant key)
//   tg_tenant                talkgroup tenant slug from an ACTIVE account link, else omitted
//   ctx                      optional { operation_id } so the panel can open the right group
//   iat, nbf, exp            exp - iat <= 300 s (clamped)
//   jti                      random, single-use on the talkgroup side (talkgroup's job)
//
// Off unless TALKGROUP_EMBED_SECRET and TALKGROUP_PANEL_URL are both set.
'use strict';
const crypto = require('crypto');
const jwt = require('./jwt-hs256');

const CONTRACT_VERSION = 'provisional-1';
const APP_ID = 'search';
const AUDIENCE = 'talkgroup';
const MAX_TTL_S = 300;

function embedConfig(env = process.env) {
  const secret = env.TALKGROUP_EMBED_SECRET || '';
  const panelUrl = env.TALKGROUP_PANEL_URL || '';
  const ttl = Math.max(30, Math.min(MAX_TTL_S, parseInt(env.TALKGROUP_EMBED_TTL_S || '', 10) || MAX_TTL_S));
  let panelOrigin = null;
  try { panelOrigin = panelUrl ? new URL(panelUrl).origin : null; } catch { panelOrigin = null; }
  return {
    enabled: secret.length >= 32 && !!panelOrigin,
    secret, panelUrl: panelOrigin ? panelUrl : '', panelOrigin, ttl,
    // Zello stays available behind a flag until the talkgroup panel is proven. Default ON so a
    // deploy never removes a tool operators use today; set ZELLO_PANEL=0 to retire it.
    zelloEnabled: env.ZELLO_PANEL !== '0',
  };
}

/** tenantCtx = req.tenant from tenant-middleware. link = active talkgroup account link or null. */
function mintEmbedToken(tenantCtx, { link = null, operationId = null, env = process.env, now = Date.now() } = {}) {
  const cfg = embedConfig(env);
  if (!cfg.enabled) throw Object.assign(new Error('talkgroup embed is not configured'), { status: 503 });
  const iat = Math.floor(now / 1000);
  const payload = {
    v: CONTRACT_VERSION,
    iss: APP_ID, aud: AUDIENCE,
    sub: APP_ID + ':' + tenantCtx.user_id,
    email: tenantCtx.email || undefined,
    name: tenantCtx.display_name || undefined,
    tenant: tenantCtx.slug,
    role: tenantCtx.role,
    iat, nbf: iat, exp: iat + cfg.ttl,
    jti: crypto.randomUUID(),
  };
  if (link && link.status === 'active' && link.peer_tenant_key) payload.tg_tenant = link.peer_tenant_key;
  if (operationId) payload.ctx = { operation_id: String(operationId) };
  return { token: jwt.sign(payload, cfg.secret), expires_at: new Date(payload.exp * 1000).toISOString(), panel_url: cfg.panelUrl, claims: { ...payload } };
}

module.exports = { CONTRACT_VERSION, APP_ID, AUDIENCE, MAX_TTL_S, embedConfig, mintEmbedToken };
