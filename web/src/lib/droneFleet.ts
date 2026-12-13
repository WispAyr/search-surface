// Drone assignment + live feed client. The browser only sees search-api's
// own proxy URLs — no drones-admin tokens, stream keys or passphrases.
import { create } from "zustand";

export interface FleetSlot { slug: string; name: string; portrait: string | null; enabled: boolean; is_live: boolean; last_publish_at: string | null; position: { lat: number; lon: number; alt: number | null; at: string | null } | null }
export interface DroneAssignment { id: string; operation_id: string; slot_slug: string; slot_name: string | null; target_type: "operation" | "zone" | "team" | "mission"; target_id: string | null; pilot: string | null; notes: string | null; active: number; created_at: string; live: boolean | null; position: FleetSlot["position"]; hls_url: string }

const BASE = "/api/search/drone-ops";
async function j<T>(path: string, opts?: RequestInit): Promise<T> {
  const r = await fetch(BASE + path, { credentials: "include", headers: { "Content-Type": "application/json" }, ...opts });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(body.error || r.statusText), { linkRequired: !!body.link_required });
  return body as T;
}
export const fleetApi = {
  slots: () => j<{ slots: FleetSlot[] }>("/slots"),
  list: (opId: string) => j<{ linked: boolean; assignments: DroneAssignment[] }>("/operations/" + opId + "/assignments"),
  assign: (opId: string, a: { slot_slug: string; target_type: string; target_id?: string | null; pilot?: string; notes?: string }) => j<{ assignment: DroneAssignment }>("/operations/" + opId + "/assignments", { method: "POST", body: JSON.stringify(a) }),
  end: (id: string) => j<{ assignment: DroneAssignment }>("/assignments/" + id, { method: "DELETE" }),
};

export const useDroneFleetStore = create<{ assignments: DroneAssignment[]; setAssignments: (a: DroneAssignment[]) => void }>((set) => ({
  assignments: [], setAssignments: (assignments) => set({ assignments }),
}));
