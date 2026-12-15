// Drone mission planner client + a small store for the map preview/drawing.
// Kept separate from stores/search.ts so it doesn't collide with other work.
import { create } from "zustand";

export type MissionType = "grid" | "crosshatch" | "corridor" | "orbit" | "waypoint";
export interface PlanWarning { level: "info" | "warn" | "danger"; code: string; message: string }
export interface PlanWaypoint { i: number; lon: number; lat: number; height: number; agl: number; ground: number | null; heading: number; gimbal: number; photo: boolean; part?: number; t?: number; batt?: number; rth_reserve?: number }
export interface DataSource { key: string; label: string; provider: string; source: string; status: "ok" | "stale" | "missing" | "fallback" | "operator"; fetched_at?: string | null; age_s?: number | null; detail?: string | null; pib_issued?: string | null }
export interface PlanBlock { code: string; message: string; airspace?: string; type?: string }
export interface PlanLaunch { index: number; lon: number; lat: number; source: string; label: string | null; ground: number | null; drone: number; parts: number[]; rect: [number, number][] | null; max_range_m: number }
export interface DronePlan { index: number; name: string; parts: number[]; launches: number[]; batteries: number; est_total_s: number; altitude_offset_m: number }
export interface PlanPart { index: number; from: number; to: number; waypoints: number; est_time_s: number; sector?: number; drone?: number; launch?: number; takeoff?: [number, number]; takeoff_ground?: number | null; distance_m?: number; battery_used_pct?: number; landing_pct?: number; min_reserve_after_rth_pct?: number; altitude_offset_m?: number; blocked?: boolean }
export interface MissionPlan {
  type: MissionType; name: string;
  params: Record<string, any>;
  camera: { label: string; footprint_w_m: number; footprint_h_m: number; photo_spacing_m: number; line_spacing_m: number };
  takeoff: [number, number];
  obstacles?: { available: boolean; checked: boolean; pending?: boolean; reason?: string; source?: string; licence?: string; clearance_m?: number; raised_waypoints?: number; max_raise_m?: number; max_obstacle_m?: number; los?: { checked: number; blocked: number; worst: { waypoint: number; launch: number; margin_m: number; distance_m: number; blocker: { lat: number; lon: number; height_m: number } | null } | null }; tallest?: { kind: string; max_height_m: number; lat: number; lon: number }[] };
  terrain: { source: string | null; available: boolean; takeoffGroundM?: number; minGroundM?: number; maxGroundM?: number };
  stats: { waypoints: number; photos: number; lines: number; distance_m: number; est_time_s: number; battery_pct: number; batteries: number; area_m2: number | null; max_agl_m: number; max_height_rel_takeoff_m: number; max_range_m: number; launches?: number; drones?: number; single_drone_total_s?: number; multi_drone_total_s?: number; min_rth_reserve_pct?: number };
  waypoints: PlanWaypoint[];
  parts: PlanPart[];
  wind?: { speed_ms: number; gust_ms: number; from_deg: number; height_m?: number | null; source?: string; at?: string | null; provider?: string; station?: string; age_s?: number; note?: string; fallback_reason?: string } | null;
  launches?: PlanLaunch[];
  drones?: DronePlan[];
  blocks?: PlanBlock[];
  data_sources?: DataSource[];
  notams?: { id: string; location: string; q_code: string; level: string; text: string }[];
  blocked?: boolean;
  airspace_source?: Record<string, string> | null;
  poi: { lon: number; lat: number } | null;
  airspace?: { name: string; type?: string; class?: string }[];
  warnings: PlanWarning[];
}
export interface SavedMission { id: string; name: string; type: MissionType; zone_id: string | null; status: string; created_at: string; created_by: string | null; stats: MissionPlan["stats"]; warnings: PlanWarning[]; path: [number, number][] }

export interface PlanRequest {
  operation_id?: string;
  type: MissionType;
  zone_id?: string;
  polygon?: GeoJSON.Polygon;
  line?: GeoJSON.LineString;
  center?: [number, number];
  points?: [number, number, number?][];
  params: Record<string, any>;
}

const BASE = "/api/search/drone";
async function j<T>(path: string, opts?: RequestInit): Promise<T> {
  const r = await fetch(BASE + path, { credentials: "include", headers: { "Content-Type": "application/json" }, ...opts });
  if (!r.ok) { let m = r.statusText; try { m = (await r.json()).error || m; } catch {} throw new Error(m); }
  return r.json();
}

