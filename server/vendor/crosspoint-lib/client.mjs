// Crosspoint control-plane client (protocol v1, docs/control-plane.md) — the ONE connection core every adapter uses.
//
// Contract (the same one every adapter copy had): never throws into the caller, reconnects with jittered exponential
// backoff (1 s → 30 s cap, each wait drawn from [d/2, d]; 60–90 s after an auth refusal; 15–30 s while there is no
// token), keeps ONE attempt in flight with a deadline, re-reads its token on every attempt (crosspointd creates the
// secrets file on its first run), answers pings, drops a socket that has been silent for `deadMs`, and on
// every welcome re-registers everything it owns (register REPLACES what this client owns — §0). Afterwards `sync`
// sends only diffs: a new object → full register, a changed one → `update` with the changed top-level fields, a gone
// one → `remove`.
//
//   const xp = new XpClient({ url, tokenFile | secretsFile | token | tokenFn, clientId, name, kind, onCommand });
//   tokenFile (F-11): a file with ONLY this client's token; when set, the shared secretsFile is never opened and a
//   missing/empty tokenFile is a "no-token" state with the reason — never a fallback (config.mjs readClientSecret).
//   xp.start();
//   xp.sync({ sources: Map<local, obj>, destinations: Map<local, obj> })   // either key may be omitted
//   xp.on("status" | "welcome" | "destinations" | "tally" | "data" | "proposal" | "server-error" | "frame-out", …)
//   onCommand({ id, action, destination(local), destinationId, source, force, by, propose, expiresAt, hint })
//     → Promise<{ ok, error?, proposed? }>   → the client acks
//   onTune({ id, source(local), sourceId, tune: {freqHz, mode, profile, squelchDb, squelchAuto, label}, by })   §15, receivers only
//     → Promise<{ ok, error? }>; absent = every rx.tune is refused
//   onLight({ id, fixture(local channel name), fixtureId, set, by })   §17, light fixture owners only (a lights.fixture@1 channel)
//     → Promise<{ ok, error? }>; absent = every light.set is refused
//   xp.studio.read() / xp.studio.tc()   studio time (docs/studio-time.md), corrected for this process's offset to its
//     crosspointd (measured on our pings) and crosspointd's offset to the studio time reference (sent in welcome / pong /
//     every data frame). Our pong to crosspointd's ping carries our clock, so crosspointd can correct OUR timestamps.
//
// Subclasses: DestinationClient (audio-style, destinations only), ProcessorClient (blocks.* frames), and in data.mjs
// DataClient (data channels), BsClient (operator-only bridge), XpSubscriber (owns nothing, reads channels).
import { EventEmitter } from "node:events";
import { readClientSecret } from "./config.mjs";
import { StudioClock } from "./timecode.mjs";
import { createHash } from "node:crypto";

/** A short, non-reversible tag for "is this the token that was refused" — the token itself is never kept for that. */
const fingerprint = (token) => createHash("sha256").update(String(token)).digest("hex").slice(0, 16);

export const DEFAULT_URL = "ws://127.0.0.1:47870/ws";
export const PING_MS = 15000, DEAD_MS = 45000;
// A connect attempt that neither opens nor closes within this is abandoned and retried (a firewall that drops SYNs, or a
// runtime whose WebSocket never fires close — see connect()).
export const CONNECT_MS = 10000;
// An attempt that opened but got no welcome within this is abandoned too (a wedged crosspointd, a proxy that accepts and
// sits) — without it the dead-link pinger, which only starts on welcome, would never fire.
export const HANDSHAKE_MS = 20000;
// Backoff (CyberEther's remote-socket discipline, src/instance_remote_socket.cc): exponential, capped, and JITTERED so a
// crosspointd restart does not bring every adapter on the box back in the same millisecond. Normal waits are drawn from
// [d/2, d] with d = 1 s doubling to maxMs. An auth refusal is different: crosspointd locks an IP out after 5 wrong tokens
// in a row (and every adapter on a box shares 127.0.0.1), so authMs is a FLOOR — the wait is drawn from
// [authMs, 1.5·authMs], never shorter — and the same refused token is not offered again for authRecheckMs (connect()).
export const BACKOFF = Object.freeze({ baseMs: 1000, maxMs: 30000, authMs: 60000, noTokenMs: 30000, authRecheckMs: 600000 });
export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const NO_TALLY = Object.freeze({ program: false, preview: false });
const STATE_TEXT = { connected: null, connecting: "connecting…", "not-running": "crosspointd not reachable", "auth-failed": "auth failed",
  "no-token": "no token", unavailable: "no WebSocket in this Node", disabled: "disabled", idle: "off" };

