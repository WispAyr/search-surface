"use client";
// Leaflet layer for the drone planner: click-to-draw, preview path coloured per
// battery part with direction arrows and camera-footprint swaths, numbered
// draggable launch sites (H1, H2 …), sector outlines, saved missions and a
// playback marker per drone.
import { Fragment, useMemo } from "react";
import { Polyline, Polygon, CircleMarker, Marker, Tooltip, useMapEvents } from "react-leaflet";
import L from "leaflet";
import { useDroneMissionStore, partColour, dronePositions, type MissionPlan } from "@/lib/droneMissions";

const hIcon = (label: string, colour = "#22c55e") => L.divIcon({ className: "", html: '<div style="min-width:20px;height:20px;padding:0 3px;border-radius:10px;background:' + colour + ';border:2px solid #fff;color:#000;font:700 10px/16px sans-serif;text-align:center;box-shadow:0 0 3px #000">' + label + "</div>", iconSize: [24, 20], iconAnchor: [12, 10] });
const arrowIcon = (deg: number, colour: string) => L.divIcon({ className: "", html: '<div style="transform:rotate(' + deg + 'deg);color:' + colour + ';font:700 12px/12px sans-serif;text-shadow:0 0 2px #000">▲</div>', iconSize: [12, 12], iconAnchor: [6, 6] });
const droneIcon = (label: string, batt: number) => L.divIcon({ className: "", html: '<div style="display:flex;gap:3px;align-items:center;white-space:nowrap"><div style="width:14px;height:14px;border-radius:50%;background:#fff;border:3px solid #111"></div><span style="background:#111c;color:' + (batt < 30 ? "#f87171" : "#fff") + ';font:600 10px sans-serif;padding:1px 4px;border-radius:3px">' + label + " " + Math.round(batt) + "%</span></div>", iconSize: [90, 16], iconAnchor: [7, 8] });

const R = 6371008.8, rad = Math.PI / 180;
function bearing(a: [number, number], b: [number, number]) { const y = Math.sin((b[0] - a[0]) * rad) * Math.cos(b[1] * rad), x = Math.cos(a[1] * rad) * Math.sin(b[1] * rad) - Math.sin(a[1] * rad) * Math.cos(b[1] * rad) * Math.cos((b[0] - a[0]) * rad); return (Math.atan2(y, x) / rad + 360) % 360; }
function offset(p: [number, number], brg: number, m: number): [number, number] { const d = m / R, b = brg * rad; return [p[0] + (d * Math.sin(b)) / Math.cos(p[1] * rad) / rad, p[1] + (d * Math.cos(b)) / rad]; }

// Survey runs = consecutive photo waypoints in one part (straight lines), drawn
// as a strip as wide as the photo footprint so coverage gaps show.
function swaths(plan: MissionPlan) {
  const out: { part: number; ring: [number, number][] }[] = [];
  const w = plan.waypoints, half = (plan.camera?.footprint_w_m || 0) / 2;
  if (!half) return out;
  let i = 0;
  while (i < w.length && out.length < 800) {
    if (!w[i].photo) { i++; continue; }
    let j = i; while (j + 1 < w.length && w[j + 1].photo && (w[j + 1].part ?? 0) === (w[i].part ?? 0) && Math.abs(bearing([w[j].lon, w[j].lat], [w[j + 1].lon, w[j + 1].lat]) - bearing([w[i].lon, w[i].lat], [w[i + 1]?.lon ?? w[i].lon, w[i + 1]?.lat ?? w[i].lat])) < 5) j++;
    if (j > i) {
      const a: [number, number] = [w[i].lon, w[i].lat], b: [number, number] = [w[j].lon, w[j].lat], br = bearing(a, b);
      out.push({ part: w[i].part ?? 0, ring: [offset(a, br - 90, half), offset(b, br - 90, half), offset(b, br + 90, half), offset(a, br + 90, half)] });
    }
    i = j + 1;
  }
  return out;
}

