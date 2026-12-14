"use client";
// Safety / multi-launch / multi-drone / playback section of the drone planner.
import { useEffect, useRef, useState } from "react";
import { Play, Pause, Wind, ShieldAlert, Download, Users } from "lucide-react";
import { useDroneMissionStore, fmtDuration, fmtAge, partColour, dronePositions, timelineLength, type MissionPlan } from "@/lib/droneMissions";

export function DroneBlocks({ plan, reason, setReason }: { plan: MissionPlan; reason: string; setReason: (s: string) => void }) {
  const w = plan.wind;
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1 text-[11px] text-fg-3"><Wind size={12} />
        {w ? <>Wind {w.speed_ms.toFixed(1)} m/s ({Math.round(w.speed_ms * 2.237)} mph) gusting {w.gust_ms.toFixed(1)} m/s ({Math.round(w.gust_ms * 2.237)} mph) from {Math.round(w.from_deg)}°{w.height_m ? " at " + w.height_m + " m" : ""} · <span className="text-fg-4">{w.source}{w.at ? " · " + new Date(w.at).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" }) : ""}</span></> : <span className="text-amber-300">No wind data — timings assume calm air</span>}
      </div>
      {plan.stats.min_rth_reserve_pct != null && <div className="text-[11px] text-fg-3">Worst-case battery after flying home into the wind: <b className={plan.stats.min_rth_reserve_pct < 20 ? "text-red-400" : plan.stats.min_rth_reserve_pct < 30 ? "text-amber-300" : "text-green-400"}>{Math.round(plan.stats.min_rth_reserve_pct)}%</b> (block under 20%)</div>}
      {plan.blocked && (
        <div className="border border-red-500/60 bg-red-500/10 rounded p-2 space-y-1">
          <div className="flex items-center gap-1 text-red-300 font-semibold"><ShieldAlert size={12} /> Export blocked</div>
          {(plan.blocks || []).map((b, i) => <div key={i} className="text-[11px] text-red-300">• {b.message}</div>)}
          <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Override reason (logged to the audit log)" className="w-full bg-surface-800 border border-red-500/50 rounded px-2 py-1 text-[11px]" />
          <div className="text-[10px] text-fg-4">Exports stay disabled until a reason of 10+ characters is entered. Overrides are logged against the operation with your name.</div>
        </div>
      )}
    </div>
  );
}

export function DroneSplitSummary({ plan, onDroneExport, disabled }: { plan: MissionPlan; onDroneExport: (k: number) => void; disabled: boolean }) {
  const drones = plan.drones || [];
  const launches = plan.launches || [];
  if (launches.length <= 1 && drones.length <= 1) return null;
  return (
    <div className="space-y-1 text-[11px]">
      {launches.length > 1 && <div className="text-fg-3">{launches.length} launch sites (each part stays within {plan.params.vlos_m || 500} m VLOS of its H point). Drag an H marker to move it; the plan re-calculates.</div>}
      {drones.length > 1 && (
        <div className="text-fg-3 flex items-center gap-1"><Users size={12} /> {drones.length} drones: about <b className="text-fg-1">{fmtDuration(plan.stats.multi_drone_total_s || 0)}</b> vs {fmtDuration(plan.stats.single_drone_total_s || 0)} with one drone (incl. battery swaps and moving between sites)</div>
      )}
      {drones.map((d) => (
        <div key={d.index} className="flex items-center gap-1 flex-wrap">
          <span className="text-fg-2 w-28 truncate">{d.name}</span>
          <span className="text-fg-4">H{d.launches.map((x) => x + 1).join(",H")} · parts {d.parts.map((x) => x + 1).join(",")} · {d.batteries} batt · {fmtDuration(d.est_total_s)}{d.altitude_offset_m ? " · +" + d.altitude_offset_m + " m" : ""}</span>
          {drones.length > 1 && <button disabled={disabled} onClick={() => onDroneExport(d.index + 1)} className="flex items-center gap-0.5 px-1.5 py-0.5 rounded border border-surface-600 text-fg-2 hover:border-accent disabled:opacity-40"><Download size={10} />KMZs (zip)</button>}
        </div>
      ))}
      {drones.length > 1 && <div className="text-[10px] text-fg-4">Each drone flies its own sectors only (no shared airspace) and is staggered in height. Brief pilots on the sector edges.</div>}
    </div>
  );
}

export function DronePlayback({ plan }: { plan: MissionPlan }) {
  const { playT, setPlayT } = useDroneMissionStore();
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState(30);
  const total = timelineLength(plan);
  const last = useRef<number | null>(null);
  useEffect(() => { setPlaying(false); setPlayT(null); /* eslint-disable-next-line */ }, [plan]);
  useEffect(() => {
    if (!playing) { last.current = null; return; }
    let raf = 0;
    const tick = (now: number) => {
      const dt = last.current == null ? 0 : (now - last.current) / 1000; last.current = now;
      const cur = useDroneMissionStore.getState().playT ?? 0;
      const next = cur + dt * speed;
      if (next >= total) { setPlayT(total); setPlaying(false); return; }
      setPlayT(next); raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, speed, total, setPlayT]);
  const pos = playT != null ? dronePositions(plan, playT) : [];
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1.5">
        <button onClick={() => { if (playT == null || playT >= total) setPlayT(0); setPlaying(!playing); }} className="flex items-center gap-1 px-2 py-0.5 rounded border border-surface-600 text-fg-2">{playing ? <Pause size={11} /> : <Play size={11} />}{playing ? "Pause" : "Play route"}</button>
        <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))} className="bg-surface-800 border border-surface-600 rounded px-1 text-[10px]">
          {[10, 30, 60, 120].map((s) => <option key={s} value={s}>{s}×</option>)}
        </select>
        <input type="range" min={0} max={Math.max(1, Math.round(total))} value={Math.round(playT ?? 0)} onChange={(e) => { setPlaying(false); setPlayT(Number(e.target.value)); }} className="flex-1" />
        <span className="text-fg-3 tabular-nums text-[11px]">{fmtDuration(playT ?? 0)} / {fmtDuration(total)}</span>
      </div>
      {pos.map((d) => (
        <div key={d.drone} className="text-[10px] text-fg-3 flex gap-2"><span style={{ color: partColour(d.part) }}>■</span>{d.name}: {d.state} · part {d.part + 1} · battery <b className={d.batt < 30 ? "text-red-400" : "text-fg-1"}>{Math.round(d.batt)}%</b></div>
      ))}
    </div>
  );
}

