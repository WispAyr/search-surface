# Talkgroup embed token and account links

The embed token follows PoC Radio's published contract (poc-radio PR #95). Account linking (section 2) is ours and
still provisional on the talkgroup side.

## 1. Embed token (host → talkgroup panel): implements poc-radio PR #95

Source of truth: WispAyr/poc-radio `docs/embed-token-contract.md` (PR #95). This app only mints; talkgroup verifies.

| | |
|---|---|
| header | `{ alg: "EdDSA", typ: "JWT", kid }` (Ed25519 only; kid required, `TALKGROUP_EMBED_KID`) |
| key | Ed25519 private key, `TALKGROUP_EMBED_KEY_FILE` (PKCS#8 PEM, preferred) or `TALKGROUP_EMBED_KEY_PEM`. Never committed, logged or returned. |
| iss | this host id: `search.wispayr.online` / `drones.wispayr.online` (`TALKGROUP_EMBED_ISSUER`) |
| aud | `talkgroup.tech` |
| sub | this host's user id |
| tenant | talkgroup tenant slug: the person's ACTIVE talkgroup account link, else this app's own tenant slug |
| iat, exp | `exp - iat <= 60` s |
| jti | random UUID per mint |
| optional | `name`, `scope` (default `listen talk sos map calls`, `TALKGROUP_EMBED_SCOPE`), `talkgroups` (`TALKGROUP_EMBED_TALKGROUPS`, comma list), `origin` (`https://<iss>`) |

Panel: `<talkgroup-panel tenant host token-url>` from `TALKGROUP_PANEL_SCRIPT` (default
`https://ptt.talkgroup.tech/embed/talkgroup-panel.js`). `token-url` is our session-authenticated, same-origin-only POST
endpoint returning `{"token"}`; the panel calls it about a minute before its 900 s session ends. Off until a key and kid are set.

### Key pair and registration (not done by these PRs)

```sh
node scripts/talkgroup-embed-keygen.mjs search-2026-12 /srv/search-surface/server/talkgroup-embed.key.pem   # search (pmsvc-readable, 0600)
node scripts/talkgroup-embed-keygen.mjs drones-2026-12 /etc/drones-admin/talkgroup-embed.key.pem            # drones
```
The script writes the private key (0600, refuses to overwrite) and prints only the public host-registration JSON
(issuer, origins, `keys:[{kid,jwk}]`, scopes, `maxRole: dispatcher`, `provision: false`) for a talkgroup tenant admin to
`POST /api/v1/admin/tenants/:id/embed-hosts`. Then each host user is linked to a **dedicated** talkgroup user via
`PUT …/embed-hosts/:hostId/links` (not the person's own console login: they would fight over one audio connection).
Rotate by registering a new kid first, then removing the old one.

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
TALKGROUP_EMBED_KEY_FILE=   # Ed25519 PKCS#8 PEM path (scripts/talkgroup-embed-keygen.mjs)
TALKGROUP_EMBED_KID=        # e.g. search-2026-12 / drones-2026-12
TALKGROUP_EMBED_ISSUER=     # default: this host id
TALKGROUP_EMBED_SCOPE=listen talk sos map calls
TALKGROUP_EMBED_TALKGROUPS= # optional comma list
TALKGROUP_PANEL_SCRIPT=https://ptt.talkgroup.tech/embed/talkgroup-panel.js
ZELLO_PANEL=1               # search only: global kill switch (0 = Zello off everywhere). Per organisation: owner toggle in Settings (tenants.zello_enabled)
```
