"use client";
// HLS player for an assigned drone (native HLS on Safari, hls.js elsewhere).
import { useEffect, useRef, useState } from "react";

export function DroneLiveFeed({ src }: { src: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [state, setState] = useState("connecting");
  useEffect(() => {
    const v = ref.current; if (!v) return;
    let hls: any = null; let cancelled = false;
    if (v.canPlayType("application/vnd.apple.mpegurl")) { v.src = src; v.play().catch(() => {}); }
    else {
      import("hls.js").then(({ default: Hls }) => {
        if (cancelled || !Hls.isSupported()) { setState("unsupported"); return; }
        hls = new Hls({ liveSyncDurationCount: 2, xhrSetup: (x: XMLHttpRequest) => { x.withCredentials = true; } });
        hls.on(Hls.Events.MANIFEST_PARSED, () => { setState("live"); v.play().catch(() => {}); });
        hls.on(Hls.Events.ERROR, (_: any, d: any) => { if (d.fatal) { setState("offline"); setTimeout(() => hls && hls.loadSource(src), 5000); } });
        hls.loadSource(src); hls.attachMedia(v);
      });
    }
    v.onplaying = () => setState("live");
    return () => { cancelled = true; if (hls) hls.destroy(); v.removeAttribute("src"); v.load(); };
  }, [src]);
  return (
    <div className="relative bg-black rounded overflow-hidden aspect-video">
      <video ref={ref} muted playsInline controls className="w-full h-full object-contain" />
      <span className={"absolute top-1 left-1 text-[9px] px-1 rounded " + (state === "live" ? "bg-red-600 text-white" : "bg-surface-700 text-fg-3")}>{state === "live" ? "● LIVE" : state}</span>
    </div>
  );
}