export class XpClient extends EventEmitter {
  constructor({ url = DEFAULT_URL, secretsFile = null, tokenFile = null, token = null, tokenFn = null, clientId, name, kind = "other", version = "0", log = () => {},
    WebSocketImpl = globalThis.WebSocket, onCommand = async () => ({ ok: false, error: "no handler" }), onTune = null, onLight = null, pingMs = PING_MS, deadMs = DEAD_MS, connectMs = CONNECT_MS,
    handshakeMs = HANDSHAKE_MS, random = Math.random, scrub = null, serialCommands = true, echoServerErrors = true } = {}) {
    super();
    Object.assign(this, { url, secretsFile, tokenFile, token, tokenFn, clientId, name, kind, version, log, WS: WebSocketImpl, onCommand, onTune, onLight, pingMs, deadMs, connectMs, handshakeMs, random, scrub, serialCommands, echoServerErrors });
    this.ws = null; this.node = null; this.nodeName = null; this.caps = null; this.attempt = 0; this.timer = null; this.pinger = null; this.stopped = true;
    this.deadline = null;            // the in-flight attempt's deadline timer (open, then welcome)
    this.refused = null;             // { fp, at } — fingerprint of the token crosspointd last refused (4401), never the token
    this.state = "idle"; this.detail = ""; this.since = Date.now(); this.lastRx = 0;
    this.desired = { sources: new Map(), destinations: new Map() };   // local id → object (without id)
    this.sent = { sources: new Map(), destinations: new Map() };      // local id → JSON the server has
    this.registered = false; this.inflight = new Set();
    this.unsupported = new Set();    // frame families ("data", "blocks") this crosspointd refused as unknown — reset on every welcome
    this.dests = new Map();          // every destination on the node: id → { ...as sent by crosspointd, tally: {program, preview} }
    this.tallies = new Map();        // our own sources' tally: local id → { program, preview } (only while on)
    this.tallyDesired = null; this.tallySent = null;   // display tally we report (§10)
    this.stats = { connects: 0, registers: 0, updates: 0, commands: 0, serverErrors: 0, lastServerError: null, sentFrames: 0 };
    this.tap = null;                 // tests: tap(frame) sees every outgoing frame (hello token masked)
    this.studio = new StudioClock(); // studio "now", HH:MM:SS:FF, skew-corrected
    this.clockSamples = [];          // [{rtt, offset}] node clock − ours, from our pings (min-RTT wins)
  }
  /** crosspointd's clock − ours (ms), min-RTT of the last 20 pings; null until a pong with an echo arrived */
  clockOffsetMs() {
    if (!this.clockSamples.length) return null;
    return this.clockSamples.reduce((a, x) => (x.rtt < a.rtt ? x : a)).offset;
  }
  noteClock(f) {
    if (Number.isFinite(f.t0) && Number.isFinite(f.at)) {
      const t3 = Date.now(), rtt = t3 - f.t0;
      if (rtt >= 0 && rtt < 60000) { this.clockSamples.push({ rtt, offset: f.at - (f.t0 + t3) / 2 }); if (this.clockSamples.length > 20) this.clockSamples.shift(); this.studio.setNodeOffset(this.clockOffsetMs()); }
    }
    this.studio.fromFrame(f);
  }

