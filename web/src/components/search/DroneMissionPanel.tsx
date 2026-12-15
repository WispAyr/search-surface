"use client";
// Drone mission planner tab: build a DJI Fly (Air 3S) mission from a zone,
// a drawn area/line or a point; preview on the map; export KMZ / Litchi / KML / GPX.
import { useEffect, useMemo, useState } from "react";
import { Plane, Download, Trash2, Loader2, AlertTriangle, Info, Save, MousePointer2, X } from "lucide-react";
import type { SearchOperation } from "@/types/search";
import { droneApi, useDroneMissionStore, fmtDuration, partColour, type MissionType, type PlanRequest } from "@/lib/droneMissions";
import { useDroneFleetStore } from "@/lib/droneFleet";
import { DroneBlocks, DroneSplitSummary, DronePlayback, DroneDataSources } from "./DroneMissionSafety";

const TYPES: { id: MissionType; label: string; desc: string; needs: "area" | "line" | "point" | "points" }[] = [
  { id: "grid", label: "Mapping grid", desc: "Lawnmower over an area — orthomosaic / systematic search", needs: "area" },
  { id: "crosshatch", label: "Crosshatch", desc: "Double grid — 3D model / thorough coverage", needs: "area" },
  { id: "corridor", label: "Corridor", desc: "Passes along a river, path or road", needs: "line" },
  { id: "orbit", label: "Orbit / POI", desc: "Circle a point, camera on the centre", needs: "point" },
  { id: "waypoint", label: "Waypoints", desc: "Click your own route", needs: "points" },
];

