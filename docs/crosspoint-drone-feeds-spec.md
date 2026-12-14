# Spec for the Crosspoint bot: drone-planning feeds

From Ewan (14 Dec 2026): "crosspoint should have up to date information." The search drone planner (WispAyr/search-surface) now reads wind, weather warnings and NOTAMs from Crosspoint. This spec covers what is still missing or stale. Read-only feeds, no TX, nothing here touches the radio plane.

## 0. How search reads Crosspoint today (no change needed)
- **Transport:** HTTP GET on crosspoint-public-cache, http://127.0.0.1:47920 (loopback on big-server, keyless, 5-min-ish TTL per route). Search does not need a crosspointd token for this; its crosspointd token stays publish-only.
- **Routes in use:** /metar (9 Scottish stations: EGPK EGPF EGPH EGPD EGPE EGEO EGPO EGPA EGPB), /taf/{ICAO}, /warnings/geo, /notams.
- Any new feed below should be a public-cache route in the same style (allowlisted, sanitised, attribution block, ttl) **and** a crosspointd data channel (schema@version) so WS subscribers see it too. Every payload must carry its own freshness fields (see "Freshness contract").

## 1. Findings: what Crosspoint has now (checked live 14 Dec 2026 ~01:15 GMT, read-only)
| Need | Present? | Detail |
|---|---|---|
| METAR | Yes, fresh | /metar: 9 Scottish stations, issued_utc, wind dir/speed/gust (KT). Surface only. |
| TAF | Yes | /taf/{ICAO}: periods with wind_dir, wind_kt, gust_kt, max_gust_kt, issued. |
| NOTAMs | **Yes, already** | /notams (siphon /api/aviation/notams): NATS PIB (origin nats, https://pibs.nats.co.uk/operational/pibs/PIB.xml), 1,207 NOTAMs, fetched_at / pib_issued present (PIB issued 01:00Z, fetched 01:13Z). Positioned (lat, lon, radius_nm), q_code, lower/upper, valid_from/to (YYMMDDhhmm), military/service/outage flags. |
| Met Office warnings (text) | Yes, fresh | /metoffice/warnings updated 01:10Z, but fixed to location "south_uk" (regions se, sw, ee, …); no Scottish region codes, no ?location= (public-cache rejects query params). |
| Met Office warnings (geometry) | **STALE** | /warnings/geo "updated": 2026-12-12T10:06Z (about 39 h old), 3 synthetic council-boundary fallback features (id synth:*), no issued/valid_to. This is the feed the planner needs for "is this point under a warning". Siphon's own /api/warnings/geo returns the same stale timestamp, so the refresh is stuck upstream of public-cache. |
| Wind forecast at height | **No** | /weather/{ayr,prestwick}: forecast null, _stale true for forecast/marine/air_quality (siphon's Open-Meteo job not producing). /wind is energy generation (502 upstream unavailable). /outlook/wind-aloft/{region} is ADS-B derived (insufficient aircraft; "no_solution"), not a forecast. |
| UK airspace boundaries (FRZ/ATZ/restricted/danger/CTR/MATZ) | **No** | No airspace route in siphon, public-cache or siphon.json. Search uses a static local file (estate dataset dated 2026-07-31 + FRZ runway zones built from OurAirports thresholds). |

## 2. (a) UK airspace feed for drones
**Purpose:** current permanent UAS restrictions and aviation airspace as polygons, refreshed each AIRAC cycle.

**Authoritative source (recommended): NATS UK AIS "UAS Flight Restrictions" digital dataset**
- Published at https://nats-uk.ead-it.com/cms-nats/opencms/en/Publications/digital-datasets/ ("UAS Flight Restrictions", regular dataset, re-issued every 28-day AIRAC cycle; next effective dates on that page: 26/11/2026 and 24/12/2026). It is the digital form of UK AIP ENR 5.1 and includes the aerodrome Flight Restriction Zones (ATZ + 5 km x 1 km runway protection zones; FRZ is up to 2,000 ft above aerodrome level) and the other permanent drone restrictions (prohibited/restricted/danger areas).
- Licence: "© Copyright NATS Limited 2026". **I could not confirm re-use terms.** The Crosspoint bot should read the dataset terms / the "Digital Dataset Evaluation Site" terms and, if needed, ask NATS AIS (contact details are on that page). Do not publish the raw dataset outside Ewan's own services until the terms are known. Internal use inside Ewan's Crosspoint is the intended scope.
- Format/access: downloadable file per cycle from the page (the dataset specification is on the same page). The bot needs to confirm the file format (AIXM/GeoJSON/shape) and whether a scripted download needs a login.
- Additional ATZ/CTR/MATZ boundaries (not only UAS zones) are in the UK AIP ENR 2.x; the same digital-datasets page has the full set.

**Alternatives checked**
- openAIP (https://www.openaip.net/legal, exports at /data/exports): CC BY-NC 4.0, attribution required, **non-commercial only**. Fine for a free internal tool, not for anything WispAyr sells. Community data, not an authoritative AIRAC source. Use only as a gap-filler.
- CAA / Drone Assist: Drone Assist (now run by Altitude Angel; free app) has no open public data download that I could find. Altitude Angel has a developer API (commercial terms; not checked).
- OurAirports (public domain): runway thresholds only. Good for building FRZ RPZs, which search already does today.

**Proposed subject/schema**
- channel: air.uk.airspace@1 (published by siphon-adapter or a small crosspoint-airspace service, one value per AIRAC cycle plus a heartbeat).
- public-cache route: GET /airspace/uk?bbox=w,s,e,n (GeoJSON FeatureCollection clipped to bbox, max 2 MB) and GET /airspace/uk/meta (no geometry).
- value: { schema:"air.uk.airspace@1", source:"NATS UK AIS UAS Flight Restrictions", cycle:"2026-12-24", effective_from, effective_to, fetched_at, checksum, features:[{ id, name, kind:"FRZ"|"FRZ_RPZ"|"ATZ"|"CTR"|"MATZ"|"RESTRICTED"|"DANGER"|"PROHIBITED", icao?, lower:{ft,ref:"AGL"|"AMSL"|"SFC"}, upper:{ft,ref}, geometry:Polygon|MultiPolygon (lon,lat WGS84), authority?, contact?, hours? }] }
- **Refresh:** poll the NATS page daily for a new cycle; fetch when a new cycle appears; publish heartbeat every 15 min with {cycle, fetched_at}. Alert (dispatch.health style) if no new cycle is found within 3 days of its effective date.
- **Freshness contract:** fetched_at, cycle, effective_to. Consumers mark stale if now > effective_to + 2 days.

## 3. (b) UK NOTAM feed
**Already exists** (/notams, NATS PIB). Feasible improvements, in priority order:
1. **Fix freshness reporting:** keep fetched_at, pib_issued, add pib_age_s and stale boolean computed by Crosspoint (stale = pib_issued older than 3 h). Search currently computes this itself.
2. **Pre-parse geometry:** many drone-relevant NOTAMs carry the real shape only in the text (polygon "WI AREA BOUNDED BY 522852N 0015455W - …" or "WI 1.65NM RADIUS OF 523022N 0015244W"); the Q-line circle is coarse. Add geometry: { type:"Polygon"|"Circle", coordinates | center+radius_m, exact:boolean } server-side so every client does not re-parse text.
3. **Filter route:** GET /notams?bbox=w,s,e,n&kind=uas (or &q=QR,QW) so clients need not download the 700 KB UK-wide list. Keep the existing unfiltered route.
4. Normalise validity to ISO 8601 (valid_from, valid_to, estimated:boolean, permanent:boolean) instead of YYMMDDhhmm strings.
- **Source/licence:** NATS PIB XML is public (pibs.nats.co.uk operational PIB), the same data as the NATS contingency briefing service; the NATS "Terms and Conditions" page applies and was not retrievable during this check (404). The bot should confirm terms before exposing /notams beyond loopback. It is a contingency/briefing product: say "advisory only" in the attribution. There is no other legitimate free UK NOTAM source with a stable API; EAD/AIS official briefing needs registration.

## 4. (c) Wind forecast at heights (recommended: Crosspoint owns it)
Today search reads surface METAR/TAF from Crosspoint and scales to flight height with a power law (alpha 0.22, labelled as an estimate). A real forecast at 10/80/120 m would remove that.
- **Fix first:** siphon's /api/weather/{location} forecast is null/_stale for every location (Open-Meteo job); restoring it gives a point forecast, but only for named places.
- **Proposed route:** GET /wind/forecast?lat=&lon=&heights=10,80,120&hours=6 (public-cache, accepts only those three query keys, lat/lon rounded to 0.05 and clamped to the UK/Ireland box).
- **Upstream:** Open-Meteo (https://api.open-meteo.com/v1/forecast hourly wind_speed_10m/80m/120m, wind_direction_10m/80m, wind_gusts_10m). Licence: free for non-commercial use, attribution required, CC BY 4.0 data; commercial needs a paid plan; **confirm which applies to WispAyr's use**. Alternative that is open and national: Met Office DataHub site-specific/atmospheric (account + API key needed; free tier limits).
- **Subject:** weather.wind.point@1: { lat, lon, model, fetched_at, hours:[{ t, wind_ms:{h10,h80,h120}, dir_deg:{h10,h80}, gust_ms:h10 }] }.
- **Refresh:** cache per 0.05° cell for 10 min; request on demand (public-cache) with a max of ~60 cells/hour. No broadcast channel needed.
- **Freshness contract:** fetched_at and model_run time; stale if model_run older than 6 h.

## 5. (d) Met Office warnings by point
- Fix the stuck /warnings/geo refresh (see findings) and make it carry the real warning polygons with issued, valid_from, valid_to, severity, weather type, instead of synth:* council fallbacks. Add GET /warnings/at?lat=&lon= returning the active warnings covering a point (small payload). The /metoffice/warnings route also needs an Ayrshire/Strathclyde option (region code st) instead of south_uk only.

## 6. Freshness contract (all feeds)
Every value and every HTTP response carries: fetched_at (ISO UTC, when Crosspoint got it), source_issued_at (the source's own timestamp), max_age_s (what Crosspoint considers fresh), stale (boolean, computed by Crosspoint). The planner shows source and age for each input and falls back loudly (never silently) when a feed is stale or missing; publishing these fields means it does not have to guess.

## 7. Order of work (suggested)
1. Unstick /warnings/geo and weather forecast (small, restores existing promised data).
2. /notams freshness + geometry + bbox filter (small, data already there).
3. UK airspace feed from the NATS UAS Flight Restrictions dataset (needs licence check).
4. /wind/forecast route (needs Open-Meteo licence decision).