  // ── status ──
  get connected() { return this.state === "connected" && !!this.ws; }
  statusText() {
    if (this.state === "connected") return `connected (${this.nodeName || this.node || "?"})`;
    return STATE_TEXT[this.state] || this.state;
  }
  status() {
    return { state: this.state, text: this.statusText(), node: this.node, nodeName: this.nodeName, caps: this.caps, url: this.url, clientId: this.clientId,
      detail: this.detail, since: this.since, sources: this.sent.sources.size, destinations: this.sent.destinations.size, unsupported: [...this.unsupported], ...this.stats };
  }
  setState(state, detail = "") {
    if (this.state === state && this.detail === detail) return;
    this.state = state; this.detail = detail; this.since = Date.now();
    this.log(`crosspoint: ${this.statusText()}${detail ? " - " + detail : ""}`);
    this.emit("status", this.status());
  }

  // ── lifecycle ──
  start() {
    if (!this.url) { this.setState("disabled", "no crosspoint.url configured"); return this; }
    if (!this.WS) { this.setState("unavailable"); return this; }
    this.stopped = false; this.connect(); return this;
  }
  stop() { this.stopped = true; clearTimeout(this.timer); this.dropSocket(); if (this.state !== "disabled") this.setState("idle"); }

  /** The token for this attempt: a fixed token, a tokenFn, this client's tokenFile, or clients[clientId] in the shared
   *  secrets file. Never echoes a file; `tokenError` holds why there is none (a path at most). */
  readToken() {
    this.tokenError = null;
    if (this.token) return this.token;
    if (this.tokenFn) { try { return this.tokenFn() || null; } catch { return null; } }
    try { return readClientSecret({ tokenFile: this.tokenFile, secretsFile: this.secretsFile, clientId: this.clientId }); }
    catch (e) { this.detail = this.tokenError = e.message; return null; }
  }

