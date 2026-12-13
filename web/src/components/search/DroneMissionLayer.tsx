"use client";
// Leaflet layer for the drone planner: click-to-draw, preview path, saved missions.
import { Fragment } from "react";
import { Polyline, Polygon, CircleMarker, Marker, Tooltip, useMapEvents } from "react-leaflet";
import L from "leaflet";
import { useDroneMissionStore } from "@/lib/droneMissions";

const takeoffIcon = L.divIcon({ className: "", html: '<div style="width:18px;height:18px;border-radius:50%;background:#22c55e;border:2px solid #fff;color:#000;font:700 10px/14px sans-serif;text-align:center">H</div>', iconSize: [18, 18], iconAnchor: [9, 9] });

export function DroneMissionLayer() {
  const { preview, drawMode, drawn, takeoff, addPoint, saved, showSaved } = useDroneMissionStore();
  useMapEvents({
    click(e) { if (drawMode) addPoint([e.latlng.lng, e.latlng.lat]); },
  });
  const ll = (p: [number, number]) => [p[1], p[0]] as [number, number];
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
      {preview && (
        <>
          <Polyline positions={preview.waypoints.map((w) => [w.lat, w.lon] as [number, number])} pathOptions={{ color: "#00d4ff", weight: 2.5 }} />
          {preview.waypoints.length <= 400 && preview.waypoints.map((w) => (
            <CircleMarker key={w.i} center={[w.lat, w.lon]} radius={w.photo ? 2.5 : 3.5} pathOptions={{ color: w.agl > 120 ? "#ef4444" : "#00d4ff", fillOpacity: 1, weight: 1 }}>
              <Tooltip>WP {w.i + 1}: {w.height} m above take-off · {w.agl} m AGL{w.ground != null ? " · ground " + w.ground + " m" : ""} · gimbal {w.gimbal}°</Tooltip>
            </CircleMarker>
          ))}
          {preview.parts.length > 1 && preview.parts.map((p) => {
            const w = preview.waypoints[p.from];
            return <Fragment key={"p" + p.index}><CircleMarker center={[w.lat, w.lon]} radius={7} pathOptions={{ color: "#fff", weight: 2, fillOpacity: 0 }}><Tooltip permanent direction="top">Part {p.index + 1}</Tooltip></CircleMarker></Fragment>;
          })}
          <Marker position={[preview.takeoff[1], preview.takeoff[0]]} icon={takeoffIcon}><Tooltip>Take-off (heights are relative to here)</Tooltip></Marker>
        </>
      )}
      {!preview && takeoff && <Marker position={ll(takeoff)} icon={takeoffIcon} />}
    </>
  );
}
