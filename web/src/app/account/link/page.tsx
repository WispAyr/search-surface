"use client";

// Linked accounts (shared login foundation). Explicit, per-tenant consented links between this
// search account and the same person's drones / talkgroup accounts. Signing in here is unchanged.
// A peer app opens this page with #accept=<token> (it started the link) or #confirm=<token>
// (we started it and the peer accepted). Tokens travel in the fragment only.
import { useCallback, useEffect, useState } from "react";
import { AuthGate } from "@/components/AuthGate";
import { useAuth } from "@/hooks/useAuth";

type Link = { id: string; peer_app: string; peer_tenant_key: string | null; status: string; verified_at: string | null };
type Status = { configured: boolean; tenant: string; consent: Record<string, { enabled: boolean; consented_by?: string }>; links: Link[] };
const LABEL: Record<string, string> = { drones: "Drones (drones.wispayr.online)", talkgroup: "Talkgroup (talkgroup.tech)", search: "Search" };

async function api(path: string, method = "GET", body?: unknown) {
  const r = await fetch("/api/account-links" + path, { method, credentials: "include", headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(d.error || "request failed");
  return d;
}

export default function AccountLinkPage() {
  return <AuthGate><Inner /></AuthGate>;
}

function Inner() {
  const { user } = useAuth();
  const isOwner = (user as any)?.role === "owner" || !!(user as any)?.is_platform_admin;
  const [st, setSt] = useState<Status | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [pending, setPending] = useState<{ kind: "accept" | "confirm"; token: string } | null>(null);
  const [agree, setAgree] = useState(false);
  const refresh = useCallback(() => api("").then(setSt).catch((e) => setMsg(e.message)), []);

  useEffect(() => {
    refresh();
    const h = new URLSearchParams(window.location.hash.slice(1));
    const a = h.get("accept"), c = h.get("confirm");
    if (a || c) { setPending({ kind: a ? "accept" : "confirm", token: (a || c)! }); history.replaceState(null, "", window.location.pathname); }
  }, [refresh]);

  async function finishPending() {
    if (!pending) return;
    try {
      if (pending.kind === "accept") {
        const d = await api("/accept", "POST", { token: pending.token, consent: agree });
        if (d.confirm_url) { window.location.href = d.confirm_url + "#confirm=" + encodeURIComponent(d.confirm_token); return; }
        setMsg("Linked here. Finish in the other app.");
      } else {
        await api("/confirm", "POST", { token: pending.token });
        setMsg("Accounts linked.");
      }
      setPending(null); refresh();
    } catch (e: any) { setMsg(e.message); }
  }

  async function start(peer: string) {
    if (!agree) { setMsg("Tick the consent box first."); return; }
    try {
      const d = await api("/request", "POST", { peer_app: peer, consent: true });
      if (d.accept_url) window.location.href = d.accept_url + "#accept=" + encodeURIComponent(d.token);
      else { setMsg(d.note || "Link started; it stays pending until the other app can accept it."); refresh(); }
    } catch (e: any) { setMsg(e.message); }
  }

  if (!st) return <div className="p-6 text-fg-4">{msg || "Loading…"}</div>;
  return (
    <div className="max-w-2xl mx-auto p-6 space-y-6">
      <h1 className="text-xl font-semibold">Linked accounts</h1>
      <p className="text-sm text-fg-4">Link this account ({st.tenant}) to your own account in another WispAyr app. Your sign-in here doesn't change, and you can remove a link at any time.</p>
      {!st.configured && <p className="text-sm text-amber-400">Account linking isn't switched on for this server yet.</p>}
      {msg && <p className="text-sm text-accent">{msg}</p>}
      <label className="flex gap-2 text-sm items-start"><input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} />
        <span>I agree to link my account in this organisation to my account in the other app, and to share my email, organisation and role with it.</span></label>
      {pending && (
        <div className="p-3 border border-surface-700 rounded">
          <p className="text-sm mb-2">Another app asked to link to this account.</p>
          <button className="px-3 py-1.5 bg-accent text-black rounded text-sm" onClick={finishPending}>{pending.kind === "accept" ? "Accept link" : "Finish linking"}</button>
        </div>
      )}
      {Object.keys(st.consent).map((peer) => {
        const link = st.links.find((l) => l.peer_app === peer);
        return (
          <div key={peer} className="p-3 border border-surface-700 rounded space-y-2">
            <div className="flex justify-between items-center"><b className="text-sm">{LABEL[peer] || peer}</b>
              <span className="text-xs text-fg-4">{link ? link.status + (link.peer_tenant_key ? " · " + link.peer_tenant_key : "") : "not linked"}</span></div>
            {isOwner && (
              <label className="flex gap-2 text-xs"><input type="checkbox" checked={st.consent[peer].enabled}
                onChange={(e) => api("/consent/" + peer, "PUT", { enabled: e.target.checked, confirm: true }).then(refresh).catch((er) => setMsg(er.message))} />
                Allow members of this organisation to link to {peer} (owner)</label>
            )}
            <div className="flex gap-2">
              {(!link || link.status === "pending") && <button className="px-2 py-1 text-xs border border-surface-600 rounded" disabled={!st.consent[peer].enabled} onClick={() => start(peer)}>Link</button>}
              {link && <button className="px-2 py-1 text-xs border border-surface-600 rounded" onClick={() => api("/" + link.id, "DELETE").then(refresh)}>Remove link</button>}
            </div>
          </div>
        );
      })}
    </div>
  );
}
