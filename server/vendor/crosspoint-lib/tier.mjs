// Mini nodes (docs/tiers.md) on top of client.mjs: a phone / radio / sensor that is not worth its own crosspointd,
// registered under one (usually an edge hub).
//
//   ProviderClient   one connection that registers MANY minis (a fleet backend: a PTT server's radios, a tracker
//                    gateway). Scope "minis" on its client token.
//                      xp.setMinis([{ id, label, kind phone|radio|sensor|other, caps:[geo,health,status,sensors] }])  (replace)
//                      xp.upsertMini({...})                                    add / change one, keeping the others
//                      xp.update(id, { geo?, health?, status?, sensors? }, tsMs?)  retained here; sent now when declared
//                      xp.heartbeat(ids?)    only when the SOURCE says the mini is alive — never inferred from silence
//                      xp.gone(ids)          removed now (also from what is re-declared)
//                    On every welcome: mini.declare (replace) with every mini, then one mini.update per mini with its
//                    retained parts and their ORIGINAL ts — a restarted crosspointd is complete at once.
//   MiniClient       a device that registers ITSELF (client kind "mini"): exactly one mini whose id is its client id.
//                      new MiniClient({ url, tokenFile, clientId: "phone-7", label, kind: "phone", caps: ["geo"], heartbeatMs })
//                      xp.update({ geo }, tsMs?)    xp.heartbeat()
//                    heartbeatMs (default 60 s): the device IS the source, so it says it is alive while it runs.
//
// Liveness on crosspointd: stale after 3 × its heartbeatMs without an update or heartbeat, offline while this client is
// disconnected, expired after its idleMs. An older crosspointd without mini support answers "unknown message type
// 'mini.…'": said once, then nothing is sent until the next (re)connect (values stay retained).
import { XpClient } from "./client.mjs";

export const MINI_CAPS = ["geo", "health", "status", "sensors"];
export const MINI_KINDS = ["phone", "radio", "sensor", "other"];
const PARTS = ["geo", "health", "status", "sensors"];

export class ProviderClient extends XpClient {
  constructor({ heartbeatMs = null, ...opts } = {}) {
    super({ kind: "provider", ...opts });
    this.heartbeatMs = heartbeatMs;
    this.minis = new Map();      // id → { id, label, kind, caps }
    this.retained = new Map();   // id → { geo?: {value, ts}, health?: …, … }
    this.declared = false; this.hb = null;
    Object.assign(this.stats, { miniUpdates: 0, miniHeartbeats: 0 });
  }
  status() { return { ...super.status(), declared: this.declared, minis: this.minis.size }; }
  // a provider owns no sources or destinations: no empty `register` (a token scoped to "minis" would refuse it)
  register() { if (this.desired.sources.size || this.desired.destinations.size) return super.register(); this.registered = true; return true; }
  afterWelcome(f) { super.afterWelcome(f); this.declare(); }
  onDrop() { clearInterval(this.hb); this.hb = null; this.declared = false; }
  onUnsupported(fam) { if (fam === "mini") { clearInterval(this.hb); this.hb = null; this.declared = false; } }

  /** Replace the set of minis (declared now if connected). Minis no longer listed are removed on crosspointd. */
  setMinis(list) {
    const next = new Map();
    for (const m of list || []) { const c = cleanMini(m); if (c) next.set(c.id, c); }
    for (const id of this.retained.keys()) if (!next.has(id)) this.retained.delete(id);
    this.minis = next;
    if (this.state === "connected") this.declare();
  }
  /** Add or change one mini, keeping the others. */
  upsertMini(m) {
    const c = cleanMini(m); if (!c) return false;
    const prev = this.minis.get(c.id); this.minis.set(c.id, c);
    if (this.state === "connected" && (!prev || JSON.stringify(prev) !== JSON.stringify(c))) this.declare();
    return true;
  }
  declare() {
    if (!this.node || this.unsupported.has("mini")) return false;
    if (!this.send({ t: "mini.declare", minis: [...this.minis.values()], replace: true })) return false;
    this.declared = true;
    for (const id of this.minis.keys()) this.sendRetained(id);
    clearInterval(this.hb); this.hb = null;
    if (this.heartbeatMs) { this.hb = setInterval(() => this.heartbeat(), this.heartbeatMs); this.hb.unref?.(); }
    return true;
  }
  sendRetained(id) {
    const r = this.retained.get(id); if (!r) return false;
    // one frame per distinct ts, oldest first, so each part keeps its own original time
    const byTs = new Map();
    for (const p of PARTS) if (r[p]) { const k = r[p].ts; (byTs.get(k) || byTs.set(k, {}).get(k))[p] = r[p].value; }
    let ok = true;
    for (const [ts, parts] of [...byTs].sort((a, b) => a[0] - b[0])) ok = this.send({ t: "mini.update", id, ts, ...parts }) && ok;
    return ok;
  }
  /** Retain + send this mini's parts. Returns false for an unknown mini or no part. */
  update(id, parts = {}, ts = Date.now()) {
    if (!this.minis.has(id)) return false;
    const r = this.retained.get(id) || {}; const out = {}; const t = Math.round(ts);
    for (const p of PARTS) if (parts[p] !== undefined && this.minis.get(id).caps.includes(p)) { r[p] = { value: parts[p], ts: t }; out[p] = parts[p]; }
    if (!Object.keys(out).length) return false;
    this.retained.set(id, r);
    if (this.declared && this.send({ t: "mini.update", id, ts: t, ...out })) this.stats.miniUpdates++;
    return true;
  }
  /** The source says these minis (all when omitted) are alive. */
  heartbeat(ids = null) {
    if (!this.declared) return false;
    const list = ids ? [].concat(ids).filter((id) => this.minis.has(id)) : null;
    if (list && !list.length) return false;
    if (this.send(list ? { t: "mini.heartbeat", ids: list } : { t: "mini.heartbeat" })) { this.stats.miniHeartbeats++; return true; }
    return false;
  }
  /** Remove minis now. */
  gone(ids) {
    const list = [].concat(ids || []).filter((id) => this.minis.has(id));
    for (const id of list) { this.minis.delete(id); this.retained.delete(id); }
    if (list.length && this.declared) this.send({ t: "mini.gone", ids: list });
    return list.length;
  }
  close() { clearInterval(this.hb); this.hb = null; }
  stop() { this.close(); return super.stop(); }
}

export class MiniClient extends ProviderClient {
  constructor({ label, kind = "other", caps = ["geo"], heartbeatMs = 60000, ...opts } = {}) {
    super({ heartbeatMs, ...opts });
    this.kind = "mini";
    this.setMinis([{ id: this.clientId, label: label || this.clientId, kind, caps }]);
  }
  update(parts = {}, ts = Date.now()) { return super.update(this.clientId, parts, ts); }
  heartbeat() { return super.heartbeat(); }
}

function cleanMini(m) {
  if (!m || typeof m !== "object") return null;
  const id = String(m.id ?? "").trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,59}$/.test(id)) return null;
  return { id, label: String(m.label ?? id).slice(0, 80), kind: MINI_KINDS.includes(m.kind) ? m.kind : "other", caps: [...new Set((m.caps || []).filter((c) => MINI_CAPS.includes(c)))] };
}
