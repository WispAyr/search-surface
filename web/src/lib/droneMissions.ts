// Drone mission planner client + a small store for the map preview/drawing.
// Kept separate from stores/search.ts so it doesn't collide with other work.
import { create } from "zustand";

export type MissionType = "grid" | "crosshatch" | "corridor" | "orbit" | "waypoint";
export interface PlanWarning { level: "info" | "warn" | "danger"; code: string; message: string }
export interface PlanWaypoint { i: number; lon: number; lat: number; height: number; agl: number; ground: number | null; heading: number; gimbal: number; photo: boolean }
export interface MissionPlan {
  type: MissionType; name: string;
  params: Record<string, any>;
  camera: { label: string; footprint_w_m: number; footprint_h_m: number; photo_spacing_m: number; line_spacing_m: number };
  takeoff: [number, number];
  terrain: { source: string | null; available: boolean; takeoffGroundM?: number; minGroundM?: number; maxGroundM?: number };
  stats: { waypoints: number; photos: number; lines: number; distance_m: number; est_time_s: number; battery_pct: number; batteries: number; area_m2: number | null; max_agl_m: number; max_height_rel_takeoff_m: number; max_range_m: number };
  waypoints: PlanWaypoint[];
  parts: { index: number; from: number; to: number; waypoints: number; est_time_s: number }[];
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
  exportUrl: (id: string, fmt: string, part?: number) => BASE + "/missions/" + id + "/export/" + fmt + (part != null ? "?part=" + part : ""),
  async downloadUnsaved(req: PlanRequest, fmt: string, part?: number) {
    const r = await fetch(BASE + "/export/" + fmt + (part != null ? "?part=" + part : ""), { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify(req) });
    if (!r.ok) { let m = r.statusText; try { m = (await r.json()).error || m; } catch {} throw new Error(m); }
    const blob = await r.blob();
    const cd = r.headers.get("Content-Disposition") || "";
    const name = /filename="([^"]+)"/.exec(cd)?.[1] || "mission." + fmt;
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
  clearDrawn: () => set({ drawn: [], preview: null }),
  setTakeoff: (takeoff) => set({ takeoff }),
  setSaved: (saved) => set({ saved }),
  setShowSaved: (showSaved) => set({ showSaved }),
}));

export function fmtDuration(s: number) { const m = Math.floor(s / 60), r = Math.round(s % 60); return m + "m " + String(r).padStart(2, "0") + "s"; }
