// Data channels (docs/control-plane.md §9) on top of client.mjs.
//
//   DataClient    an adapter that PUBLISHES channels (studio-tap, messages, chat, sip, broadcast-studio):
//                   xp.setChannels([{ name, schema, label, heartbeatMs?, rateHint?, available?, reason? }])  (replace)
//                   xp.defineChannels([...])                                                                 (merge)
//                   xp.publish(name, value, tsMs?)  → seq   retained here; sent now if declared, re-sent after every (re)connect
//                   xp.heartbeat(name, tsMs?)       only when the SOURCE says it is alive — never inferred from silence
//                 On every welcome: data.declare (all channels, ids <node>/<name>) then data.publish of each retained
//                 value with its ORIGINAL ts and seq (crosspointd reads that as a restore, not a new event), so a
//                 restarted crosspointd or a new subscriber is complete at once.
//                 Options: heartbeatMs — the adapter itself is the source (sip): every channel is declared with it and
//                 heartbeats go out on that interval while connected; dedupe — publish() of an unchanged value sends
//                 nothing and returns false.
//   BsClient      DataClient for an operator-only bridge (broadcast-studio): never executes a command — onCommand
//                 returns the ack body verbatim (so a proposal acks { ok: true, proposed: true }); commands are not
//                 serialised per destination.
//   XpSubscriber  owns nothing: hello, data.subscribe, and a view of channels / values / sources from state + data
//                 frames (graphics). `accept(channel)` decides whose values are kept; a value with notForAir is never
//                 kept. While disconnected every map is empty — what we held is not current any more.
import { XpClient } from "./client.mjs";

export class DataClient extends XpClient {
  constructor({ heartbeatMs = null, dedupe = false, ...opts } = {}) {
    super({ kind: "data", ...opts });
    this.heartbeatMs = heartbeatMs; this.dedupe = dedupe;
    this.channels = new Map();    // name → declaration
    this.retained = new Map();    // name → { value, ts, seq }
    this.seq = new Map();         // name → last seq used
    this.declared = false; this.hb = null;
    this.declaredNames = new Set();   // channels declared on THIS connection: their retained values were already sent
    Object.assign(this.stats, { publishes: 0, heartbeats: 0 });
  }
  status() { return { ...super.status(), declared: this.declared }; }
  id(name) { return this.full(name); }

  afterWelcome() { this.declare(); }
  onDrop() { clearInterval(this.hb); this.hb = null; this.declared = false; this.declaredNames.clear(); }
  // a pre-G0 crosspointd: stop declaring/publishing/heartbeating until the next welcome (values stay retained)
  onUnsupported(fam) { if (fam === "data") { clearInterval(this.hb); this.hb = null; this.declared = false; this.declaredNames.clear(); } }

  /** Replace the channel set (declared now if connected). */
  setChannels(list) { this.channels = new Map(list.map((c) => [c.name, c])); if (this.state === "connected") this.declare(); }
  /** Add/replace channels, keeping the others. */
  defineChannels(list) { for (const c of list) this.channels.set(c.name, c); if (this.state === "connected") this.declare(); }

  declare() {
    if (!this.node || !this.channels.size || this.unsupported.has("data")) return false;
    const channels = [...this.channels.values()].map((c) => {
      const d = { id: this.id(c.name), schema: c.schema, label: c.label, retain: true };
      const hb = c.heartbeatMs ?? this.heartbeatMs;
      if (hb) d.heartbeatMs = hb;
      if (c.rateHint != null) d.rateHint = c.rateHint;
      if (c.replay) d.replay = c.replay;            // latest | series | events: how an edge hub's outbox treats it (docs/tiers.md)
      if (c.available === false) { d.available = false; d.reason = c.reason; }
      return d;
    });
    if (!this.send({ t: "data.declare", channels })) return false;
    this.declared = true;
    // Retained values go out once per connection: on the first declare (a restore after (re)connect) and for any
    // channel that is new to this connection. A re-declare that only changes labels/availability must not re-send
    // values crosspointd already holds — it would count each one as a replay.
    for (const [name, r] of this.retained) if (this.channels.has(name) && !this.declaredNames.has(name)) this.sendPublish(name, r);
    for (const name of this.channels.keys()) this.declaredNames.add(name);
    clearInterval(this.hb); this.hb = null;
    if (this.heartbeatMs) {
      this.hb = setInterval(() => { for (const name of this.channels.keys()) this.heartbeat(name); }, this.heartbeatMs);
      this.hb.unref?.();
    }
    return true;
  }
  sendPublish(name, r) {
    if (this.send({ t: "data.publish", id: this.id(name), value: r.value, ts: r.ts, seq: r.seq })) { this.stats.publishes++; return true; }
    return false;
  }
  /** Retain + send. Returns the seq used (false when `dedupe` and the value is unchanged). */
  publish(name, value, ts = Date.now()) {
    if (this.dedupe) { const prev = this.retained.get(name); if (prev && JSON.stringify(prev.value) === JSON.stringify(value)) return false; }
    const seq = (this.seq.get(name) || 0) + 1; this.seq.set(name, seq);
    const r = { value, ts: Math.round(ts), seq };
    this.retained.set(name, r);
    if (this.declared) this.sendPublish(name, r);
    return seq;
  }
  heartbeat(name, ts = Date.now()) {
    if (!this.declared || !this.channels.has(name)) return false;
    if (this.send({ t: "data.heartbeat", id: this.id(name), ts: Math.round(ts) })) { this.stats.heartbeats++; return true; }
    return false;
  }
}

