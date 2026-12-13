// Studio time (docs/studio-time.md). Time-of-day timecode at 25 fps, UTC inside, with a local-time display for
// Europe/London, and a "studio now" that any adapter or client can read, corrected for clock skew to the studio's time
// reference node (flowgraph `timeReference`, MEDIAPC today).
//
// THIS FILE IS SHARED: lib/timecode.mjs and server/src/timecode.mjs must stay byte-identical (crosspointd is packaged
// on its own and cannot import the lib). lib/test/timecode.test.mjs fails if they differ.
//
// Why an anchor and not a stream of frames: the reference node publishes `studio.timecode@1` about once a second —
// { utcMs, fps, node, … } — and every reader derives HH:MM:SS:FF locally from its own clock plus the measured offset to
// the reference. 25 frame messages a second to every subscriber and every peer would cost bandwidth and CPU on the
// studio PCs and still arrive with network jitter far bigger than one frame (40 ms); an anchor plus a measured offset is
// as accurate as the offset measurement and costs one small event a second.
//
// Accuracy (honest): the reference itself is only as good as its own clock (MEDIAPC: Windows Time, about ±0.1 s, a 9 h
// poll), and an offset measured over the control link is good to about half the link's RTT. That is fine for logs,
// stamps and clip alignment; it is NOT genlock or frame-accurate sync between machines.

export const FPS = 25;
export const STUDIO_TZ = "Europe/London";
const DAY = 86400000;
const p2 = (n) => String(n).padStart(2, "0");

// ── time zones ─────────────────────────────────────────────────────────────────────────────────
// Europe/London by rule (UK/EU since 1996): BST (UTC+1) from 01:00 UTC on the last Sunday of March to 01:00 UTC on the
// last Sunday of October; GMT otherwise. No Intl/ICU needed, so a trimmed Node build or an old browser gets it right.
export function lastSundayAt0100Utc(year, month /* 0-based */) {
  const last = new Date(Date.UTC(year, month + 1, 0));            // last day of the month
  return Date.UTC(year, month, last.getUTCDate() - last.getUTCDay(), 1, 0, 0, 0);
}
export function londonOffsetMin(ms) {
  const y = new Date(ms).getUTCFullYear();
  return ms >= lastSundayAt0100Utc(y, 2) && ms < lastSundayAt0100Utc(y, 9) ? 60 : 0;
}
// the next London change after ms: { at, offsetMin (after), abbr }
export function nextLondonChange(ms) {
  const y = new Date(ms).getUTCFullYear();
  for (const at of [lastSundayAt0100Utc(y, 2), lastSundayAt0100Utc(y, 9), lastSundayAt0100Utc(y + 1, 2)]) {
    if (at > ms) { const off = londonOffsetMin(at); return { at, offsetMin: off, abbr: off ? "BST" : "GMT" }; }
  }
  return null;
}
// any other IANA zone through Intl (when the runtime has it)
function intlOffsetMin(ms, tz) {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(ms));
    const g = (t) => Number(parts.find((x) => x.type === t)?.value);
    const asUtc = Date.UTC(g("year"), g("month") - 1, g("day"), g("hour") % 24, g("minute"), g("second"));
    return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60000);
  } catch { return null; }
}
export function tzOffsetMin(ms, tz = STUDIO_TZ) {
  if (!tz || tz === "UTC" || tz === "Etc/UTC") return 0;
  if (tz === "Europe/London") return londonOffsetMin(ms);
  const o = intlOffsetMin(ms, tz);
  return o === null ? 0 : o;
}
export function tzAbbr(tz, offsetMin) {
  if (tz === "Europe/London") return offsetMin ? "BST" : "GMT";
  if (!tz || tz === "UTC" || tz === "Etc/UTC") return "UTC";
  const s = offsetMin < 0 ? "-" : "+", a = Math.abs(offsetMin);
  return `UTC${s}${p2(Math.floor(a / 60))}:${p2(a % 60)}`;
}

// ── timecode ───────────────────────────────────────────────────────────────────────────────────
// HH:MM:SS:FF of the time of day in `ms` (any epoch ms; the day wraps). Frames are whole frames since the second began.
export function tcOfDay(ms, fps = FPS) {
  const t = ((Math.floor(ms) % DAY) + DAY) % DAY;
  const s = Math.floor(t / 1000), f = Math.floor(((t % 1000) * fps) / 1000);
  return `${p2(Math.floor(s / 3600))}:${p2(Math.floor(s / 60) % 60)}:${p2(s % 60)}:${p2(f)}`;
}
export function tcToMsOfDay(tc, fps = FPS) {
  const m = /^(\d{2}):(\d{2}):(\d{2})[:;.](\d{2})$/.exec(String(tc || ""));
  if (!m) return null;
  const [h, mi, s, f] = m.slice(1).map(Number);
  if (h > 23 || mi > 59 || s > 59 || f >= fps) return null;
  return ((h * 60 + mi) * 60 + s) * 1000 + Math.ceil((f * 1000) / fps);
}
const isoDate = (ms) => new Date(ms).toISOString().slice(0, 10);
// Everything a display needs for one instant (studio clock ms): UTC TC and the local (Europe/London) TC with its zone.
// Local time around the autumn change repeats 01:00–02:00: `abbr` (BST / GMT) tells the two apart — always show it.
export function studioTime(ms, { fps = FPS, tz = STUDIO_TZ } = {}) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null;
  const off = tzOffsetMin(ms, tz);
  const local = ms + off * 60000;
  return { ms: Math.round(ms), fps, utc: { tc: tcOfDay(ms, fps), date: isoDate(ms) },
    local: { tz, tc: tcOfDay(local, fps), date: isoDate(local), offsetMin: off, abbr: tzAbbr(tz, off), dst: tz === "Europe/London" ? off !== 0 : null } };
}

