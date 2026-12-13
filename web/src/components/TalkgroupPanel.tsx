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

export function TalkgroupPanel(_props: { operationId?: string }) {
  const cfg = useTalkgroupConfig();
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
      {error && <div className="px-3 py-2 text-xs text-red-400">{error}</div>}
      {ready && createElement("talkgroup-panel", { tenant: cfg.tenant, host: cfg.host, "token-url": "/api/talkgroup/embed-token", style: { display: "block", flex: 1, minHeight: 420 } })}
    </div>
  );
}
