"use client";

// Talkgroup panel slot. talkgroup.tech (PoC Radio) serves the actual panel; this only fetches a
// short-lived embed token from our own API (PROVISIONAL contract, server/lib/talkgroup-embed.js)
// and hands it to the iframe in the URL FRAGMENT, so it never reaches a server log or Referer.
// The token is refreshed before it expires by re-posting it to the iframe (postMessage, target
// origin pinned to the panel origin). Off (with a plain notice) until the server is configured.
import { useCallback, useEffect, useRef, useState } from "react";

type Cfg = { enabled: boolean; panel_origin: string | null; zello_enabled: boolean; link: { status: string; tenant: string | null } | null };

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

async function fetchToken(operationId?: string) {
  const r = await fetch("/api/talkgroup/embed-token", {
    method: "POST", credentials: "include", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ operation_id: operationId || null }),
  });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || "embed token refused");
  return (await r.json()) as { token: string; expires_at: string; panel_url: string };
}

export function TalkgroupPanel({ operationId }: { operationId?: string }) {
  const cfg = useTalkgroupConfig();
  const frame = useRef<HTMLIFrameElement | null>(null);
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const t = await fetchToken(operationId);
      setSrc((prev) => prev ?? t.panel_url + "#token=" + encodeURIComponent(t.token));
      if (frame.current?.contentWindow && cfg?.panel_origin) {
        frame.current.contentWindow.postMessage({ type: "talkgroup.embed-token", token: t.token }, cfg.panel_origin);
      }
      setError(null);
      const ms = Math.max(30_000, new Date(t.expires_at).getTime() - Date.now() - 60_000);
      return ms;
    } catch (e: any) { setError(e.message || "talkgroup panel unavailable"); return 60_000; }
  }, [operationId, cfg?.panel_origin]);

  useEffect(() => {
    if (!cfg?.enabled) return;
    let timer: ReturnType<typeof setTimeout> | null = null; let alive = true;
    const tick = async () => { const ms = await load(); if (alive) timer = setTimeout(tick, ms); };
    tick();
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, [cfg?.enabled, load]);

  if (!cfg) return <div className="p-4 text-sm text-fg-4">Talkgroup: checking…</div>;
  if (!cfg.enabled) return <div className="p-4 text-sm text-fg-4">Talkgroup panel is not switched on for this server yet.</div>;
  return (
    <div className="flex flex-col h-full min-h-[420px]">
      {!cfg.link && (
        <div className="px-3 py-2 text-xs text-fg-4 border-b border-surface-700">
          Your talkgroup account isn't linked yet. <a className="text-accent underline" href="/account/link">Link accounts</a>
        </div>
      )}
      {error && <div className="px-3 py-2 text-xs text-red-400">{error}</div>}
      {src && (
        <iframe ref={frame} src={src} title="Talkgroup" className="flex-1 w-full border-0"
          allow="microphone; autoplay" referrerPolicy="no-referrer"
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups" />
      )}
    </div>
  );
}