export const droneApi = {
  plan: (req: PlanRequest) => j<{ plan: MissionPlan }>("/plan", { method: "POST", body: JSON.stringify(req) }),
  list: (opId: string) => j<{ missions: SavedMission[] }>("/operations/" + opId + "/missions"),
  save: (opId: string, req: PlanRequest) => j<{ mission: any }>("/operations/" + opId + "/missions", { method: "POST", body: JSON.stringify(req) }),
  get: (id: string) => j<{ mission: { plan: MissionPlan } & SavedMission }>("/missions/" + id),
  remove: (id: string) => j<{ ok: boolean }>("/missions/" + id, { method: "DELETE" }),
  setStatus: (id: string, status: string) => j<{ mission: any }>("/missions/" + id, { method: "PATCH", body: JSON.stringify({ status }) }),
  exportUrl: (id: string, fmt: string, part?: number, extra?: Record<string, string>) => BASE + "/missions/" + id + "/export/" + fmt + "?" + new URLSearchParams({ ...(part != null ? { part: String(part) } : {}), ...(extra || {}) }).toString(),
  async downloadUnsaved(req: PlanRequest, fmt: string, part?: number, extra?: { drone?: number; override_reason?: string }) {
    const q = new URLSearchParams({ ...(part != null ? { part: String(part) } : {}), ...(extra?.drone != null ? { drone: String(extra.drone) } : {}) }).toString();
    const body = extra?.override_reason ? { ...req, override_reason: extra.override_reason } : req;
    const r = await fetch(BASE + "/export/" + fmt + (q ? "?" + q : ""), { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!r.ok) { let m = r.statusText; try { m = (await r.json()).error || m; } catch {} throw new Error(m); }
    const blob = await r.blob();
    const cd = r.headers.get("Content-Disposition") || "";
    const name = /filename="([^"]+)"/.exec(cd)?.[1] || "mission." + (fmt === "kmz-drone" ? "zip" : fmt);
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  },
};

export type DrawMode = null | "polygon" | "line" | "point" | "waypoints" | "takeoff";
interface DroneMissionState {
  preview: MissionPlan | null;
  drawMode: DrawMode;
  drawn: [number, number][]; // lon,lat
  takeoff: [number, number] | null;
  saved: SavedMission[];
  showSaved: boolean;
  setPreview: (p: MissionPlan | null) => void;
  setDrawMode: (m: DrawMode) => void;
  addPoint: (lonlat: [number, number]) => void;
  clearDrawn: () => void;
  setTakeoff: (t: [number, number] | null) => void;
  setSaved: (s: SavedMission[]) => void;
  setShowSaved: (v: boolean) => void;
  takeoffs: Record<string, [number, number]>; // operator-moved launch sites by sector
  setLaunch: (sector: number, lonlat: [number, number]) => void;
  clearTakeoffs: () => void;
  replanTick: number;
  playT: number | null;
  setPlayT: (t: number | null) => void;
  showSwath: boolean;
  setShowSwath: (v: boolean) => void;
}
export const useDroneMissionStore = create<DroneMissionState>((set) => ({
  preview: null, drawMode: null, drawn: [], takeoff: null, saved: [], showSaved: true,
  setPreview: (preview) => set({ preview }),
  setDrawMode: (drawMode) => set({ drawMode }),
  addPoint: (p) => set((s) => {
    if (s.drawMode === "takeoff") return { takeoff: p, drawMode: null };
    if (s.drawMode === "point") return { drawn: [p], drawMode: null };
    return { drawn: [...s.drawn, p] };
  }),
  clearDrawn: () => set({ drawn: [], preview: null, takeoffs: {} }),
  setTakeoff: (takeoff) => set({ takeoff }),
  setSaved: (saved) => set({ saved }),
  setShowSaved: (showSaved) => set({ showSaved }),
  takeoffs: {}, replanTick: 0, playT: null, showSwath: true,
  setLaunch: (sector, lonlat) => set((s) => ({ takeoffs: { ...s.takeoffs, [String(sector)]: lonlat }, replanTick: s.replanTick + 1 })),
  clearTakeoffs: () => set((s) => ({ takeoffs: {}, replanTick: s.replanTick + 1 })),
  setPlayT: (playT) => set({ playT }),
  setShowSwath: (showSwath) => set({ showSwath }),
}));

