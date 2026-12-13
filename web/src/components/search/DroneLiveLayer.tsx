"use client";
// Assigned drones' positions on the search map (when drones-admin has one).
import { Marker, Tooltip } from "react-leaflet";
import L from "leaflet";
import { useDroneFleetStore } from "@/lib/droneFleet";

const icon = (live: boolean) => L.divIcon({ className: "", html: '<div style="width:22px;height:22px;border-radius:50%;background:' + (live ? "#ef4444" : "#64748b") + ';border:2px solid #fff;display:flex;align-items:center;justify-content:center;font:700 11px sans-serif;color:#fff">✈</div>', iconSize: [22, 22], iconAnchor: [11, 11] });

export function DroneLiveLayer() {
  const assignments = useDroneFleetStore((s) => s.assignments);
  return <>{assignments.filter((a) => a.position).map((a) => (
    <Marker key={a.id} position={[a.position!.lat, a.position!.lon]} icon={icon(!!a.live)}>
      <Tooltip>{a.slot_name || a.slot_slug}{a.live ? " · live" : ""}{a.position!.alt != null ? " · " + Math.round(a.position!.alt) + " m" : ""}</Tooltip>
    </Marker>
  ))}</>;
}
