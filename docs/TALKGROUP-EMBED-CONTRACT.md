# Talkgroup embed token and account links — PROVISIONAL contract

Status: **provisional**. talkgroup (WispAyr/poc-radio) is owned by the PoC Radio bot, which has not
published its embed or link contract yet. Everything here is written so it can be aligned in one place:
search-surface `server/lib/talkgroup-embed.js`, drones-admin `src/lib/talkgroup-embed.js`, and
`lib/account-links.js` in each app.

## 1. Embed token (app → talkgroup panel)

| | |
|---|---|
| alg | HS256 |
| secret | `TALKGROUP_EMBED_SECRET` (env only, >= 32 chars, shared with talkgroup, never committed or logged) |
| iss | `search` or `drones` |
| aud | `talkgroup` |
| sub | `<iss>:<local user id>` |
| tenant | local tenant **slug** (the shared tenant key) |
| tg_tenant | talkgroup tenant slug, only when the person has an **active** talkgroup account link |
| email, name, role | display/context only; talkgroup must not treat email as identity |
| ctx | optional `{ operation_id }` |
| iat, nbf, exp | `exp - iat <= 300` s (clamped; `TALKGROUP_EMBED_TTL_S` can only shorten it) |
| jti | random UUID; talkgroup should treat it as single-use |
| v | `provisional-1` |

Delivery: the panel iframe is opened at `TALKGROUP_PANEL_URL#token=<jwt>` (fragment, so it never reaches a
server log or Referer). Before expiry the host page posts `{ type: 'talkgroup.embed-token', token }` to the
iframe with the target origin pinned to the panel origin. The iframe asks for `microphone; autoplay`.

Off unless both `TALKGROUP_EMBED_SECRET` and `TALKGROUP_PANEL_URL` are set.

**Needs from PoC Radio:** the panel URL, whether HS256 with a shared secret is acceptable (or an asymmetric key /
token-exchange endpoint instead), claim names, how `tg_tenant` maps to its tenants, and the `frame-ancestors`
it will allow (search.wispayr.online, drones.wispayr.online).

## 2. Account links (shared login foundation)

- Additive. Email/password sign-in, sessions, roles and memberships are unchanged; a link never signs anyone in.
- Shared tenant key: tenant **slug**.
- Per-tenant consent: an owner switches linking on per peer app (`account_link_consent`).
- Explicit per person: the person ticks consent on both sides.
- Handshake (HS256, `ACCOUNT_LINK_SECRET`, shared by search and drones, 10 min tokens, fragment delivery):
  1. App A `request` → pending row + token `{purpose:'account-link', iss:A, aud:B, sub, tenant, jti=<link id>}` → open `B/account/link#accept=`
  2. App B `accept` (person signed in to B) → active row on B + token `{purpose:'account-link-confirm', iss:B, aud:A, ref:<jti>, sub, tenant}` → open `A/account/link#confirm=`
  3. App A `confirm` → A's row becomes active (only for the same person, tenant and peer).
- Talkgroup links stay `pending` until PoC Radio implements the accept/confirm side (or publishes its own flow).
  `PEER_URL_TALKGROUP` is empty until then.

## Env

```
ACCOUNT_LINK_SECRET=        # >= 32 chars, same value on search-api and drones-admin
PEER_URL_SEARCH=https://search.wispayr.online
PEER_URL_DRONES=https://drones.wispayr.online
PEER_URL_TALKGROUP=         # empty until PoC Radio publishes it
TALKGROUP_EMBED_SECRET=     # >= 32 chars, shared with talkgroup only
TALKGROUP_PANEL_URL=        # e.g. https://ptt.talkgroup.tech/embed (from PoC Radio)
TALKGROUP_EMBED_TTL_S=300   # <= 300
ZELLO_PANEL=1               # search only: set 0 to retire the Zello tab once talkgroup is proven
```