  /** Exactly one attempt in flight: a new one only when there is no socket (connecting or connected) at all. */
  connect() {
    if (this.stopped || this.ws) return;
    clearTimeout(this.timer); this.timer = null;
    const token = this.readToken();
    if (!token) {
      this.setState("no-token", this.tokenError || (this.secretsFile ? `no clients["${this.clientId}"] in ${this.secretsFile}` : `no token for '${this.clientId}'`));
      return this.retry("no-token");
    }
    // Terminal handling of an auth refusal: a token crosspointd already refused is not offered again until it changes
    // (it is re-read every attempt, so a corrected token goes straight through) or authRecheckMs has passed — every
    // wrong hello counts toward the per-IP lockout that would also lock out every other adapter on this box.
    const fp = fingerprint(token);
    if (this.refused && this.refused.fp === fp && Date.now() - this.refused.at < BACKOFF.authRecheckMs) {
      this.setState("auth-failed", `crosspointd refused the token for '${this.clientId}' — waiting for a new one`);
      return this.retry("auth");
    }
    let ws, opened = false;
    try { ws = new this.WS(this.url); } catch (e) { this.setState("not-running", String(e.message || e)); return this.retry(); }
    this.ws = ws; this.lastRx = Date.now();
    if (!this.attempt && this.state !== "connected") this.setState("connecting");   // later attempts keep "not reachable" on the status page
    // 🚨 Node 22.12's built-in WebSocket (undici) fires 'error' but NEVER 'close' when nothing is listening (readyState stays
    // CONNECTING forever); newer runtimes fire both. Reconnecting only from onclose therefore stalled every adapter for good
    // after a crosspointd restart. A pre-open error — or no outcome within the attempt deadline — is handled exactly like
    // a close; `this.ws !== ws` makes every later event of that socket a no-op, so a runtime that fires both retries ONCE.
    const closed = (e) => {
      if (this.ws !== ws) return;
      this.dropSocket();
      const auth = e?.code === 4401;
      if (auth) { this.refused = { fp, at: Date.now() }; this.setState("auth-failed", `crosspointd refused the token for '${this.clientId}'`); }
      else this.setState("not-running", opened ? `connection closed (${e?.code ?? "?"})` : "nothing listening");
      this.retry(auth ? "auth" : undefined);
    };
    this.armDeadline(this.connectMs, () => closed({ code: 1006, reason: "connect timeout" }));
    ws.onopen = () => {
      opened = true;
      this.armDeadline(this.handshakeMs, () => closed({ code: 1006, reason: "no welcome" }));
      this.send({ t: "hello", token, client: { id: this.clientId, kind: this.kind, name: this.name, version: this.version } });
    };
    ws.onmessage = (m) => {
      this.lastRx = Date.now();
      let f; try { f = JSON.parse(typeof m.data === "string" ? m.data : Buffer.from(m.data).toString()); } catch { return; }
      try { this.onFrame(f); } catch (e) { this.log("crosspoint: frame error " + e.message); }
    };
    ws.onerror = () => { if (!opened) closed({ code: 1006, reason: "error before open" }); };
    ws.onclose = closed;
  }
  armDeadline(ms, fn) { clearTimeout(this.deadline); this.deadline = setTimeout(fn, ms); this.deadline.unref?.(); }
  /** The next wait (ms). kind: undefined (exponential, jittered in [d/2, d]), "auth" (floor, [60, 90] s) or "no-token". */
  backoffMs(kind) {
    const r = Math.min(1, Math.max(0, Number(this.random()) || 0));
    if (kind === "auth") return Math.round(BACKOFF.authMs * (1 + r / 2));
    const d = kind === "no-token" ? BACKOFF.noTokenMs : Math.min(BACKOFF.maxMs, BACKOFF.baseMs * 2 ** Math.min(Math.max(this.attempt - 1, 0), 5));
    return Math.round(d / 2 + (r * d) / 2);
  }
  retry(kind) {
    if (this.stopped) return;
    this.attempt++;
    const wait = typeof kind === "number" ? kind : this.backoffMs(kind);
    clearTimeout(this.timer); this.timer = setTimeout(() => { this.timer = null; this.connect(); }, wait); this.timer.unref?.();
    return wait;
  }
  dropSocket() {
    clearInterval(this.pinger); this.pinger = null; clearTimeout(this.deadline); this.deadline = null;
    const ws = this.ws; this.ws = null;
    this.sent.sources.clear(); this.sent.destinations.clear(); this.registered = false; this.tallySent = null;
    this.onDrop();
    // Nothing we held about the node is current without the link.
    const had = this.dests.size || this.tallies.size;
    this.dests.clear();
    for (const k of [...this.tallies.keys()]) this.setTally(k, NO_TALLY);
    if (had) this.emit("destinations");
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      if (typeof ws.on === "function") ws.on("error", () => {});   // ws lib: closing while CONNECTING emits 'error' — must not be unhandled
      try { ws.close(); } catch {}
    }
  }
  /** Hook for subclasses: the socket is gone (timers off, sent-state cleared). */
  onDrop() {}

  /** Send one frame. `scrub` (if set) runs on every string except the hello (the token) and an ack's id (the server's). */
  send(f) {
    try {
      if (!this.ws || this.ws.readyState !== 1) return false;
      let g = f;
      if (this.scrub && f.t !== "hello") g = this.scrub(f); if (f.t === "ack") g = { ...g, id: f.id };
      const s = JSON.stringify(g);
      if (this.tap || this.listenerCount("frame-out")) {
        const shown = f.t === "hello" ? { ...g, token: "***" } : g;
        this.tap?.(shown);
        if (this.listenerCount("frame-out")) this.emit("frame-out", f.t === "hello" ? JSON.stringify(shown) : s);
      }
      this.ws.send(s); this.stats.sentFrames++;
      return true;
    } catch { return false; }
  }

  full(local) { return `${this.node}/${local}`; }
  local(id) { const p = this.node + "/"; return typeof id === "string" && id.startsWith(p) ? id.slice(p.length) : null; }
  hasCap(c) { return !!this.caps?.includes(c); }

  // ── frames in ──
  onFrame(f) {
    if (f.t === "welcome") {
      this.node = f.node?.id || f.node || null; this.nodeName = f.node?.name || this.node;
      this.caps = Array.isArray(f.caps) ? f.caps.map(String) : [];   // an older crosspointd sends none
      this.unsupported.clear();                                        // a reconnect may be to an upgraded crosspointd
      clearTimeout(this.deadline); this.deadline = null; this.refused = null;
      this.attempt = 0; this.stats.connects++; this.setState("connected");
      this.studio.fromFrame(f);              // welcome.studio: the reference node + crosspointd's offset to it
      clearInterval(this.pinger);
      this.pinger = setInterval(() => {
        if (Date.now() - this.lastRx > this.deadMs) { this.log(`crosspoint: no frames for ${Math.round(this.deadMs / 1000)} s - reconnecting`); this.ws?.onclose?.({ code: 4000 }); return; }
        this.send({ t: "ping", t0: Date.now() });
      }, this.pingMs);
      this.pinger.unref?.();
      this.emit("welcome", this.node);       // a listener may call sync() here (it rebuilds its graph with the node id)
      if (!this.registered) this.register();
      if (this.tallySent == null) this.sendTally(true);
      this.afterWelcome(f);
      this.applyState(f.state || {}, true);
    } else if (f.t === "state") this.applyState(f);
    else if (f.t === "ping") this.send(Number.isFinite(f.at) ? { t: "pong", t0: f.at, t1: Date.now() } : { t: "pong" });
    else if (f.t === "pong") this.noteClock(f);
    else if (f.t === "command") this.handleCommand(f);
    else if (f.t === "proposal") this.emit("proposal", f);          // crosspointd ended a proposal (expired / cancelled / superseded …)
    else if (f.t === "data") { if (f.studioTime) this.studio.fromFrame(f); this.emit("data", f); }
    else if (f.t === "error") {
      this.stats.serverErrors++; this.stats.lastServerError = JSON.stringify(f.errors || f.error).slice(0, 300);
      // An OLDER crosspointd (pre-G0: no data.*, pre-G1: no blocks.*; the 2026.1003.3 build on the Caller PC, 3 Oct 2026)
      // answers every such frame with "unknown message type": one log line per publish/heartbeat/blocks.update (72 in
      // 10 min from chat). Say it once, stop sending that family until the next (re)connect, show it in the status.
      const fam = /unknown message type '(data|blocks|devices|mini)\./.exec(this.stats.lastServerError)?.[1];
      if (fam) {
        if (!this.unsupported.has(fam)) {
          this.unsupported.add(fam); this.onUnsupported(fam);
          this.setState("connected", `this crosspointd has no ${fam === "data" ? "data-channel (pre-G0)" : fam === "devices" ? "device-definition (pre-§13)" : fam === "mini" ? "mini-node (pre-tier)" : "processing-block (pre-G1)"} support: ${fam}.* frames are not sent until it reconnects`);
          this.emit("server-error", f);
        }
        return;
      }
      this.log(`crosspoint: server error${f.for ? " (" + String(f.for).slice(0, 40) + ")" : ""}${this.echoServerErrors ? ": " + this.stats.lastServerError : ""}`);
      this.emit("server-error", f);
    }
  }
  /** Hook for subclasses: welcome handled, registration sent (data channels declare here). */
  afterWelcome() {}
  /** Hook for subclasses: crosspointd refused a whole frame family ("data" | "blocks") as unknown. */
  onUnsupported() {}

  /** Node view from welcome.state / state diffs: every destination (for placements) and our own sources' tally. */
  applyState(st, full = false) {
    let changed = false;
    if (full && this.dests.size) { this.dests.clear(); changed = true; }
    for (const d of st.destinations || []) if (d?.id) {
      const prev = this.dests.get(d.id) || {};
      const merged = { ...prev, ...d };
      merged.tally = { program: !!(d.tally?.program ?? prev.tally?.program) || !!d.onProgram, preview: !!(d.tally?.preview ?? prev.tally?.preview) };
      this.dests.set(d.id, merged); changed = true;
    }
    for (const id of st.removed || []) if (this.dests.delete(id)) changed = true;
    if (this.node) {
      const prefix = this.node + "/"; const seen = new Set();
      for (const s of st.sources || []) {
        if (!s?.id?.startsWith(prefix) || (s.owner && s.owner !== this.clientId)) continue;
        const local = s.id.slice(prefix.length); seen.add(local);
        if (s.tally) this.setTally(local, { program: !!s.tally.program, preview: !!s.tally.preview });
      }
      for (const id of st.removed || []) if (typeof id === "string" && id.startsWith(prefix)) this.setTally(id.slice(prefix.length), NO_TALLY);
      if (full) for (const local of [...this.tallies.keys()]) if (!seen.has(local)) this.setTally(local, NO_TALLY);
    }
    if (changed) this.emit("destinations");
  }
  setTally(local, t) {
    const was = this.tallies.get(local) || NO_TALLY;
    if (t.program || t.preview) this.tallies.set(local, t); else this.tallies.delete(local);
    if (!same(was, t)) this.emit("tally", local, t);
  }
  tallyOf(local) { return this.tallies.get(local) || NO_TALLY; }
  /** Destinations whose current source is one of ours (local id) — where Crosspoint routed it. */
  placementOf(local) {
    if (!this.node) return [];
    const id = this.full(local);
    return [...this.dests.values()].filter((d) => d.current === id).map((d) => ({ id: d.id, label: d.label || d.id, program: d.tally.program, preview: d.tally.preview }));
  }

  // ── commands → acks ──
  async handleCommand(f) {
    this.stats.commands++;
    if (f.action === "rx.tune") return this.handleTune(f);
    if (f.action === "light.set") return this.handleLight(f);
    if (f.action === "wifi.control") return this.handleWifi(f);
    if (f.action === "bt.control") return this.handleBt(f);
    const local = this.local(f.destination);
    let body;
    if (!local || !this.desired.destinations.has(local)) body = { ok: false, error: `${f.destination} is not owned by ${this.clientId}` };
    else if (this.serialCommands && this.inflight.has(local)) body = { ok: false, error: "a command for this destination is still running" };
    else {
      this.inflight.add(local);
      try {
        body = await this.onCommand({ id: f.id, action: f.action, destination: local, destinationId: f.destination, source: f.source ?? null, force: !!f.force, by: f.by || "?",
          propose: f.propose ?? null, expiresAt: f.expiresAt ?? null, hint: f.hint ?? null });
      } catch (e) { body = { ok: false, error: e.message || String(e) }; }
      finally { this.inflight.delete(local); }
    }
    this.ack(f.id, body);
  }
  /** §15 receive-only tune of one of OUR sources. Without an onTune handler every tune is refused (the default for every
   *  adapter that is not a receiver owner). The handler gets the validated {freqHz, mode, profile, squelchDb, squelchAuto, label}. */
  async handleTune(f) {
    const local = this.local(f.source);
    let body;
    if (!this.onTune) body = { ok: false, error: `${this.clientId} does not tune receivers` };
    else if (!local || !this.desired.sources.has(local)) body = { ok: false, error: `${f.source} is not owned by ${this.clientId}` };
    else {
      try { body = await this.onTune({ id: f.id, source: local, sourceId: f.source, tune: f.tune || {}, by: f.by || "?" }); }
      catch (e) { body = { ok: false, error: e.message || String(e) }; }
    }
    this.ack(f.id, body);
  }
  /** wifi.control (server/src/wifi.mjs): an operator control for a receive-only WiFi adapter that set `onWifi`. crosspointd
   *  already gated it (operator code) and audited it; the adapter re-validates. Adapters without `onWifi` refuse. */
  async handleWifi(f) {
    let body;
    if (typeof this.onWifi !== "function") body = { ok: false, error: `${this.clientId} has no WiFi controls` };
    else { try { body = await this.onWifi({ id: f.id, control: f.control || {}, by: f.by || "?" }); } catch (e) { body = { ok: false, error: e.message || String(e) }; } }
    this.ack(f.id, body);
  }
  /** bt.control (server/src/bt.mjs): an operator control for a receive-only Bluetooth adapter that set `onBt` — same gate,
   *  audit and re-validation as wifi.control. Adapters without `onBt` refuse. */
  async handleBt(f) {
    let body;
    if (typeof this.onBt !== "function") body = { ok: false, error: `${this.clientId} has no Bluetooth controls` };
    else { try { body = await this.onBt({ id: f.id, control: f.control || {}, by: f.by || "?" }); } catch (e) { body = { ok: false, error: e.message || String(e) }; } }
    this.ack(f.id, body);
  }
  /** §17 light.set on one of OUR fixture channels (crosspointd already validated it against the caps we published). */
  async handleLight(f) {
    const local = this.local(f.fixture);
    let body;
    if (!this.onLight) body = { ok: false, error: `${this.clientId} does not own lights` };
    else if (!local) body = { ok: false, error: `${f.fixture} is not owned by ${this.clientId}` };
    else {
      try { body = await this.onLight({ id: f.id, fixture: local, fixtureId: f.fixture, set: f.set || {}, by: f.by || "?" }); }
      catch (e) { body = { ok: false, error: e.message || String(e) }; }
    }
    this.ack(f.id, body);
  }
  ack(id, body) {
    const ack = { t: "ack", id, ok: !!body?.ok };
    if (body?.proposed) ack.proposed = true;
    if (!ack.ok) ack.error = String(body?.error || "failed").slice(0, 300);
    return this.send(ack);
  }

  // ── registry ──
  register() {
    if (!this.node) return false;
    const sources = [...this.desired.sources].map(([l, o]) => ({ ...o, id: this.full(l) }));
    const destinations = [...this.desired.destinations].map(([l, o]) => ({ ...o, id: this.full(l) }));
    if (!this.send({ t: "register", sources, destinations })) return false;
    this.stats.registers++; this.registered = true;
    for (const k of ["sources", "destinations"]) this.sent[k] = new Map([...this.desired[k]].map(([l, o]) => [l, JSON.stringify(o)]));
    return true;
  }
  /** desired: { sources?: Map<local, obj>, destinations?: Map<local, obj> } — a key left out keeps its current set. */
  sync({ sources, destinations } = {}) {
    if (sources) this.desired.sources = sources;
    if (destinations) this.desired.destinations = destinations;
    if (this.state !== "connected" || !this.ws || !this.node) return;
    if (!this.registered) return this.register();
    // a new object → full re-register (replace, not merge: §0)
    if (["sources", "destinations"].some((k) => [...this.desired[k].keys()].some((l) => !this.sent[k].has(l)))) return this.register();
    const gone = ["sources", "destinations"].flatMap((k) => [...this.sent[k].keys()].filter((l) => !this.desired[k].has(l)).map((l) => [k, l]));
    if (gone.length && this.send({ t: "remove", ids: gone.map(([, l]) => this.full(l)) })) for (const [k, l] of gone) this.sent[k].delete(l);
    for (const [k, field] of [["sources", "source"], ["destinations", "destination"]]) {
      for (const [l, o] of this.desired[k]) {
        const json = JSON.stringify(o); if (this.sent[k].get(l) === json) continue;
        const before = JSON.parse(this.sent[k].get(l));
        const patch = { id: this.full(l) };
        for (const key of new Set([...Object.keys(before), ...Object.keys(o)])) if (!same(before[key], o[key])) patch[key] = o[key] ?? null;
        if (this.send({ t: "update", [field]: patch })) { this.sent[k].set(l, json); this.stats.updates++; }
      }
    }
  }

  // ── tally report (§10) ──
  /** Sources this client shows on its own live outputs (display tally). Sent now and on every welcome. */
  setDisplay(ids) { this.tallyDesired = { program: [], preview: [], display: [...ids].sort() }; this.sendTally(false); }
  /** A full tally report: { program: [ids], preview: [ids], display: [ids] } (a switcher reports programme/preview). */
  reportTally({ program = [], preview = [], display = [] } = {}) { this.tallyDesired = { program: [...program], preview: [...preview], display: [...display] }; this.sendTally(false); }
  sendTally(force) {
    if (!this.tallyDesired || !this.node || this.state !== "connected") return false;
    const json = JSON.stringify(this.tallyDesired);
    if (!force && json === this.tallySent) return false;
    if (this.send({ t: "tally", ...this.tallyDesired })) { this.tallySent = json; return true; }
    return false;
  }
  /** Tell crosspointd how a proposal ended on our side (§10): declined | expired | taken | released. */
  reportProposal(id, status, text) { return this.send({ t: "proposal", id, status, ...(text ? { text: String(text).slice(0, 200) } : {}) }); }

  event(level, text, ref) { return this.send({ t: "event", level, text: String(text).slice(0, 300), ...(ref ? { ref } : {}) }); }
}