export function DroneMissionPanel({ operation }: { operation: SearchOperation }) {
  const st = useDroneMissionStore();
  const [type, setType] = useState<MissionType>("grid");
  const [source, setSource] = useState<"zone" | "draw">("zone");
  const [zoneId, setZoneId] = useState<string>("");
  const [name, setName] = useState("Drone search");
  const [p, setP] = useState({ altitude_agl_m: 60, gsd_cm: "", front_overlap: 75, side_overlap: 65, speed_ms: 7, gimbal_pitch: -90, capture: "photo", terrain_follow: true, angle_deg: "", corridor_width_m: 60, orbit_radius_m: 50, orbit_points: 24, camera: "air3s-wide", finish_action: "goHome", drones: 1, multi_launch: "auto", altitude_stagger_m: 10, vlos_m: 500, wind_override: false, wind_speed_ms: 5, wind_gust_ms: 8, wind_from_deg: 240 });
  const [overrideReason, setOverrideReason] = useState("");
  const assignments = useDroneFleetStore((s) => s.assignments);
  const [useAssigned, setUseAssigned] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const def = TYPES.find((t) => t.id === type)!;
  const zones = operation.zones || [];

  const refreshSaved = () => droneApi.list(operation.id).then((r) => st.setSaved(r.missions)).catch(() => {});
  useEffect(() => { refreshSaved(); return () => { st.setPreview(null); st.setDrawMode(null); }; /* eslint-disable-next-line */ }, [operation.id]);

  const request = (): PlanRequest | null => {
    const params: Record<string, any> = { ...p, name };
    if (p.gsd_cm === "") delete params.gsd_cm; else { params.gsd_cm = Number(p.gsd_cm); delete params.altitude_agl_m; }
    if (p.angle_deg === "") delete params.angle_deg; else params.angle_deg = Number(p.angle_deg);
    if (type === "orbit" && p.gimbal_pitch === -90) delete params.gimbal_pitch; // auto-aim at centre
    if (st.takeoff) params.takeoff = st.takeoff;
    delete params.wind_override; delete params.wind_speed_ms; delete params.wind_gust_ms; delete params.wind_from_deg;
    if (p.wind_override) params.wind = { speed_ms: Number(p.wind_speed_ms), gust_ms: Number(p.wind_gust_ms), from_deg: Number(p.wind_from_deg), source: "operator" };
    const active = assignments.filter((a) => a.active);
    params.drones = useAssigned && active.length ? active.map((a) => a.slot_name || a.slot_slug) : Math.max(1, Number(p.drones) || 1);
    params.multi_launch = p.multi_launch === "auto" ? "auto" : p.multi_launch === "on";
    if (Object.keys(st.takeoffs).length) params.takeoffs = st.takeoffs;
    const req: PlanRequest = { operation_id: operation.id, type, params };
    const d = st.drawn;
    if (source === "zone" && (def.needs === "area" || def.needs === "line")) {
      if (!zoneId) { setErr("Pick a zone"); return null; }
      req.zone_id = zoneId;
    } else if (def.needs === "area") {
      if (d.length < 3) { setErr("Click at least 3 points on the map"); return null; }
      req.polygon = { type: "Polygon", coordinates: [[...d, d[0]]] };
    } else if (def.needs === "line") {
      if (d.length < 2) { setErr("Click at least 2 points along the line"); return null; }
      req.line = { type: "LineString", coordinates: d };
    } else if (def.needs === "point") {
      const c = d[0] || (operation.datum_lon != null && operation.datum_lat != null ? [operation.datum_lon, operation.datum_lat] as [number, number] : null);
      if (!c) { setErr("Click the orbit centre on the map"); return null; }
      req.center = c;
    } else {
      if (d.length < 1) { setErr("Click waypoints on the map"); return null; }
      req.points = d.map((x) => [x[0], x[1]]);
    }
    return req;
  };

  const run = async (fn: (r: PlanRequest) => Promise<any>) => {
    setErr(null);
    const req = request(); if (!req) return;
    setBusy(true);
    try { await fn(req); } catch (e: any) { setErr(e.message || String(e)); } finally { setBusy(false); }
  };
  const preview = () => run(async (r) => st.setPreview((await droneApi.plan(r)).plan));
  // A dragged launch marker re-plans with the operator's site.
  useEffect(() => { if (st.replanTick > 0 && st.preview) preview(); /* eslint-disable-next-line */ }, [st.replanTick]);
  const exportExtra = () => (st.preview?.blocked ? { override_reason: overrideReason.trim() } : {});
  const exportLocked = !!st.preview?.blocked && overrideReason.trim().length < 10;
  const save = () => run(async (r) => { await droneApi.save(operation.id, r); await refreshSaved(); });

  const startDraw = () => {
    st.clearDrawn();
    st.setDrawMode(def.needs === "area" ? "polygon" : def.needs === "line" ? "line" : def.needs === "point" ? "point" : "waypoints");
  };
  const plan = st.preview;
  const set = (k: string, v: any) => setP((s) => ({ ...s, [k]: v }));
  const num = (k: keyof typeof p, label: string, step = 1, suffix = "") => (
    <label className="flex flex-col gap-0.5 text-[11px] text-fg-4">
      {label}
      <input type="number" step={step} value={p[k] as any} onChange={(e) => set(k, e.target.value === "" ? "" : Number(e.target.value))}
        className="bg-surface-800 border border-surface-600 rounded px-2 py-1 text-xs text-fg-1" />
      {suffix && <span className="text-[10px] text-fg-4">{suffix}</span>}
    </label>
  );
  const sortedWarnings = useMemo(() => (plan?.warnings || []).slice().sort((a, b) => ["danger", "warn", "info"].indexOf(a.level) - ["danger", "warn", "info"].indexOf(b.level)), [plan]);

  return (
    <div className="p-3 space-y-3 text-xs">
      <div className="flex items-center gap-2 text-fg-2 font-semibold"><Plane size={14} /> Drone mission planner <span className="text-fg-4 font-normal">· DJI Air 3S / RC 2</span></div>

      <div className="grid grid-cols-2 gap-1.5">
        {TYPES.map((t) => (
          <button key={t.id} onClick={() => { setType(t.id); st.setPreview(null); }} title={t.desc}
            className={"text-left px-2 py-1.5 rounded border " + (type === t.id ? "border-accent bg-accent/10 text-fg-1" : "border-surface-600 text-fg-3 hover:border-surface-500")}>
            <div className="font-medium">{t.label}</div><div className="text-[10px] text-fg-4 leading-tight">{t.desc}</div>
          </button>
        ))}
      </div>

      {(def.needs === "area" || def.needs === "line") && (
        <div className="flex gap-1.5">
          {(["zone", "draw"] as const).map((s) => (
            <button key={s} onClick={() => setSource(s)} className={"flex-1 px-2 py-1 rounded border " + (source === s ? "border-accent text-fg-1" : "border-surface-600 text-fg-4")}>{s === "zone" ? "Use a search zone" : "Draw on map"}</button>
          ))}
        </div>
      )}
      {source === "zone" && (def.needs === "area" || def.needs === "line") ? (
        <select value={zoneId} onChange={(e) => setZoneId(e.target.value)} className="w-full bg-surface-800 border border-surface-600 rounded px-2 py-1">
          <option value="">— pick a zone —</option>
          {zones.map((z) => <option key={z.id} value={z.id}>{z.name} ({z.status})</option>)}
        </select>
      ) : (
        <div className="flex items-center gap-1.5">
          <button onClick={startDraw} className={"flex items-center gap-1 px-2 py-1 rounded border " + (st.drawMode && st.drawMode !== "takeoff" ? "border-amber-400 text-amber-300" : "border-surface-600 text-fg-2")}>
            <MousePointer2 size={12} /> {st.drawMode && st.drawMode !== "takeoff" ? "Click on the map…" : def.needs === "point" ? "Pick centre" : "Draw"}
          </button>
          {st.drawMode && <button onClick={() => st.setDrawMode(null)} className="px-2 py-1 rounded border border-surface-600 text-fg-3">Done</button>}
          <span className="text-fg-4">{st.drawn.length} pts</span>
          {st.drawn.length > 0 && <button onClick={() => st.clearDrawn()} className="text-fg-4 hover:text-fg-1"><X size={12} /></button>}
        </div>
      )}
      <div className="flex items-center gap-1.5 text-fg-4">
        <button onClick={() => st.setDrawMode("takeoff")} className="px-2 py-1 rounded border border-surface-600 text-fg-2">{st.takeoff ? "Move take-off" : "Set take-off point"}</button>
        <span className="text-[10px]">{st.takeoff ? st.takeoff[1].toFixed(5) + ", " + st.takeoff[0].toFixed(5) : "defaults to first waypoint"}</span>
      </div>

      <div className="grid grid-cols-3 gap-2">
        {num("altitude_agl_m", "Height AGL (m)", 1)}
        {num("gsd_cm", "or GSD (cm/px)", 0.1)}
        {num("speed_ms", "Speed (m/s)", 0.5)}
        {(type === "grid" || type === "crosshatch" || type === "corridor") && <>{num("front_overlap", "Front overlap %")}{num("side_overlap", "Side overlap %")}</>}
        {(type === "grid" || type === "crosshatch") && num("angle_deg", "Line bearing (°)", 1, "blank = auto")}
        {type === "corridor" && num("corridor_width_m", "Corridor width (m)")}
        {type === "orbit" && <>{num("orbit_radius_m", "Radius (m)")}{num("orbit_points", "Points")}</>}
        {num("gimbal_pitch", "Gimbal pitch (°)", 1, type === "orbit" ? "-90 = auto-aim" : "")}
        <label className="flex flex-col gap-0.5 text-[11px] text-fg-4">Capture
          <select value={p.capture} onChange={(e) => set("capture", e.target.value)} className="bg-surface-800 border border-surface-600 rounded px-2 py-1 text-xs text-fg-1">
            <option value="photo">Photos at points</option><option value="video">Record video</option><option value="none">None</option>
          </select>
        </label>
        <label className="flex flex-col gap-0.5 text-[11px] text-fg-4">Camera
          <select value={p.camera} onChange={(e) => set("camera", e.target.value)} className="bg-surface-800 border border-surface-600 rounded px-2 py-1 text-xs text-fg-1">
            <option value="air3s-wide">1" wide, 12 MP</option><option value="air3s-wide-50mp">1" wide, 50 MP</option><option value="air3s-tele">70 mm tele</option>
          </select>
        </label>
        <label className="flex flex-col gap-0.5 text-[11px] text-fg-4">On finish
          <select value={p.finish_action} onChange={(e) => set("finish_action", e.target.value)} className="bg-surface-800 border border-surface-600 rounded px-2 py-1 text-xs text-fg-1">
            <option value="goHome">Return home</option><option value="noAction">Hover</option><option value="autoLand">Land</option>
          </select>
        </label>
      </div>
      {(type === "grid" || type === "crosshatch") && (
        <div className="grid grid-cols-3 gap-2">
          {num("drones", "Drones", 1)}
          <label className="flex flex-col gap-0.5 text-[11px] text-fg-4">Launch sites
            <select value={p.multi_launch} onChange={(e) => set("multi_launch", e.target.value)} className="bg-surface-800 border border-surface-600 rounded px-2 py-1 text-xs text-fg-1">
              <option value="auto">Auto (split if large)</option><option value="on">Always suggest</option><option value="off">One take-off</option>
            </select>
          </label>
          {num("altitude_stagger_m", "Height stagger (m)", 1, "per extra drone")}
          {assignments.some((a) => a.active) && <label className="col-span-3 flex items-center gap-2 text-fg-3"><input type="checkbox" checked={useAssigned} onChange={(e) => setUseAssigned(e.target.checked)} /> Use the {assignments.filter((a) => a.active).length} drone(s) assigned to this operation</label>}
          {Object.keys(st.takeoffs).length > 0 && <button onClick={() => st.clearTakeoffs()} className="col-span-3 text-left text-[10px] text-sky-300">Reset {Object.keys(st.takeoffs).length} moved launch site(s) to suggestions</button>}
        </div>
      )}
      <label className="flex items-center gap-2 text-fg-3"><input type="checkbox" checked={p.wind_override} onChange={(e) => set("wind_override", e.target.checked)} /> Enter wind by hand (otherwise the live forecast at flight height)</label>
      {p.wind_override && <div className="grid grid-cols-3 gap-2">{num("wind_speed_ms", "Wind (m/s)", 0.5)}{num("wind_gust_ms", "Gust (m/s)", 0.5)}{num("wind_from_deg", "From (°)", 5)}</div>}
      <label className="flex items-center gap-2 text-fg-3"><input type="checkbox" checked={p.terrain_follow} onChange={(e) => set("terrain_follow", e.target.checked)} /> Terrain follow (bake ground height into each waypoint)</label>
      <input value={name} onChange={(e) => setName(e.target.value)} className="w-full bg-surface-800 border border-surface-600 rounded px-2 py-1" placeholder="Mission name" />

      <div className="flex gap-1.5">
        <button onClick={preview} disabled={busy} className="flex-1 flex items-center justify-center gap-1 px-2 py-1.5 rounded bg-accent text-black font-semibold disabled:opacity-50">{busy ? <Loader2 size={12} className="animate-spin" /> : <Plane size={12} />} Preview</button>
        <button onClick={save} disabled={busy} className="flex items-center gap-1 px-2 py-1.5 rounded border border-surface-600 text-fg-2"><Save size={12} /> Save</button>
      </div>
      {err && <div className="text-red-400 flex items-center gap-1"><AlertTriangle size={12} />{err}</div>}

      {plan && (
        <div className="border border-surface-700 rounded p-2 space-y-2">
          <div className="grid grid-cols-3 gap-1 text-[11px]">
            <Stat k="Waypoints" v={plan.stats.waypoints} /><Stat k="Photos" v={plan.stats.photos} /><Stat k="Lines" v={plan.stats.lines} />
            <Stat k="Distance" v={(plan.stats.distance_m / 1000).toFixed(2) + " km"} /><Stat k="Flight time" v={fmtDuration(plan.stats.est_time_s)} /><Stat k="Batteries" v={plan.stats.batteries + " (" + plan.stats.battery_pct + "%)"} />
            <Stat k="GSD" v={plan.params.gsd_cm + " cm/px"} /><Stat k="Height" v={plan.params.altitude_agl_m + " m AGL"} /><Stat k="Max above T/O" v={plan.stats.max_height_rel_takeoff_m + " m"} />
            <Stat k="Line spacing" v={plan.camera.line_spacing_m + " m"} /><Stat k="Photo spacing" v={plan.camera.photo_spacing_m + " m"} /><Stat k="Area" v={plan.stats.area_m2 != null ? (plan.stats.area_m2 / 10000).toFixed(2) + " ha" : "—"} />
          </div>
          <div className="text-[10px] text-fg-4">Terrain: {plan.terrain.available ? plan.terrain.source + " · ground " + plan.terrain.minGroundM + "–" + plan.terrain.maxGroundM + " m, take-off " + plan.terrain.takeoffGroundM + " m" : "flat assumption"}</div>
          {plan.obstacles?.available && (
            <div className="text-[10px] text-fg-4">LiDAR obstacles: {plan.obstacles.source} · tallest under the route {plan.obstacles.max_obstacle_m} m · {plan.obstacles.raised_waypoints} waypoint(s) lifted for {plan.obstacles.clearance_m} m clearance · line of sight from launch: {plan.obstacles.los?.checked ? (plan.obstacles.los.checked - plan.obstacles.los.blocked) + " of " + plan.obstacles.los.checked + " visible" : "n/a"} (Scottish LiDAR, OGL v3)</div>
          )}
          <DroneBlocks plan={plan} reason={overrideReason} setReason={setOverrideReason} />
          <DroneDataSources plan={plan} />
          <DronePlayback plan={plan} />
          <label className="flex items-center gap-2 text-[10px] text-fg-4"><input type="checkbox" checked={st.showSwath} onChange={(e) => st.setShowSwath(e.target.checked)} /> Show camera footprint (gaps between strips = not covered)</label>
          <DroneSplitSummary plan={plan} disabled={exportLocked} onDroneExport={(k) => run((r) => droneApi.downloadUnsaved(r, "kmz-drone", undefined, { drone: k, ...exportExtra() }))} />
          {sortedWarnings.map((w, i) => (
            <div key={i} className={"flex gap-1.5 items-start text-[11px] " + (w.level === "danger" ? "text-red-400" : w.level === "warn" ? "text-amber-300" : "text-fg-3")}>
              {w.level === "info" ? <Info size={12} className="mt-0.5 shrink-0" /> : <AlertTriangle size={12} className="mt-0.5 shrink-0" />}<span>{w.message}</span>
            </div>
          ))}
          <div className="space-y-1">
            {plan.parts.map((pt) => (
              <div key={pt.index} className="flex items-center gap-1 flex-wrap">
                <span className="text-fg-3 w-full"><span style={{ color: partColour(pt.index) }}>■</span> {plan.parts.length > 1 ? "Part " + (pt.index + 1) : "Mission"} <span className="text-fg-4">({pt.waypoints} wp, {fmtDuration(pt.est_time_s)}{pt.launch != null && (plan.launches?.length || 0) > 1 ? ", from H" + (pt.launch + 1) : ""}{pt.drone != null && (plan.drones?.length || 0) > 1 ? ", " + plan.drones![pt.drone]?.name : ""}{pt.landing_pct != null ? ", lands " + Math.round(pt.landing_pct) + "%" : ""})</span>{pt.blocked && <span className="text-red-400"> · RTH block</span>}</span>
                {(["kmz", "litchi", "kml", "gpx"] as const).map((f) => (
                  <button key={f} disabled={exportLocked} onClick={() => run((r) => droneApi.downloadUnsaved(r, f, plan.parts.length > 1 ? pt.index + 1 : undefined, exportExtra()))}
                    className="flex items-center gap-0.5 px-1.5 py-0.5 rounded border border-surface-600 text-fg-2 hover:border-accent disabled:opacity-40"><Download size={10} />{f === "kmz" ? "DJI KMZ" : f === "litchi" ? "Litchi" : f.toUpperCase()}</button>
                ))}
              </div>
            ))}
          </div>
          <details className="text-[10px] text-fg-4"><summary className="cursor-pointer">Loading the KMZ into DJI Fly on the RC 2</summary>
            <ol className="list-decimal ml-4 mt-1 space-y-0.5">
              <li>In DJI Fly on the RC 2 (Air 3S connected), make a 2-point waypoint mission, save it, close DJI Fly.</li>
              <li>Plug the RC 2 into a computer (Mac: OpenMTP or Android File Transfer).</li>
              <li>Open Android/data/dji.go.v5/files/waypoint/ and the newest UUID folder; copy the .kmz file name.</li>
              <li>Rename this KMZ to exactly that name and replace the file.</li>
              <li>Open DJI Fly, open the mission (the thumbnail updates when opened) and check every waypoint before flying. Max 200 waypoints per mission; heights are above take-off — take off from the marked H point.</li>
            </ol>
          </details>
        </div>
      )}

      <div>
        <div className="flex items-center justify-between text-fg-4 uppercase tracking-wider text-[10px] mb-1"><span>Saved missions</span>
          <label className="flex items-center gap-1 normal-case"><input type="checkbox" checked={st.showSaved} onChange={(e) => st.setShowSaved(e.target.checked)} /> on map</label></div>
        {st.saved.length === 0 ? <div className="text-fg-4">None yet</div> : st.saved.map((m) => (
          <div key={m.id} className="flex items-center gap-1.5 py-1 border-b border-surface-700/50">
            <button className="flex-1 text-left text-fg-2 hover:text-fg-1" onClick={async () => st.setPreview((await droneApi.get(m.id)).mission.plan)}>
              {m.name} <span className="text-fg-4">· {m.type} · {m.stats.waypoints} wp · {fmtDuration(m.stats.est_time_s)}</span>
            </button>
            <select value={m.status} onChange={async (e) => { await droneApi.setStatus(m.id, e.target.value); refreshSaved(); }} className="bg-surface-800 border border-surface-600 rounded px-1 text-[10px]">
              {["planned", "ready", "flying", "flown", "aborted"].map((s) => <option key={s}>{s}</option>)}
            </select>
            <a href={droneApi.exportUrl(m.id, "kmz", m.stats.batteries > 1 ? 1 : undefined, overrideReason.trim().length >= 10 ? { override_reason: overrideReason.trim() } : undefined)} className="text-fg-3 hover:text-accent" title="DJI KMZ (part 1)"><Download size={12} /></a>
            <button onClick={async () => { if (confirm("Delete " + m.name + "?")) { await droneApi.remove(m.id); refreshSaved(); } }} className="text-fg-4 hover:text-red-400"><Trash2 size={12} /></button>
          </div>
        ))}
      </div>
      <p className="text-[10px] text-fg-4">Planning aid only. Airspace check uses ATZ/CTR/MATZ/danger/restricted/prohibited areas plus FRZ runway zones held locally (no NOTAMs, no altitude bands). The pilot checks airspace (CAA, NOTAMs, FRZs), the site and the mission in DJI Fly before flight.</p>
    </div>
  );
}

function Stat({ k, v }: { k: string; v: any }) {
  return <div className="bg-surface-800 rounded px-1.5 py-1"><div className="text-[9px] text-fg-4 uppercase">{k}</div><div className="text-fg-1">{v}</div></div>;
}