export function DroneMissionLayer() {
  const { preview, drawMode, drawn, takeoff, addPoint, saved, showSaved, setLaunch, playT, showSwath } = useDroneMissionStore();
  useMapEvents({ click(e) { if (drawMode) addPoint([e.latlng.lng, e.latlng.lat]); } });
  const ll = (p: [number, number]) => [p[1], p[0]] as [number, number];
  const geo = useMemo(() => {
    if (!preview) return null;
    const byPart = new Map<number, [number, number][]>();
    for (const w of preview.waypoints) { const k = w.part ?? 0; if (!byPart.has(k)) byPart.set(k, []); byPart.get(k)!.push([w.lat, w.lon]); }
    const segs = preview.waypoints.length - 1, step = Math.max(1, Math.ceil(segs / 80));
    const arrows: { at: [number, number]; deg: number; part: number }[] = [];
    for (let i = 0; i < segs; i += step) {
      const a = preview.waypoints[i], b = preview.waypoints[i + 1];
      if ((a.part ?? 0) !== (b.part ?? 0) || (a.lon === b.lon && a.lat === b.lat)) continue;
      arrows.push({ at: [(a.lat + b.lat) / 2, (a.lon + b.lon) / 2], deg: bearing([a.lon, a.lat], [b.lon, b.lat]), part: a.part ?? 0 });
    }
    return { byPart: [...byPart.entries()], arrows, swaths: swaths(preview) };
  }, [preview]);
  const players = useMemo(() => (preview && playT != null ? dronePositions(preview, playT) : []), [preview, playT]);
  const multiLaunch = (preview?.launches?.length || 0) > 1;
  return (
    <>
      {showSaved && saved.map((m) => (
        <Polyline key={m.id} positions={m.path.map(ll)} pathOptions={{ color: "#a78bfa", weight: 2, dashArray: "4 4", opacity: 0.8 }}>
          <Tooltip sticky>{m.name} · {m.type} · {m.status}</Tooltip>
        </Polyline>
      ))}
      {drawn.length > 0 && (drawMode === "polygon" || (!drawMode && drawn.length > 2 && !preview?.type?.match(/corridor|waypoint/))) ? (
        <Polygon positions={drawn.map(ll)} pathOptions={{ color: "#f59e0b", weight: 2, fillOpacity: 0.08 }} />
      ) : drawn.length > 1 ? (
        <Polyline positions={drawn.map(ll)} pathOptions={{ color: "#f59e0b", weight: 2 }} />
      ) : null}
      {drawn.map((p, i) => <CircleMarker key={"d" + i} center={ll(p)} radius={4} pathOptions={{ color: "#f59e0b", fillOpacity: 1 }} />)}
      {preview && geo && (
        <>
          {multiLaunch && preview.launches!.filter((l) => l.rect).map((l) => (
            <Polygon key={"sec" + l.index} positions={l.rect!.map(ll)} pathOptions={{ color: "#94a3b8", weight: 1, dashArray: "6 4", fillOpacity: 0 }} interactive={false} />
          ))}
          {showSwath && geo.swaths.map((s, i) => (
            <Polygon key={"sw" + i} positions={s.ring.map(ll)} pathOptions={{ stroke: false, fillColor: partColour(s.part), fillOpacity: 0.16 }} interactive={false} />
          ))}
          {geo.byPart.map(([k, pos]) => {
            const part = preview.parts[k];
            return (
              <Polyline key={"pp" + k} positions={pos} pathOptions={{ color: part?.blocked ? "#ef4444" : partColour(k), weight: 2.5, dashArray: part?.blocked ? "6 4" : undefined }}>
                <Tooltip sticky>Part {k + 1}{part?.drone != null && (preview.drones?.length || 0) > 1 ? " · " + (preview.drones![part.drone]?.name || "Drone " + (part.drone + 1)) : ""}{part?.landing_pct != null ? " · lands with " + Math.round(part.landing_pct) + "%" : ""}{part?.blocked ? " · BLOCKED: RTH reserve" : ""}</Tooltip>
              </Polyline>
            );
          })}
          {geo.arrows.map((a, i) => <Marker key={"ar" + i} position={a.at} icon={arrowIcon(a.deg, partColour(a.part))} interactive={false} />)}
          {preview.waypoints.length <= 300 && preview.waypoints.map((w) => (
            <CircleMarker key={w.i} center={[w.lat, w.lon]} radius={w.photo ? 2 : 3} pathOptions={{ color: w.agl > 120 ? "#ef4444" : partColour(w.part ?? 0), fillOpacity: 1, weight: 1 }}>
              <Tooltip>WP {w.i + 1}{w.part != null ? " (part " + (w.part + 1) + ")" : ""}: {w.height} m above take-off · {w.agl} m AGL{w.ground != null ? " · ground " + w.ground + " m" : ""}{w.t != null ? " · " + Math.round(w.t / 60) + " min in" : ""}{w.batt != null ? " · battery " + Math.round(w.batt) + "%" : ""}{w.rth_reserve != null ? " · " + Math.round(w.rth_reserve) + "% after RTH" : ""}</Tooltip>
            </CircleMarker>
          ))}
          {preview.parts.length > 1 && preview.parts.map((p) => {
            const w = preview.waypoints[p.from];
            return <Fragment key={"p" + p.index}><CircleMarker center={[w.lat, w.lon]} radius={7} pathOptions={{ color: partColour(p.index), weight: 2, fillOpacity: 0 }}><Tooltip permanent direction="top">{"P" + (p.index + 1)}</Tooltip></CircleMarker></Fragment>;
          })}
          {(preview.launches?.length ? preview.launches : [{ index: 0, lon: preview.takeoff[0], lat: preview.takeoff[1], parts: preview.parts.map((p) => p.index), source: "first-waypoint" } as any]).map((l: any) => (
            <Marker key={"h" + l.index + "-" + l.lon + "-" + l.lat} position={[l.lat, l.lon]} draggable={!!preview.launches?.length}
              icon={hIcon(multiLaunch ? "H" + (l.index + 1) : "H", l.source === "operator" ? "#38bdf8" : "#22c55e")}
              eventHandlers={{ dragend: (e) => { const p = (e.target as L.Marker).getLatLng(); setLaunch(l.index, [p.lng, p.lat]); } }}>
              <Tooltip>{multiLaunch ? "Launch H" + (l.index + 1) : "Take-off"} · parts {l.parts.map((x: number) => x + 1).join(", ")}{l.label ? " · " + l.label : ""} · {l.source === "operator" ? "set by operator" : l.source?.startsWith("osm") ? "suggested: OSM " + l.source.slice(4) : l.source === "centre" ? "suggested: sector centre (no road found)" : l.source}{l.max_range_m != null ? " · furthest point " + l.max_range_m + " m" : ""}. Drag to move.</Tooltip>
            </Marker>
          ))}
          {players.map((d) => <Marker key={"pl" + d.drone} position={[d.lat, d.lon]} icon={droneIcon(d.name, d.batt)} interactive={false} zIndexOffset={1000} />)}
        </>
      )}
      {!preview && takeoff && <Marker position={ll(takeoff)} icon={hIcon("H")} />}
    </>
  );
}