const STATUS_STYLE: Record<string, string> = { ok: "text-green-400", operator: "text-sky-300", stale: "text-amber-300", fallback: "text-amber-300", missing: "text-red-400" };
const STATUS_LABEL: Record<string, string> = { ok: "Crosspoint · live", operator: "entered by hand", stale: "STALE", fallback: "FALLBACK", missing: "MISSING" };

// Where each safety input came from and how old it is. Fallbacks and gaps are loud.
export function DroneDataSources({ plan }: { plan: MissionPlan }) {
  const src = plan.data_sources;
  if (!src?.length) return null;
  return (
    <div className="border border-surface-700 rounded p-1.5 space-y-0.5">
      <div className="text-[9px] uppercase tracking-wider text-fg-4">Data sources</div>
      {src.map((d) => (
        <div key={d.key} className="text-[10px] leading-snug">
          <span className="text-fg-3">{d.label}</span>{" "}
          <span className={"font-semibold " + (STATUS_STYLE[d.status] || "text-fg-3")}>{STATUS_LABEL[d.status] || d.status}</span>
          <span className="text-fg-4"> · {d.age_s != null ? fmtAge(d.age_s) : d.fetched_at ? "as of " + d.fetched_at : ""}{d.key === "notams" && d.pib_issued ? " · PIB issued " + new Date(d.pib_issued).toISOString().slice(11, 16) + "Z" : ""}</span>
          <div className="text-fg-4">{d.source}{d.detail ? " — " + d.detail : ""}</div>
        </div>
      ))}
    </div>
  );
}
