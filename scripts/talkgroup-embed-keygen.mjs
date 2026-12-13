#!/usr/bin/env node
// Generate the Ed25519 key pair for the talkgroup embed token (WispAyr/poc-radio docs/embed-token-contract.md).
//   node scripts/talkgroup-embed-keygen.mjs <kid> <private-key-path>
// e.g. node scripts/talkgroup-embed-keygen.mjs search.wispayr.online-2026-12 /etc/search-surface/talkgroup-embed.key.pem
// Writes the PRIVATE key (PKCS#8 PEM, mode 0600) to the path and refuses to overwrite one. Prints only PUBLIC material:
// the JWK and a host-registration body to hand to a talkgroup tenant admin (POST /api/v1/admin/tenants/:id/embed-hosts).
// Then set TALKGROUP_EMBED_KEY_FILE=<path> and TALKGROUP_EMBED_KID=<kid> in the service env. Nothing is registered here.
import { generateKeyPairSync } from 'node:crypto';
import { writeFileSync, existsSync } from 'node:fs';

const [kid, out] = process.argv.slice(2);
if (!kid || !out) { console.error('usage: talkgroup-embed-keygen.mjs <kid> <private-key-path>'); process.exit(2); }
if (existsSync(out)) { console.error(out + ' already exists; not overwriting (rotate with a NEW kid and path)'); process.exit(1); }
const { privateKey, publicKey } = generateKeyPairSync('ed25519');
writeFileSync(out, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
const jwk = publicKey.export({ format: 'jwk' });
console.log(JSON.stringify({
  issuer: 'search.wispayr.online',
  name: 'Search',
  origins: ['https://search.wispayr.online'],
  keys: [{ kid, jwk }],
  scopes: ['listen', 'talk', 'sos', 'map', 'calls'],
  talkgroups: null,
  maxRole: 'dispatcher',
  provision: false,
}, null, 2));
console.error('private key written to ' + out + ' (mode 600, not shown). Register only the JSON above.');