/** Operator-only bridge (§10): registers screens + compositions, reports display tally, publishes channels, proposes. */
export class BsClient extends DataClient {
  constructor(opts = {}) {
    super({ clientId: "bs", name: "Broadcast Studio bridge", kind: "bs-bridge", serialCommands: false, ...opts });
    Object.assign(this.stats, { tallies: 0 });
  }
  sendTally(force) { const ok = super.sendTally(force); if (ok) this.stats.tallies++; return ok; }
}

export class XpSubscriber extends XpClient {
  constructor({ subscribe = [], accept = () => true, ...opts } = {}) {
    super({ kind: "subscriber", echoServerErrors: false, ...opts });
    this.subscribe = Array.isArray(subscribe) ? subscribe : []; this.accept = accept;
    this.channels = new Map(); this.values = new Map(); this.sources = new Map();
    Object.assign(this.stats, { dataFrames: 0, discarded: 0 });
  }
  get connected() { return this.state === "connected"; }
  status() {
    return { ...super.status(), channels: [...this.channels.values()].map((c) => ({ id: c.id, schema: c.schema, liveness: c.liveness })) };
  }
  setState(state, detail) { const was = this.state + this.detail; super.setState(state, detail); if (was !== this.state + this.detail) this.emit("change"); }
  register() { this.registered = true; return true; }      // owns nothing
  onDrop() { this.channels.clear(); this.values.clear(); this.sources.clear(); }

  onFrame(f) {
    if (f.t === "welcome") {
      this.channels.clear(); this.values.clear(); this.sources.clear();
      super.onFrame(f);                                   // state → connected, pinger, emit welcome, applyState(full)
      if (this.subscribe.length) this.send({ t: "data.subscribe", ids: this.subscribe });
      this.emit("change");
    } else if (f.t === "state") { this.applyState(f); this.emit("change"); }
    else if (f.t === "data") { if (this.onData(f)) this.emit("change"); }
    else super.onFrame(f);
  }
  applyState(st) {
    for (const c of st.channels || []) {
      if (!c?.id) continue;
      const ch = { id: c.id, schema: c.schema || null, label: c.label || c.id, owner: c.owner || null, live: c.live === true,
        liveness: c.liveness || (c.live === true ? "live" : "unknown"), notForAir: c.notForAir === true };
      this.channels.set(c.id, ch);
      if (!this.accepts(ch)) this.values.delete(c.id);   // a schema we don't take (chat.live@1 above all): never keep its values
    }
    for (const s of st.sources || []) {
      if (!s?.id) continue;
      this.sources.set(s.id, { id: s.id, kind: s.kind || null, label: s.label || null, live: s.live !== false,
        meta: s.meta && typeof s.meta === "object" ? s.meta : null,
        tally: { program: !!s.tally?.program, preview: !!s.tally?.preview, display: !!s.tally?.display } });
    }
    for (const id of st.removed || []) { this.channels.delete(id); this.values.delete(id); this.sources.delete(id); }
  }
  accepts(ch) { return !ch.notForAir && !!this.accept(ch); }
  onData(f) {
    if (!f.id) return false;
    this.stats.dataFrames++;
    const ch = this.channels.get(f.id);
    if (ch && !this.accepts(ch)) { this.stats.discarded++; return false; }
    if (f.value && typeof f.value === "object" && f.value.notForAir === true) { this.stats.discarded++; return false; }
    this.values.set(f.id, { value: f.value, ts: typeof f.ts === "number" ? f.ts : null, seq: f.seq ?? null, at: Date.now() });
    return true;
  }
  /** Snapshot for a page model: values for channels whose schema isn't known yet are held but never read. */
  world(now = Date.now()) { return { connected: this.connected, channels: this.channels, values: this.values, sources: this.sources, now }; }
}
