// Config + secrets file helpers shared by every adapter.
//
// Every JSON file an adapter reads may have been written by PowerShell 5 on Windows, which prefixes a UTF-8 BOM:
// JSON.parse refuses that, so every reader here strips it first. Secrets files are read the same way but never echoed
// in an error (a crosspointd secrets file holds every client's token).
import { readFileSync, existsSync, writeFileSync, mkdirSync, chmodSync, renameSync } from "node:fs";
import { join } from "node:path";

export const isWin = process.platform === "win32";

/** Parse a JSON file, tolerating a UTF-8 BOM. Throws like JSON.parse / readFileSync would. */
export function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
}

/** readJson when the file exists, else `fallback`. */
export function readJsonIfExists(path, fallback = {}) {
  return path && existsSync(path) ? readJson(path) : fallback;
}

/** A plain-text secret file (one value), trimmed, BOM-tolerant. null when there is no such file or it is empty. */
export function readText(path) {
  if (!path || !existsSync(path)) return null;
  return readFileSync(path, "utf8").replace(/^\uFEFF/, "").trim() || null;
}

export const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Deep merge: objects merge key by key, anything else in `b` replaces `a`; an undefined `b` keeps `a`. Never mutates. */
export function merge(a, b) {
  if (!isObj(b)) return b === undefined ? a : b;
  const out = { ...(isObj(a) ? a : {}) };
  for (const [k, v] of Object.entries(b)) out[k] = isObj(v) && isObj(out[k]) ? merge(out[k], v) : v;
  return out;
}

/** Where crosspointd keeps its secrets on a Windows node (clients' tokens, admin code). */
export const WINDOWS_SECRETS_DIR = "C:\\Crosspoint\\secrets";

/** The crosspointd secrets file for this machine: $CROSSPOINT_SECRETS, else the Windows default, else null. */
export const defaultSecretsFile = (env = process.env) => env.CROSSPOINT_SECRETS || (isWin ? `${WINDOWS_SECRETS_DIR}\\crosspoint.json` : null);

/** The secrets directory: the Windows default, else $CROSSPOINT_SECRETS_DIR, else null. */
export const defaultSecretsDir = (env = process.env) => (isWin ? WINDOWS_SECRETS_DIR : env.CROSSPOINT_SECRETS_DIR || null);

/** First env var in `names` that is set and non-empty, else `fallback`. */
export function envOr(names, fallback = null, env = process.env) {
  for (const n of [names].flat()) if (env[n]) return env[n];
  return fallback;
}

/**
 * A client's token from a crosspointd secrets file ({ clients: { "<clientId>": "<token>" } }).
 * Returns the token string, or null when there is no file / no entry. Throws `Error("secrets file unreadable or not
 * JSON")` on a damaged file — the message never carries file content.
 */
export function clientToken(secretsFile, clientId) {
  if (!secretsFile || !existsSync(secretsFile)) return null;
  let doc;
  try { doc = readJson(secretsFile); } catch { throw new Error("secrets file unreadable or not JSON"); }
  return doc?.clients?.[clientId] || null;
}

// ── Per-client secrets (security-review F-11) ──
// One interface for "this client's token", after CyberEther's secret store (src/platform/secret.cc): every backend has
// the same `read()`, an `available()` probe, and a backend that is asked for and not usable FAILS — it never falls back
// to a less private store. The legacy store is the shared crosspointd secrets file (every client's token and the admin
// code in one JSON); the per-client store is a `tokenFile` holding only this client's token. A keychain / Windows
// Credential Manager backend can slot in later as another entry with the same shape.
//
//   readClientSecret({ tokenFile, secretsFile, clientId }) → token | null
//     tokenFile set  → ONLY that file is read (the shared secretsFile is never opened); missing / empty / unreadable
//                      throws a clear Error that names the path, never the content.
//     tokenFile unset → clients[clientId] from secretsFile, exactly as clientToken() always did (null when absent).