/** An adapter that owns DESTINATIONS only (adapters/audio): sync(Map<local, destination>). */
export class DestinationClient extends XpClient {
  constructor(opts = {}) { super({ kind: "audio", ...opts }); }
  sync(desired) { return super.sync(desired instanceof Map ? { destinations: desired } : desired); }
}

/**
 * An audio HOST (docs/control-plane.md §13): owns destinations AND sources made from operator device definitions, reports
 * its device inventory (`devices.inventory`, re-sent after every welcome and whenever it changes) and takes the
 * `define` / `undefine` commands (onDeviceCommand → ack). Keeps the liveness of every source on the node (`sourceLive`),
 * so an output can go silent when the source it plays stops being live (mute-on-no-route).
 */
export class AudioHostClient extends DestinationClient {
  constructor({ onDeviceCommand = async () => ({ ok: false, error: "definitions are off on this host" }), ...opts } = {}) {
    super(opts);
    this.onDeviceCommand = onDeviceCommand;
    this.inventory = null;           // the last devices.inventory body
    this.inventorySent = null;
    this.sourceLive = new Map();     // source id → live (every source on the node)
  }
  setInventory(body) { this.inventory = body; this.sendInventory(false); }
  sendInventory(force) {
    if (!this.inventory || !this.node || this.state !== "connected" || this.unsupported.has("devices")) return false;
    const j = JSON.stringify(this.inventory);
    if (!force && j === this.inventorySent) return false;
    if (this.send({ t: "devices.inventory", ...this.inventory })) { this.inventorySent = j; return true; }
    return false;
  }
  afterWelcome(f) { super.afterWelcome(f); this.inventorySent = null; this.sendInventory(true); }
  applyState(st, full = false) {
    if (full) this.sourceLive.clear();
    let ch = false;
    for (const s of st.sources || []) if (s?.id) { const v = !!s.live; if (this.sourceLive.get(s.id) !== v) { this.sourceLive.set(s.id, v); ch = true; } }
    for (const id of st.removed || []) if (this.sourceLive.delete(id)) ch = true;
    super.applyState(st, full);
    if (ch || full) this.emit("sources");
  }
  async handleCommand(f) {
    if (f.action !== "define" && f.action !== "undefine") return super.handleCommand(f);
    this.stats.commands++;
    let body;
    try { body = await this.onDeviceCommand({ id: f.id, action: f.action, key: String(f.key ?? ""), definition: f.definition ?? null, changed: Array.isArray(f.changed) ? f.changed : [], restart: !!f.restart, force: !!f.force, by: f.by || "?" }); }
    catch (e) { body = { ok: false, error: e.message || String(e) }; }
    this.ack(f.id, body);
  }
}