export function fmtDuration(s: number) { const m = Math.floor(s / 60), r = Math.round(s % 60); return m + "m " + String(r).padStart(2, "0") + "s"; }

// ── safety / multi-launch / multi-drone / playback helpers ──
const PART_COLOURS = ["#00d4ff", "#f59e0b", "#a3e635", "#f472b6", "#c084fc", "#34d399", "#fb923c", "#60a5fa", "#facc15", "#e879f9"];
export function partColour(i: number) { return PART_COLOURS[((i % PART_COLOURS.length) + PART_COLOURS.length) % PART_COLOURS.length]; }

// Each drone's timeline: its parts back to back with a battery swap between.
function droneSchedule(plan: MissionPlan) {
  const swap = Number(plan.params?.battery_swap_s ?? 180);
  const drones = plan.drones?.length ? plan.drones : [{ index: 0, name: "Drone", parts: plan.parts.map((p) => p.index) } as DronePlan];
  return drones.map((d) => {
    let t0 = 0;
    const segs = d.parts.map((pi) => { const p = plan.parts[pi]; const s = { part: pi, start: t0, end: t0 + (p?.est_time_s || 0) }; t0 = s.end + swap; return s; });
    return { drone: d.index, name: d.name, segs, end: segs.length ? segs[segs.length - 1].end : 0 };
  });
}
export function timelineLength(plan: MissionPlan) { return Math.max(0, ...droneSchedule(plan).map((d) => d.end)); }
export function dronePositions(plan: MissionPlan, t: number) {
  const out: { drone: number; name: string; part: number; lon: number; lat: number; batt: number; state: string }[] = [];
  for (const d of droneSchedule(plan)) {
    if (!d.segs.length) continue;
    let seg = d.segs.find((s) => t >= s.start && t <= s.end);
    let state = "flying";
    if (!seg) { const prev = [...d.segs].reverse().find((s) => s.end < t); seg = prev || d.segs[0]; state = prev ? (prev === d.segs[d.segs.length - 1] ? "finished" : "battery swap") : "waiting"; }
    const p = plan.parts[seg.part]; if (!p) continue;
    const wps = plan.waypoints.slice(p.from, p.to + 1);
    const lt = state === "flying" ? t - seg.start : state === "waiting" ? 0 : p.est_time_s;
    const home = p.takeoff || plan.takeoff;
    let lon = home[0], lat = home[1], batt = 100;
    if (state !== "flying" && state !== "waiting") { batt = p.landing_pct ?? 100 - (p.battery_used_pct ?? 0); }
    else if (wps.length) {
      const first = wps[0], lastW = wps[wps.length - 1];
      if (first.t != null && lt < first.t) { const f = lt / Math.max(1, first.t); lon = home[0] + (first.lon - home[0]) * f; lat = home[1] + (first.lat - home[1]) * f; batt = 100 - (100 - (first.batt ?? 100)) * f; }
      else if (lastW.t != null && lt > lastW.t) { const f = Math.min(1, (lt - lastW.t) / Math.max(1, p.est_time_s - lastW.t)); lon = lastW.lon + (home[0] - lastW.lon) * f; lat = lastW.lat + (home[1] - lastW.lat) * f; const land = p.landing_pct ?? lastW.batt ?? 0; batt = (lastW.batt ?? 100) + (land - (lastW.batt ?? 100)) * f; state = "returning home"; }
      else {
        let k = 0; while (k + 1 < wps.length && (wps[k + 1].t ?? 0) < lt) k++;
        const a = wps[k], b = wps[Math.min(k + 1, wps.length - 1)];
        const f = b === a || b.t == null || a.t == null ? 0 : (lt - a.t) / Math.max(0.001, b.t - a.t);
        lon = a.lon + (b.lon - a.lon) * f; lat = a.lat + (b.lat - a.lat) * f; batt = (a.batt ?? 100) + ((b.batt ?? 100) - (a.batt ?? 100)) * f;
      }
    }
    out.push({ drone: d.drone, name: d.name, part: seg.part, lon, lat, batt, state });
  }
  return out;
}

export function fmtAge(s: number | null | undefined) { if (s == null) return "age unknown"; if (s < 90) return Math.round(s) + " s old"; if (s < 5400) return Math.round(s / 60) + " min old"; if (s < 172800) return (s / 3600).toFixed(1) + " h old"; return Math.round(s / 86400) + " days old"; }