/** A per-client token file: plain text (one line, BOM/whitespace-tolerant) or JSON `{ "token": "…" }`. Throws, never null. */
export function readTokenFile(path) {
  if (typeof path !== "string" || !path) throw new Error("tokenFile is not a path");
  if (!existsSync(path)) throw new Error(`tokenFile ${path} does not exist (per-client token; no fallback to the shared secrets file)`);
  let text;
  try { text = readFileSync(path, "utf8").replace(/^\uFEFF/, "").trim(); } catch { throw new Error(`tokenFile ${path} is unreadable`); }
  if (!text) throw new Error(`tokenFile ${path} is empty`);
  if (text.startsWith("{")) {
    let doc; try { doc = JSON.parse(text); } catch { throw new Error(`tokenFile ${path} looks like JSON but does not parse`); }
    const tok = typeof doc?.token === "string" ? doc.token.trim() : "";
    if (!tok) throw new Error(`tokenFile ${path} has no "token"`);
    return tok;
  }
  if (/[\r\n]/.test(text)) throw new Error(`tokenFile ${path} holds more than one line (one client's token only)`);
  return text;
}

/** Per-client token file backend. */
export const tokenFileStore = Object.freeze({
  name: "tokenFile",
  /** Usable for these options: a tokenFile is configured. (A keychain backend would probe its OS service here.) */
  available: ({ tokenFile } = {}) => typeof tokenFile === "string" && tokenFile.length > 0,
  read: ({ tokenFile }) => readTokenFile(tokenFile),
});

/** Legacy backend: clients[clientId] from the shared crosspointd secrets file. */
export const sharedFileStore = Object.freeze({
  name: "secretsFile",
  available: ({ secretsFile } = {}) => !!secretsFile && existsSync(secretsFile),
  read: ({ secretsFile, clientId }) => clientToken(secretsFile, clientId),
});

/** The secret stores in preference order. A later backend (OS keychain) is added here with the same shape. */
export const secretStores = [tokenFileStore, sharedFileStore];

/**
 * This client's token. A per-client store that is CONFIGURED is authoritative: if it cannot deliver, this throws and
 * nothing else is tried (no plaintext fallback to the shared file). Only with no per-client store configured does the
 * legacy shared-file read run, unchanged (null when there is no file / no entry, the fixed "unreadable" error otherwise).
 */
export function readClientSecret({ tokenFile = null, secretsFile = null, clientId = null } = {}) {
  if (tokenFile != null && tokenFile !== "") {
    if (!tokenFileStore.available({ tokenFile })) throw new Error("tokenFile is not a path");
    return tokenFileStore.read({ tokenFile });
  }
  return clientToken(secretsFile, clientId);
}

/** A client id that is safe as a file name on every platform (no separators, no leading dot, no reserved characters). */
export const SAFE_CLIENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

/**
 * Move a node to per-client token files: for every clients[<id>] in the shared crosspointd secrets file, write
 * `<outDir>/<id>.token` holding ONLY that token, mode 0600 (dir 0700). Never returns, logs or throws a token — the
 * result lists ids and paths. The admin/viewer codes and anything outside `clients` are never copied. Ids that are
 * not safe file names are skipped and listed. Existing files are overwritten (a re-run after a rotation).
 * `only` (optional array) limits it to those ids.
 */
export function splitClientTokens(secretsFile, outDir, { only = null } = {}) {
  if (!secretsFile || !existsSync(secretsFile)) throw new Error(`secrets file ${secretsFile} does not exist`);
  let doc; try { doc = readJson(secretsFile); } catch { throw new Error("secrets file unreadable or not JSON"); }
  const clients = isObj(doc?.clients) ? doc.clients : {};
  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const written = [], skipped = [];
  for (const [id, tok] of Object.entries(clients)) {
    if (only && !only.includes(id)) continue;
    if (!SAFE_CLIENT_ID.test(id)) { skipped.push({ clientId: id, why: "not a safe file name" }); continue; }
    if (typeof tok !== "string" || !tok.trim() || /[\r\n]/.test(tok)) { skipped.push({ clientId: id, why: "no usable token" }); continue; }
    const path = join(outDir, `${id}.token`);
    // mode only applies on create; chmod covers an existing file. Write to a 0600 temp first so the token is never
    // briefly readable under a looser mode, then rename over the target.
    const tmp = join(outDir, `.${id}.token.${process.pid}.tmp`);
    writeFileSync(tmp, tok.trim() + "\n", { mode: 0o600, flag: "w" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
    written.push({ clientId: id, path });
  }
  if (only) for (const id of only) if (!(id in clients)) skipped.push({ clientId: id, why: "not in the secrets file" });
  return { written, skipped };
}