/** A processing-block EXECUTOR (docs/control-plane.md §11): blocks.register / blocks.update, commands on blocks. */
export class ProcessorClient extends XpClient {
  constructor({ registration = () => ({ blocks: [] }), ...opts } = {}) {
    super({ kind: "processor", ...opts });
    this.registration = registration;
  }
  register() {
    if (this.unsupported.has("blocks")) return false;
    if (!this.send({ t: "blocks.register", ...this.registration() })) return false;
    this.stats.registers++; this.registered = true; return true;
  }
  update(block) { if (this.unsupported.has("blocks")) return false; return this.send({ t: "blocks.update", block }); }
  // block ids on the wire are `<node>/<local>`; ours are local (an id without our prefix passes through)
  local(id) { const p = this.node + "/"; return typeof id === "string" && id.startsWith(p) ? id.slice(p.length) : id; }
  async handleCommand(f) {
    this.stats.commands++;
    let body;
    try {
      body = await this.onCommand({ id: f.id, action: f.action, block: this.local(f.block), port: f.port ?? null, source: f.source ?? null,
        config: f.config ?? null, changed: Array.isArray(f.changed) ? f.changed : [], recreate: !!f.recreate, force: !!f.force, by: f.by || "?",
        type: f.type ?? null, media: f.media ?? null, label: f.label ?? null });
    } catch (e) { body = { ok: false, error: e.message || String(e) }; }
    this.ack(f.id, body);
  }
}
