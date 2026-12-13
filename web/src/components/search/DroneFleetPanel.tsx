"use client";
// Assign a drone (drones-admin slot) to the operation / a zone / team / mission
// and watch its live feed. Polls every 5 s for live state and position.
import { useEffect, useState } from "react";
import { Radio, X, Loader2, Video } from "lucide-react";
import type { SearchOperation } from "@/types/search";
import { fleetApi, useDroneFleetStore, type FleetSlot } from "@/lib/droneFleet";
import { useDroneMissionStore } from "@/lib/droneMissions";
import { DroneLiveFeed } from "./DroneLiveFeed";

export function DroneFleetPanel({ operation }: { operation: SearchOperation }) {
  const { assignments, setAssignments } = useDroneFleetStore();
  const saved = useDroneMissionStore((s) => s.saved);
  const [linked, setLinked] = useState<boolean | null>(null);
  const [slots, setSlots] = useState<FleetSlot[]>([]);
  const [slot, setSlot] = useState("");
  const [target, setTarget] = useState("operation:");
  const [pilot, setPilot] = useState("");
  const [watching, setWatching] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = () => fleetApi.list(operation.id).then((r) => { setLinked(r.linked); setAssignments(r.assignments); }).catch(() => {});
  useEffect(() => {
    load();
    fleetApi.slots().then((r) => setSlots(r.slots)).catch((e) => { if (e.linkRequired) setLinked(false); });
    const t = setInterval(load, 5000);
    return () => { clearInterval(t); setAssignments([]); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [operation.id]);

  const assign = async () => {
    if (!slot) return;
    setBusy(true); setErr(null);
    const [target_type, target_id] = target.split(":");
    try { await fleetApi.assign(operation.id, { slot_slug: slot, target_type, target_id: target_id || null, pilot }); setSlot(""); await load(); }
    catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  };

  const targetLabel = (t: string, id: string | null) => {
    if (t === "zone") return "zone " + (operation.zones.find((z) => z.id === id)?.name || id);
    if (t === "team") return "team " + (operation.teams.find((z) => z.id === id)?.name || id);
    if (t === "mission") return "mission " + (saved.find((m) => m.id === id)?.name || id);
    return "whole operation";
  };

  return (
    <div className="p-3 space-y-2 text-xs border-b border-surface-700">
      <div className="flex items-center gap-2 text-fg-2 font-semibold"><Radio size={14} /> Drones on this search</div>
      {linked === false && <div className="text-amber-300 text-[11px]">This search account isn't linked to a drones account yet (DRONES_TENANT_MAP / DRONES_ADMIN_SEARCH_KEY on search-api).</div>}
      {assignments.map((a) => (
        <div key={a.id} className="border border-surface-700 rounded p-1.5 space-y-1">
          <div className="flex items-center gap-1.5">
            <span className={"w-2 h-2 rounded-full " + (a.live ? "bg-red-500" : a.live === false ? "bg-surface-500" : "bg-amber-400")} />
            <span className="text-fg-1 font-medium">{a.slot_name || a.slot_slug}</span>
            <span className="text-fg-4">→ {targetLabel(a.target_type, a.target_id)}{a.pilot ? " · " + a.pilot : ""}</span>
            <span className="flex-1" />
            <button onClick={() => setWatching(watching === a.id ? null : a.id)} className="flex items-center gap-0.5 text-fg-3 hover:text-accent"><Video size={12} />{watching === a.id ? "Hide" : "Watch"}</button>
            <button onClick={async () => { if (confirm("Stand down " + (a.slot_name || a.slot_slug) + "?")) { await fleetApi.end(a.id); load(); } }} className="text-fg-4 hover:text-red-400"><X size={12} /></button>
          </div>
          {a.position ? <div className="text-[10px] text-fg-4">Position {a.position.lat.toFixed(5)}, {a.position.lon.toFixed(5)}{a.position.alt != null ? " · " + Math.round(a.position.alt) + " m" : ""}{a.position.at ? " · " + new Date(a.position.at).toLocaleTimeString() : ""}</div> : <div className="text-[10px] text-fg-4">No position (needs Remote ID / telemetry linked to this slot)</div>}
          {watching === a.id && <DroneLiveFeed src={a.hls_url} />}
        </div>
      ))}
      {linked !== false && (
        <div className="space-y-1.5">
          <div className="flex gap-1.5">
            <select value={slot} onChange={(e) => setSlot(e.target.value)} className="flex-1 bg-surface-800 border border-surface-600 rounded px-2 py-1">
              <option value="">— assign a drone —</option>
              {slots.filter((s) => s.enabled).map((s) => <option key={s.slug} value={s.slug}>{s.name}{s.is_live ? " (live)" : ""}</option>)}
            </select>
            <select value={target} onChange={(e) => setTarget(e.target.value)} className="flex-1 bg-surface-800 border border-surface-600 rounded px-2 py-1">
              <option value="operation:">Whole operation</option>
              {operation.zones.map((z) => <option key={z.id} value={"zone:" + z.id}>Zone: {z.name}</option>)}
              {operation.teams.map((t) => <option key={t.id} value={"team:" + t.id}>Team: {t.name}</option>)}
              {saved.map((m) => <option key={m.id} value={"mission:" + m.id}>Mission: {m.name}</option>)}
            </select>
          </div>
          <div className="flex gap-1.5">
            <input value={pilot} onChange={(e) => setPilot(e.target.value)} placeholder="Pilot (optional)" className="flex-1 bg-surface-800 border border-surface-600 rounded px-2 py-1" />
            <button onClick={assign} disabled={!slot || busy} className="px-3 py-1 rounded bg-accent text-black font-semibold disabled:opacity-50">{busy ? <Loader2 size={12} className="animate-spin" /> : "Assign"}</button>
          </div>
        </div>
      )}
      {err && <div className="text-red-400">{err}</div>}
    </div>
  );
}
