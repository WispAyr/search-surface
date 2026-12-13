"use client";

// Talkgroup panel slot: the <talkgroup-panel> web component from talkgroup.tech (WispAyr/poc-radio
// docs/embed-token-contract.md §6). The component calls our token-url (POST, cookies) for a 60 s EdDSA
// embed token whenever it needs one, about a minute before its 900 s session ends, so nothing here
// holds or refreshes a token. Off (with a plain notice) until the server has a signing key configured.
import { createElement, useEffect, useState } from "react";

type Cfg = { enabled: boolean; panel_script: string; host: string; tenant: string; zello_enabled: boolean; link: { status: string; tenant: string | null } | null };

export function useTalkgroupConfig() {
  const [cfg, setCfg] = useState<Cfg | null>(null);
  useEffect(() => {
    let alive = true;
    fetch("/api/talkgroup/config", { credentials: "include" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (alive) setCfg(d); })
      .catch(() => { if (alive) setCfg(null); });
    return () => { alive = false; };
  }, []);
  return cfg;
}

const loaded = new Map<string, Promise<void>>();
function loadScript(src: string) {
  if (!loaded.has(src)) {
    loaded.set(src, new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src; s.async = true; s.onload = () => resolve(); s.onerror = () => { loaded.delete(src); reject(new Error("talkgroup panel script failed to load")); };
      document.head.appendChild(s);
    }));
  }
  return loaded.get(src)!;
}

type Incident = {
  enabled: boolean; status: "none" | "pending" | "ready" | "owner_not_linked" | "cap_reached" | "error" | "archived";
  talkgroup_id: string | null; name: string | null; error: string | null; queued: number; next_retry_at: string | null;
};

// State of this operation's own talkgroup (one per incident). Polls while it is still being created or retried.
function useIncident(operationId?: string) {
  const [inc, setInc] = useState<Incident | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!operationId) return;
    let alive = true;
    fetch("/api/talkgroup/incident/" + encodeURIComponent(operationId), { credentials: "include" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (alive) setInc(d); })
      .catch(() => { if (alive) setInc(null); });
    return () => { alive = false; };
  }, [operationId, tick]);
  useEffect(() => {
    if (!inc?.enabled || inc.status === "ready" || inc.status === "archived") return;
    const t = setInterval(() => setTick((n) => n + 1), 10000);
    return () => clearInterval(t);
  }, [inc?.enabled, inc?.status]);
  return { inc, refresh: () => setTick((n) => n + 1) };
}

const INCIDENT_NOTE: Record<string, string> = {
  none: "No talkgroup for this operation yet.",
  pending: "Creating this operation's talkgroup… it is queued and retried automatically; the operation is not affected.",
  owner_not_linked: "This operation's talkgroup can't be created yet: its owner's talkgroup account isn't linked. It is retried automatically once linked.",
  cap_reached: "This operation's talkgroup can't be created yet: the incident talkgroup limit is reached. Closing an operation frees a slot; it is retried automatically.",
  error: "This operation's talkgroup couldn't be set up. Use Retry, or ask an administrator if it keeps failing.",
  archived: "This operation is closed: its talkgroup is archived (history is kept; it is not reopened).",
};

export function TalkgroupPanel({ operationId }: { operationId?: string }) {
  const cfg = useTalkgroupConfig();
  const { inc, refresh } = useIncident(operationId);
  const [retrying, setRetrying] = useState(false);
  const retry = async () => {
    if (!operationId) return;
    setRetrying(true);
    try { await fetch("/api/talkgroup/incident/" + encodeURIComponent(operationId) + "/retry", { method: "POST", credentials: "include" }); } finally { setRetrying(false); refresh(); }
  };
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!cfg?.enabled) return;
    loadScript(cfg.panel_script).then(() => setReady(true), (e) => setError(e.message));
  }, [cfg?.enabled, cfg?.panel_script]);

  if (!cfg) return <div className="p-4 text-sm text-fg-4">Talkgroup: checking…</div>;
  if (!cfg.enabled) return <div className="p-4 text-sm text-fg-4">Talkgroup panel is not switched on for this server yet.</div>;
  return (
    <div className="flex flex-col h-full min-h-[420px]">
      {!cfg.link && (
        <div className="px-3 py-2 text-xs text-fg-4 border-b border-surface-700">
          Talkgroup account not linked here yet; using organisation <b>{cfg.tenant}</b>. <a className="text-accent underline" href="/account/link">Linked accounts</a>
        </div>
      )}
      {inc?.enabled && inc.status !== "ready" && (
        <div className="px-3 py-2 text-xs text-fg-3 border-b border-surface-700 flex items-center gap-2" data-testid="incident-note">
          <span className="flex-1">{INCIDENT_NOTE[inc.status] || INCIDENT_NOTE.none}{inc.error && inc.status !== "archived" ? " (" + inc.error + ")" : ""}</span>
          {inc.status !== "archived" && <button className="px-2 py-1 bg-surface-700 hover:bg-surface-600 rounded" disabled={retrying} onClick={retry}>{inc.status === "none" ? "Create" : "Retry"}</button>}
        </div>
      )}
      {inc?.enabled && inc.status === "ready" && inc.name && (
        <div className="px-3 py-1 text-xs text-fg-4 border-b border-surface-700">Operation talkgroup: <b>{inc.name}</b></div>
      )}
      {error && <div className="px-3 py-2 text-xs text-red-400">{error}</div>}
      {ready && (() => {
        const onIncident = !!(inc?.enabled && inc.status === "ready" && inc.talkgroup_id && operationId);
        return createElement("talkgroup-panel", {
          key: onIncident ? inc!.talkgroup_id : "general",
          tenant: cfg.tenant, host: cfg.host,
          // the token-url carries the operation, so the minted token names this incident's talkgroup in its talkgroups claim
          "token-url": onIncident ? "/api/talkgroup/embed-token?op=" + encodeURIComponent(operationId!) : "/api/talkgroup/embed-token",
          ...(onIncident ? { talkgroup: inc!.talkgroup_id } : {}),
          style: { display: "block", flex: 1, minHeight: 420 },
        });
      })()}
    </div>
  );
}