// The value published on `studio.timecode@1` by the time reference node, about once a second (an ANCHOR, not frames).
export function makeAnchor({ utcMs, node, fps = FPS, tz = STUDIO_TZ, clock = null, seq = null }) {
  const st = studioTime(utcMs, { fps, tz });
  const nx = tz === "Europe/London" ? nextLondonChange(utcMs) : null;
  return { v: 1, utcMs: Math.round(utcMs), fps, node, tc: st.utc.tc, date: st.utc.date,
    local: { ...st.local, ...(nx ? { nextChange: nx } : {}) },
    clock: clock ? sanitizeClock(clock) : null, ...(seq !== null ? { seq } : {}) };
}
function sanitizeClock(c) {
  const out = {};
  for (const k of ["level", "text", "synced", "source", "stratum", "lastSyncAgeS", "sourceOffsetMs", "refOffsetMs", "platform"]) if (c[k] !== undefined) out[k] = c[k];
  return out;
}

// ── studio now, corrected for skew ─────────────────────────────────────────────────────────────
// studio ms = this process's clock + nodeOffsetMs (its crosspointd's clock − ours; 0 on the same machine) + refOffsetMs
// (the reference's clock − that crosspointd's, measured on the peer link and sent with every data frame / pong).
// With neither known, an anchor gives a fallback (anchor.utcMs − the time it arrived): late by the transit time, so
// `exact: false`.
export class StudioClock {
  constructor({ fps = FPS, tz = STUDIO_TZ, now = () => Date.now() } = {}) {
    this.fps = fps; this.tz = tz; this._now = now;
    this.nodeOffsetMs = 0; this.nodeOffsetKnown = false;
    this.refOffsetMs = null; this.ref = null; this.anchorOffsetMs = null; this.anchor = null;
  }
  /** this process → its crosspointd (node clock − ours), e.g. XpClient.clockOffsetMs(); 0 when on the same machine */
  setNodeOffset(ms) { if (typeof ms === "number" && Number.isFinite(ms)) { this.nodeOffsetMs = ms; this.nodeOffsetKnown = true; } return this; }
  /** reference clock − crosspointd's clock, as crosspointd measured it (null = unknown) */
  setRefOffset(ms, ref = this.ref) { this.refOffsetMs = typeof ms === "number" && Number.isFinite(ms) ? ms : null; if (ref) this.ref = ref; return this; }
  /** a crosspointd frame: `data` (studioTime), `pong` / `welcome` (studio) — whichever carries the offset */
  fromFrame(f) {
    const s = f?.studioTime || f?.studio;
    if (s && "refOffsetMs" in s) this.setRefOffset(s.refOffsetMs, s.ref);
    if (f?.t === "data" && f.value && typeof f.value.utcMs === "number" && f.value.fps) this.fromAnchor(f.value);
    return this;
  }
  /** a studio.timecode@1 value; receivedAt = when it arrived on OUR clock */
  fromAnchor(a, receivedAt = this._now()) {
    if (!a || typeof a.utcMs !== "number") return this;
    this.anchor = a; if (a.fps) this.fps = a.fps; if (a.local?.tz) this.tz = a.local.tz; if (a.node && !this.ref) this.ref = a.node;
    this.anchorOffsetMs = a.utcMs - receivedAt;
    return this;
  }
  offset() {
    if (this.refOffsetMs !== null) return { ms: this.refOffsetMs + this.nodeOffsetMs, exact: true, basis: this.nodeOffsetKnown ? "measured (node + reference)" : "measured (reference; same machine as crosspointd assumed)" };
    if (this.anchorOffsetMs !== null) return { ms: this.anchorOffsetMs, exact: false, basis: "from the last anchor (late by its transit time)" };
    return { ms: this.nodeOffsetMs, exact: false, basis: "offset to the reference unknown — this clock" };
  }
  now() { return this._now() + this.offset().ms; }
  /** { ms, utc:{tc,date}, local:{tc,abbr,…}, exact, basis, ref } */
  read() { const o = this.offset(); const t = studioTime(this._now() + o.ms, { fps: this.fps, tz: this.tz }); return { ...t, exact: o.exact, basis: o.basis, ref: this.ref }; }
  tc() { return tcOfDay(this.now(), this.fps); }
  localTc() { return this.read().local.tc; }
  /** studio time of an event stamped ts on THIS process's clock */
  toStudio(ts) { return typeof ts === "number" ? ts + this.offset().ms : null; }
}
