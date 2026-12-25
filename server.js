/* server.js — FlightWall Web entry point.
 *
 * Modular by design: each feature lives in lib/ and gets its own /api route.
 * Adding something later = add a lib file + an app.get() here. That's it.
 *
 *   GET /                      the wall (public/v3.html)
 *   GET /api/client-config     safe settings the browser needs (map, radar)
 *   GET /api/overhead          live planes from your tar1090 antenna
 *   GET /api/poster            nearest airliner overhead, for the poster panel
 *   GET /api/calendar          flight cards for the people in config.js
 *   GET /api/meta              airline / aircraft name tables for the UI
 *   GET /api/health            quick status for troubleshooting
 */

/* Timestamp every log line in your time zone (config.js timeZone), so a
 * problem can be placed in time from the log. */
const LOG_TZ = require("./config").timeZone || "America/New_York";
const LOG_ZONE = new Date().toLocaleString("en-US", { timeZone: LOG_TZ, timeZoneName: "short" }).split(" ").pop();
for (const level of ["log", "warn", "error"]) {
	const orig = console[level].bind(console);
	console[level] = (...args) => {
		const ts = new Date().toLocaleString("sv-SE", { timeZone: LOG_TZ });
		orig(`${ts} ${LOG_ZONE === "EST" || LOG_ZONE === "EDT" ? "ET" : LOG_ZONE}`, ...args);
	};
}

const path = require("path");
const express = require("express");

const cfg = require("./config");
cfg.people = (cfg.people || []).filter((p) => p && p.name)
	.map((p, i) => ({ ...p, id: p.id || `person${i + 1}`,
		// Calendar apps hand out webcal:// links; they're plain https underneath.
		icsUrl: String(p.icsUrl || "").trim().replace(/^webcal:\/\//i, "https://") }));
// The METAR airport also feeds the weather card's sky and the today's high/low.
if (cfg.metarAirport && !(cfg.wxAirports && cfg.wxAirports.length)) cfg.wxAirports = [cfg.metarAirport];
// Free, keyless flight states (the paid option is not part of this copy).
if (cfg.useEvidenceStates == null) cfg.useEvidenceStates = true;
const overhead = require("./lib/overhead");
const calendar = require("./lib/calendar");
const aeroapi = require("./lib/aeroapi");
const tracked = require("./lib/tracked");
const taf = require("./lib/taf");
const freeroutes = require("./lib/freeroutes");
const airports = require("./lib/airports");
const eta = require("./lib/eta");
const livestatus = require("./lib/livestatus");
const flightstate = require("./lib/flightstate");
const geo = require("./lib/geo");
const census = require("./lib/census");
const acdb = require("./lib/acdb");
const sightings = require("./lib/sightings");
const { AIRLINE_NAMES, AIRCRAFT_TYPES, ICAO_IATA_AIRLINE, callsignToIata, callsignToNumber } = require("./lib/airlines");

const app = express();
app.use(express.json());

/* ---- Passcode for visitors from outside your home -------------------------
 * Set remoteAccessPassword in config.js to require a passcode from anyone who
 * is not on your own network. Your own WiFi and the screen plugged into the
 * Pi are never asked. A request counts as "outside" if it came through a
 * proxy or tunnel (it carries X-Forwarded-For) or from a public IP address.
 * Leave remoteAccessPassword empty if the wall is only used at home. */
function fromOutside (req) {
	if (req.headers["x-forwarded-for"] || req.headers["forwarded"]) return true;
	const ip = String(req.socket.remoteAddress || "").replace(/^::ffff:/, "");
	return !(ip === "::1" || /^127\./.test(ip) || /^10\./.test(ip) || /^192\.168\./.test(ip) ||
		/^172\.(1[6-9]|2\d|3[01])\./.test(ip) || /^(fc|fd|fe80)/i.test(ip));
}
app.use((req, res, next) => {
	const pw = cfg.remoteAccessPassword;
	if (!pw || !fromOutside(req)) return next();
	const m = (req.headers.authorization || "").match(/^Basic (.+)$/);
	if (m) {
		const decoded = Buffer.from(m[1], "base64").toString("utf8");
		const pass = decoded.slice(decoded.indexOf(":") + 1);
		if (pass === pw) return next();
	}
	res.set("WWW-Authenticate", 'Basic realm="FlightWall"');
	return res.status(401).send("Passcode required.");
});

/* "/" is the wall. */
app.get("/", (req, res) => res.sendFile(path.join(__dirname, "public", "v3.html")));

/* Static files.
 * no-cache on html/js/css: the browser must revalidate every load. On a LAN
 * that is free, and it removes a whole class of bug where the kiosk keeps
 * serving code that was replaced under it. Images and style JSON still cache
 * normally — they are big and they rarely change. */
app.use(express.static(path.join(__dirname, "public"), {
	etag: true,
	lastModified: true,
	setHeaders: (res, filePath) => {
		if (/\.(html|js|css)$/i.test(filePath)) {
			res.setHeader("Cache-Control", "no-cache, must-revalidate");
		}
	}
}));

/* ---- Settings the browser is allowed to see ------------------------------ */
app.get("/api/client-config", (req, res) => {
	res.json({
		lat: cfg.lat,
		lon: cfg.lon,
		defaultZoom: cfg.defaultZoom || 14,
		viewAcrossNm: cfg.viewAcrossNm || 4,
		viewOffsetPx: cfg.viewOffsetPx != null ? cfg.viewOffsetPx : null,
		showHomeMarker: cfg.showHomeMarker !== false,

		// VFR Terminal Area Chart base map
		vfrChartUrl: cfg.vfrChartUrl || null,
		vfrMaxNativeZoom: cfg.vfrMaxNativeZoom || 14,
		vfrInvert: cfg.vfrInvert !== false,

		// NOAA radar overlay
		radarWmsUrl: cfg.radarWmsUrl || null,
		radarWmsLayers: cfg.radarWmsLayers || "0",
		radarOpacity: cfg.radarOpacity != null ? cfg.radarOpacity : 0.55,

		// Flight-card mini-map basemap. Defaults (set in cards.js) are Esri's
		// keyless dark canvas. Set cardLabelsUrl: false in config.js to drop
		// the place-name layer.
		cardBaseUrl: cfg.cardBaseUrl || null,
		cardLabelsUrl: cfg.cardLabelsUrl !== undefined ? cfg.cardLabelsUrl : null,

		overheadRefreshSeconds: cfg.overheadRefreshSeconds || 3,
		calendarPollSeconds: cfg.calendarPollSeconds || 60,
		radarRefreshMinutes: cfg.radarRefreshMinutes || 5,
		units: cfg.units || "imperial",
		labelsDefaultOn: cfg.labelsDefaultOn !== false,
		planeIconSize: cfg.planeIconSize || 56,
		planeLabelFontPx: cfg.planeLabelFontPx || 18,
		planeOutlineColor: cfg.planeOutlineColor || "#ffffff",
		colorBy: cfg.colorBy || "airline",
		trackedEnabled: cfg.useEvidenceStates === true || aeroapi.hasKey(cfg),
		trackedMax: cfg.trackedMax || 3,
		wxEnabled: (cfg.wxAirports || []).length > 0,
		wxPollSeconds: (cfg.wxRefreshMinutes || 10) * 60,
		wxStyle: cfg.wxStyle || "taf",
		// Route labels need a key ONLY on the paid source; the free one works
		// with no key at all.
		routeLookupEnabled: (cfg.routeSource || "free") === "free" || aeroapi.hasKey(cfg),
		showRouteInLabels: cfg.showRouteInLabels !== false,
		routeLookupMaxAircraft: cfg.routeLookupMaxAircraft || 40,
		routeRefreshSeconds: cfg.routeRefreshSeconds || 20,
		aeroRefreshMinutes: cfg.aeroRefreshMinutes || 3,
		// The v3 wall reads these (defaults = how the wall looked before they existed).
		v3: {
			timeZone: cfg.timeZone || "America/New_York",
			title: cfg.wallTitle || "FlightWall",
			background: Object.assign({ mode: "auto", color: null, photo: null }, cfg.background || {}),
			cards: Object.assign({ people: true, clock: true, weather: true, metar: true }, cfg.cards || {}),
			metarAirport: String(cfg.metarAirport || (cfg.wxAirports || [])[0] || "").toUpperCase() || null,
			santa: cfg.santa !== false,
			santaStop: cfg.santaStop || null,
			mapTiles: cfg.mapTileUrl || "https://tile.openstreetmap.org/{z}/{x}/{y}.png"
		},
		// Display settings. /api/client-config is an allowlist, so a
		// setting that isn't listed here is simply invisible to the browser.
		showPlaneList: cfg.showPlaneList === true,
		planeListAfterHours: cfg.planeListAfterHours || 24,
		posterRefreshSeconds: cfg.posterRefreshSeconds || 10,
		posterMetarStation: cfg.posterMetarStation || cfg.metarAirport || null,
		people: cfg.people.map((p) => ({ id: p.id, name: p.name }))
	});
});

/* ---- Live planes from the antenna ---------------------------------------- */
app.get("/api/overhead", async (req, res) => {
	try {
		const data = await overhead.fetchOverhead(cfg);
		res.json(data);
	} catch (err) {
		res.status(502).json({ error: err.message, aircraft: [] });
	}
});

/* ---- Poster: the airliner closest overhead --------------------------------
 * Drives the wall's left panel. census.js ranks the identified airline traffic
 * by distance and remembers the last one it fully knew, so a contact with no
 * callsign — and a large share of them have none — can never blank the poster.
 *
 * Note this refreshes the antenna snapshot itself rather than relying on the
 * browser having just hit /api/overhead. */
app.get("/api/poster", async (req, res) => {
	try {
		const snap = await overhead.fetchOverhead(cfg);
		const out = await census.poster(cfg, snap);
		// The >24h "planes around me" table rides along on this same call —
		// it is the same ranking, so it costs nothing extra.
		out.nearby = census.nearby(cfg, snap, cfg.planeListRows || 8);
		// Ship the placement numbers with the payload so the frontend never
		// hard-codes them — they're config, and belong in config.js.
		out.layout = {
			blockWidthPct: cfg.posterBlockWidthPct != null ? cfg.posterBlockWidthPct : 25,
			planeWidthPct: cfg.posterPlaneWidthPct != null ? cfg.posterPlaneWidthPct : 90,
			planeYPct: cfg.posterPlaneYPct != null ? cfg.posterPlaneYPct : 50,
			planeRotateDeg: cfg.posterPlaneRotateDeg != null ? cfg.posterPlaneRotateDeg : 0,
			dayFilter: cfg.posterDayFilter || "brightness(1.02) saturate(1.06) hue-rotate(-6deg)",
			nightFilter: cfg.posterNightFilter || "brightness(.42) saturate(.68) hue-rotate(206deg) contrast(1.08)"
		};
		res.json(out);
	} catch (err) {
		// 200 on purpose. An error here must leave the wall showing whatever
		// it already has, not trip the frontend into an error state.
		res.status(200).json({ ok: false, reason: err.message, poster: null });
	}
});

/* ---- People's flight cards ---------------------------------------------- */
app.get("/api/calendar", async (req, res) => {
	const results = [];
	for (const person of cfg.people) {
		try {
			results.push(await calendar.getPersonData(cfg, person));
		} catch (err) {
			results.push({
				id: person.id, name: person.name, configured: true,
				active: null, next: null, error: err.message
			});
		}
	}
	res.json({ people: results, updatedAt: Date.now() });
});

/* ---- METAR/TAF weather for the left panel -------------------------------- */
app.get("/api/wx", async (req, res) => {
	try {
		res.json(await taf.getData(cfg));
	} catch (err) {
		res.status(502).json({ airports: [], error: err.message });
	}
});

/* ---- v3: Santa's route (lib/santa.js), Dec 24 only on the wall ------------ */
app.get("/api/santa", async (req, res) => {
	try { res.json(await require("./lib/santa").getRoute(cfg)); }
	catch (err) { res.status(502).json({ destinations: [], error: err.message }); }
});

/* ---- v3: today's high/low so far at the home station ---------------------- */
app.get("/api/wx/today", async (req, res) => {
	try {
		res.json(await taf.getToday(cfg, req.query.icao));
	} catch (err) {
		res.status(502).json({ highC: null, lowC: null, error: err.message });
	}
});

/* ---- v3: the planes nearest the house, ready to show ----------------------
 * Antenna snapshot (free, local) → nearest airliners → route from adsbdb,
 * checked against each plane's position, heading and climb/descent (see
 * lib/freeroutes.js). A plane whose route doesn't check out comes back with
 * route:null and the wall shows airline and type only.
 * adsbdb is asked at most once per callsign per day, so polling this every
 * few seconds costs nothing beyond the first sighting of each flight. */
const COMPASS = ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"];
function compassWord (deg) { return COMPASS[Math.round(((deg % 360) + 360) % 360 / 45) % 8]; }
function nmBetween (aLat, aLon, bLat, bLon) { return eta.haversineNm(aLat, aLon, bLat, bLon); }
function bearingFrom (aLat, aLon, bLat, bLon) {
	const r = Math.PI / 180;
	const y = Math.sin((bLon - aLon) * r) * Math.cos(bLat * r);
	const x = Math.cos(aLat * r) * Math.sin(bLat * r) - Math.sin(aLat * r) * Math.cos(bLat * r) * Math.cos((bLon - aLon) * r);
	return (Math.atan2(y, x) / r + 360) % 360;
}
/* What the v3 wall may show; every switch has a default, so an old config.js
 * keeps working. See config.example.js for what each one means. */
function wallOpts () {
	const x = cfg.extras || {};
	const on = (v) => v !== false;
	return {
		radiusNm: cfg.radiusNm || 50,
		maxAltitudeFt: cfg.maxAltitudeFt || 60000,
		// GA: "all", "off", or a number = only GA above that many feet
		ga: cfg.showGA == null ? "all" : cfg.showGA,
		cargo: on(cfg.showCargo),
		extras: {
			rareBorder: on(x.rareBorder), emergencyBanner: on(x.emergencyBanner),
			medevacPolice: on(x.medevacPolice), dailyTally: on(x.dailyTally),
			highlightGlow: on(x.highlightGlow)
		},
		highlight: (cfg.highlightAirlines || []).map((c) => String(c).toUpperCase())
	};
}
app.get("/api/nearby", async (req, res) => {
	try {
		const o = wallOpts();
		const snap = await overhead.fetchOverhead(cfg);
		sightings.remember(snap.aircraft);
		const home = { lat: cfg.lat, lon: cfg.lon };
		const n = Math.min(parseInt(req.query.n, 10) || 3, 6);
		const inRange = (snap.aircraft || [])
			.filter((a) => !a.onGround && a.lat != null)
			.map((a) => ({ a, nm: nmBetween(home.lat, home.lon, a.lat, a.lon) }))
			.filter((x) => x.nm <= o.radiusNm && (x.a.altitude == null || x.a.altitude <= o.maxAltitudeFt));
		const tally = o.extras.dailyTally ? sightings.tally(cfg, inRange.map((x) => x.a)) : null;
		const alerts = o.extras.emergencyBanner ? inRange.filter((x) => sightings.emergency(x.a)).map(({ a, nm }) => ({
			...sightings.emergency(a), callsign: a.callsign || a.registration || a.hex,
			airlineIata: callsignToIata(a.callsign || "") || null,
			altitude: a.altitude, distanceMi: Math.round(nm * 1.15078 * 10) / 10,
			direction: compassWord(bearingFrom(home.lat, home.lon, a.lat, a.lon))
		})) : [];
		const big = (k) => k === "airline" || k === "cargo";
		const ranked = inRange
			.map((x) => ({ ...x, kind: sightings.kindOf(x.a) }))
			.filter((x) => x.a.callsign || x.kind === "ga")
			.filter((x) => x.kind !== "cargo" || o.cargo)
			.filter((x) => x.kind !== "ga" || o.ga === "all" ||
				(typeof o.ga === "number" && x.a.altitude != null && x.a.altitude >= o.ga))
			// Airliners first (that's what the wall is for), nearest first.
			.sort((x, y) => (big(y.kind) - big(x.kind)) || (x.nm - y.nm))
			.slice(0, n);

		// Routes only exist for airline callsigns; never look a tail up as one.
		const css = ranked.filter((x) => big(x.kind)).map((x) => x.a.callsign.toUpperCase());
		const pos = {};
		for (const { a } of ranked) {
			if (!a.callsign) continue;
			pos[a.callsign.toUpperCase()] = { lat: a.lat, lon: a.lon, track: a.track,
				verticalRate: a.verticalRate, altitude: a.altitude, onGround: a.onGround };
		}
		const routes = css.length ? await freeroutes.getRoutes(cfg, css, pos) : {};

		const planes = ranked.map(({ a, nm, kind }) => {
			const cs = (a.callsign || a.registration || a.hex).toUpperCase();
			const iata = big(kind) ? (callsignToIata(cs) || null) : null;
			const r = routes[cs] || null;
			const vr = a.verticalRate;
			const gs = a.gs;
			let etaMin = null;
			if (r && r.phase === "landing" && r.destination.lat != null && gs > 60) {
				etaMin = Math.max(1, Math.round(nmBetween(a.lat, a.lon, r.destination.lat, r.destination.lon) / gs * 60));
			}
			const ap = (x) => x ? { code: x.code, city: x.city, name: x.name, lat: x.lat, lon: x.lon } : null;
			const ga = kind === "ga" ? sightings.gaInfo(cfg, a) : null;
			const sp = o.extras.medevacPolice ? sightings.special(cfg, a) : null;
			return {
				hex: a.hex, callsign: cs, kind,
				airlineIata: iata,
				airlineName: (iata && AIRLINE_NAMES[iata]) || null,
				flightNumber: big(kind) ? (callsignToNumber(cs) || null) : null,
				type: a.type || null,
				typeName: (ga && ga.name) || (a.type && AIRCRAFT_TYPES[a.type]) || a.type || null,
				registration: a.registration || null,
				ga: ga ? { label: ga.label, icon: ga.icon } : null,
				inPattern: sightings.inPattern(cfg, a),
				rare: o.extras.rareBorder && sightings.isRare(cfg, a),
				special: sp,
				emergency: sightings.emergency(a),
				highlight: o.extras.highlightGlow && !!iata && o.highlight.includes(iata),
				altitude: a.altitude, verticalRate: vr,
				trend: vr == null ? null : (vr <= -300 ? "descending" : (vr >= 300 ? "climbing" : "level")),
				gs, mph: gs != null ? Math.round(gs * 1.15078) : null, track: a.track,
				lat: a.lat, lon: a.lon,
				distanceMi: Math.round(nm * 1.15078 * 10) / 10,
				direction: compassWord(bearingFrom(home.lat, home.lon, a.lat, a.lon)),
				route: r ? { origin: ap(r.origin), destination: ap(r.destination), phase: r.phase } : null,
				etaMin
			};
		});
		res.json({ now: Date.now(), source: overhead.status().source || null, planes, alerts, tally });
	} catch (err) {
		res.status(502).json({ planes: [], error: err.message });
	}
});

/* ---- Ad-hoc METARs (active flight's dep/arr strip) ----------------------- */
app.get("/api/metars", async (req, res) => {
	try {
		const ids = String(req.query.ids || "").split(",").slice(0, 4);
		res.json({ airports: await taf.getMetars(cfg, ids) });
	} catch (err) {
		res.status(502).json({ airports: [], error: err.message });
	}
});

/* ---- User-entered tracked flights (phone entry) -------------------------- */
app.get("/api/tracked", async (req, res) => {
	try {
		res.json(await tracked.getData(cfg));
	} catch (err) {
		res.status(500).json({ tracked: [], error: err.message });
	}
});
app.post("/api/tracked", async (req, res) => {
	try {
		const listed = await tracked.add(cfg, req.body.ident, req.body.label);
		res.json({ ok: true, tracked: listed });
	} catch (err) {
		res.status(err.status || 500).json({ ok: false, error: err.message });
	}
});
app.delete("/api/tracked/:id", (req, res) => {
	res.json({ ok: true, tracked: tracked.remove(req.params.id) });
});

/* ---- Flight-plan path for the card's little route map --------------------
 * Sources, in order — the free ones first, so a normal flight costs nothing:
 *   1. "plan"  filed flight plan from AeroAPI (the real dog-legged track, and
 *              the only paid step here). Re-checked every 30 min so a divert
 *              redraws the line. Set useAeroFlightPlan: false to skip it.
 *   2. "arc"   great-circle between the two airports, using the offline
 *              OurAirports database on the Pi — free, instant, no quota.
 *   3. "arc"   airport coordinates from adsb.im's route service — free.
 *   4. "arc"   AeroAPI's airports endpoint — paid, and now a last resort. */
app.get("/api/path/:ident", async (req, res) => {
	const oCode = req.query.o || null, dCode = req.query.d || null;

	if (cfg.useAeroFlightPlan !== false) {
		const fixes = await aeroapi.getRoutePath(cfg, req.params.ident, req.query.fa || null);
		if (fixes && fixes.length >= 2) return res.json({ fixes, source: "plan" });
	}

	// 2 — offline database
	let [o, d] = await Promise.all([airports.lookup(cfg, oCode), airports.lookup(cfg, dCode)]);
	if (o && d) return res.json({ fixes: aeroapi.greatCirclePoints(o, d), source: "arc", via: "local" });

	// 3 — coordinates that come free with the route lookup
	const free = await freeroutes.getRouteCoords(cfg, req.params.ident,
		parseFloat(req.query.lat), parseFloat(req.query.lon));
	if (free) return res.json({ fixes: aeroapi.greatCirclePoints(free.origin, free.destination), source: "arc", via: "adsb.im" });

	// 4 — paid fallback
	if (!o) o = await aeroapi.getAirportCoords(cfg, oCode);
	if (!d) d = await aeroapi.getAirportCoords(cfg, dCode);
	if (o && d) return res.json({ fixes: aeroapi.greatCirclePoints(o, d), source: "arc", via: "aeroapi" });

	res.json({ fixes: [], source: "none" });
});

/* ---- Diagnostic: card state, free vs paid --------------------------------
 * /api/cardstate-debug — for each person, what the card shows RIGHT NOW
 * (whichever engine is active) beside what the free evidence engine would
 * decide. Watch these agree across a few legs, then set
 * useEvidenceStates: true and the AeroAPI status poller stops being used. */
app.get("/api/cardstate-debug", async (req, res) => {
	const out = [];
	for (const p of cfg.people) {
		const data = await calendar.getPersonData(cfg, p);
		const f = (data && data.active) || null;
		let free = null;
		if (f) {
			free = await calendar.peekEvidence(cfg, {
				ident: f.ident,
				scheduledDeparture: f.scheduledDeparture,
				scheduledArrival: f.scheduledArrival
			});
		}
		out.push({
			person: p.name,
			ident: f ? f.ident : null,
			current: f ? {
				engine: cfg.useEvidenceStates === true ? "evidence (free)" : "aeroapi (paid)",
				status: f.status, airborne: !!f.airborne, arrived: !!f.arrived,
				state: f.state || null
			} : null,
			evidence: free,
			agree: (f && free) ? (!!f.airborne === !!free.airborne && !!f.arrived === !!free.arrived) : null
		});
	}
	res.json({
		now: new Date().toISOString(),
		useEvidenceStates: cfg.useEvidenceStates === true,
		people: out,
		remembered: flightstate.debugDump(cfg).length
	});
});

/* ---- Diagnostic: offline place-name lookup -------------------------------
 * /api/geo-debug                     -> is the database loaded?
 * /api/geo-debug?lat=39.7&lon=-84.0  -> what would "flying over" say here? */
app.get("/api/geo-debug", async (req, res) => {
	const out = { database: geo.status() };
	const lat = parseFloat(req.query.lat), lon = parseFloat(req.query.lon);
	if (!isNaN(lat) && !isNaN(lon)) {
		out.query = { lat, lon };
		out.result = await geo.nearest(cfg, lat, lon);
	}
	out.database = geo.status();
	res.json(out);
});

/* ---- Diagnostic: the state machine's memory ------------------------------ */
app.get("/api/flightstate-debug", (req, res) => {
	res.json({ now: new Date().toISOString(), legs: flightstate.debugDump(cfg) });
});

/* ---- Diagnostic: free flight detection, in shadow mode -------------------
 * /api/livestatus-debug              -> every flight on today's schedule
 * /api/livestatus-debug?ident=JBU595 -> one flight
 *
 * Runs the free detection alongside AeroAPI and shows both, so you can
 * confirm they agree on real flights BEFORE anything depends on it. Nothing
 * in the app uses this yet — it changes no behaviour. */
app.get("/api/livestatus-debug", async (req, res) => {
	const out = [];

	if (req.query.ident) {
		const s = await livestatus.lookup(cfg, req.query.ident);
		return res.json({ now: new Date().toISOString(), flights: [{ ident: req.query.ident, free: s }] });
	}

	for (const p of cfg.people) {
		const data = await calendar.getPersonData(cfg, p);
		const f = (data && data.active) || null;
		const ident = f ? f.ident : (data && data.next ? data.next.ident : null);
		if (!ident) { out.push({ person: p.name, ident: null, note: "nothing scheduled" }); continue; }

		const free = await livestatus.lookup(cfg, ident);
		out.push({
			person: p.name,
			ident,
			callsign: free ? free.callsign : null,
			free: free ? {
				found: free.found, source: free.source, airborne: free.airborne,
				onGround: free.onGround, phase: livestatus.phaseOf(free, f && f.scheduledDeparture),
				registration: free.registration, type: free.type,
				groundspeed: free.groundspeed, altitude: free.altitude
			} : null,
			aeroapi: f ? {
				airborne: !!f.airborne, arrived: !!f.arrived,
				status: f.status || null,
				groundspeed: f.live ? f.live.groundspeed : null,
				altitude: f.live ? f.live.altitude : null
			} : null,
			agree: (f && free) ? (!!f.airborne === !!free.airborne) : null
		});
	}

	res.json({ now: new Date().toISOString(), cache: livestatus.cacheStats(), flights: out });
});

/* ---- Diagnostic: computed ETA vs AeroAPI's -------------------------------
 * /api/eta-debug — for every flight currently in the air, shows FlightAware's
 * arrival estimate beside the one we compute for free, and the gap between
 * them. Use this to tune etaTerminalMinutes / etaTaxiMinutes in config.js
 * BEFORE removing the AeroAPI key, while there's still something to check
 * against. A positive `diffMin` means our estimate is later than theirs. */
app.get("/api/eta-debug", async (req, res) => {
	const out = [];
	for (const p of cfg.people) {
		const data = await calendar.getPersonData(cfg, p);
		const f = data && data.active;
		if (!f || !f.live) continue;
		const dest = await eta.destinationCoords(cfg, f);
		const est = dest ? eta.estimate(cfg, f.live, dest) : null;
		out.push({
			person: p.name,
			ident: f.ident,
			route: f.routeAbbr,
			airborne: !!f.airborne,
			groundspeed: f.live.groundspeed,
			remainingNm: est ? est.remainingNm : null,
			method: est ? est.method : null,
			aeroEta: f.etaSource === "computed" ? null : (f.eta ? new Date(f.eta).toISOString() : null),
			computedEta: est ? new Date(est.etaMs).toISOString() : null,
			aeroMinutes: (f.etaSource !== "computed" && f.eta) ? Math.round((f.eta - Date.now()) / 60000) : null,
			computedMinutes: est ? est.minutes : null,
			diffMin: (f.etaSource !== "computed" && f.eta && est)
				? Math.round((est.etaMs - f.eta) / 60000) : null
		});
	}
	res.json({
		now: new Date().toISOString(),
		tunables: {
			etaTerminalNm: cfg.etaTerminalNm ?? 100,
			etaTerminalMinutes: cfg.etaTerminalMinutes ?? 20,
			etaTaxiMinutes: cfg.etaTaxiMinutes ?? 7,
			etaApproachKt: cfg.etaApproachKt ?? 140
		},
		flights: out
	});
});

/* ---- Diagnostic: offline airport database -------------------------------
 * /api/airports-debug            -> is it downloaded and loaded?
 * /api/airports-debug?code=KJFK  -> look one up */
app.get("/api/airports-debug", async (req, res) => {
	const out = { database: airports.status() };
	if (req.query.code) out.lookup = await airports.lookup(cfg, req.query.code);
	out.database = airports.status();
	res.json(out);
});

/* ---- Diagnostic: poster selection ----------------------------------------
 * /api/census-debug             -> selector state + every airliner in radius
 * /api/census-debug?type=B38M   -> which art family a type maps to
 * /api/census-debug?art=1       -> art filenames the poster would try now */
app.get("/api/census-debug", async (req, res) => {
	const out = { selector: census.status() };
	if (req.query.type) {
		const t = String(req.query.type).toUpperCase();
		out.type = t;
		out.family = census.familyFor(t) || "airliner (fallback)";
	}
	try {
		const snap = await overhead.fetchOverhead(cfg);
		const ranked = census.rankAirliners(cfg, snap);
		out.totalContacts = (snap.aircraft || []).length;
		out.airlinersInRadius = ranked.length;
		out.rejected = out.totalContacts - ranked.length;
		out.inRadius = ranked.map((r) => ({
			callsign: r.a.callsign,
			airline: r.icao,
			type: r.a.type,
			family: census.familyFor(r.a.type) || "airliner",
			registration: r.a.registration,
			altitude: r.a.altitude,
			distNm: Math.round(r.distNm * 10) / 10
		}));
		if (req.query.art) {
			out.current = (await census.poster(cfg, snap)).poster;
		}
	} catch (err) {
		out.error = err.message;
	}
	res.json(out);
});

/* ---- Diagnostic: local tar1090 aircraft database -------------------------
 * /api/acdb-debug            -> is the database found?
 * /api/acdb-debug?hex=a39781 -> look up one aircraft */
app.get("/api/acdb-debug", (req, res) => {
	const out = { database: acdb.status(cfg) };
	if (req.query.hex) {
		out.hex = req.query.hex;
		out.record = acdb.lookup(cfg, req.query.hex);
		if (out.record && out.record.type) {
			out.friendlyName = AIRCRAFT_TYPES[out.record.type.toUpperCase()] || out.record.type;
		}
	}
	res.json(out);
});

/* ---- Diagnostic: what the calendar parser sees ---------------------------
 * /api/calendar-debug            -> all people
 * /api/calendar-debug?person=<id> -> just one */
app.get("/api/calendar-debug", async (req, res) => {
	const who = (req.query.person || "").toLowerCase();
	const people = who ? cfg.people.filter((p) => p.id.toLowerCase() === who) : cfg.people;
	const out = [];
	for (const p of people) out.push(await calendar.debugPerson(cfg, p));
	res.json({ people: out, now: new Date().toISOString() });
});

/* ---- Diagnostic: what does the free route service actually return? -------
 * Visit /api/routes-debug?cs=SWA1318  (add &lat=&lon= to be precise). */
app.get("/api/routes-debug", async (req, res) => {
	res.json(await freeroutes.debugLookup(cfg, req.query.cs || "", req.query.lat, req.query.lon));
});

/* ---- Route lookup for a clicked plane ------------------------------------
 * Free source by default (same as the labels). Falls back to AeroAPI only if
 * routeSource is "aeroapi" — clicking is rare, but it's still paid data. */
/* Route checks need heading and climb/descent, not just position. The map
 * only sends lat/lon, but the server already has the antenna snapshot, so
 * fill in track, vertical rate and altitude from it where it has the plane. */
function withAntennaData (callsigns, positions) {
	const out = {};
	for (const raw of callsigns) {
		const cs = String(raw || "").trim().toUpperCase();
		const p = (positions && (positions[raw] || positions[cs])) || {};
		const a = overhead.findByCallsign(cs);
		out[cs] = {
			lat: typeof p.lat === "number" ? p.lat : (a ? a.lat : undefined),
			lon: typeof p.lon === "number" ? p.lon : (a ? a.lon : undefined),
			track: p.track != null ? p.track : (a ? a.track : null),
			verticalRate: p.verticalRate != null ? p.verticalRate : (a ? a.verticalRate : null),
			altitude: p.altitude != null ? p.altitude : (a ? a.altitude : null),
			onGround: p.onGround != null ? p.onGround : (a ? a.onGround : false)
		};
	}
	return out;
}

app.get("/api/route/:callsign", async (req, res) => {
	const callsign = req.params.callsign;
	let route = null;
	if ((cfg.routeSource || "free") === "free") {
		const lat = parseFloat(req.query.lat), lon = parseFloat(req.query.lon);
		const given = {};
		if (!isNaN(lat) && !isNaN(lon)) given[callsign.toUpperCase()] = { lat, lon };
		const pos = withAntennaData([callsign], given);
		const r = (await freeroutes.getRoutes(cfg, [callsign], pos))[callsign.toUpperCase()];
		if (r) {
			route = {
				origin: { code: r.origin.code, city: r.origin.city, name: r.origin.name },
				destination: { code: r.destination.code, city: r.destination.city, name: r.destination.name },
				aircraftType: null
			};
		}
	} else {
		route = await aeroapi.getAeroRoute(cfg, callsign);
	}
	res.json({
		callsign,
		airlineIata: callsignToIata(callsign),
		flightNumber: callsignToNumber(callsign),
		route
	});
});

/* ---- Batch route lookup for map labels ------------------------------------
 * Frontend sends the nearest callsigns (+ their positions). By default this
 * uses the FREE adsb.im route service — map labels used to be the single
 * biggest AeroAPI expense, and this makes them cost nothing.
 * The free service takes 20 planes per request, so asking about 40 planes is
 * two HTTP requests, not 40 — which is why routeLookupMaxAircraft can be
 * generous now. The paid path below is still one call PER PLANE, hence the
 * much tighter cap when routeSource is "aeroapi".
 * Set routeSource: "aeroapi" in config.js to use the paid source instead. */
app.post("/api/routes", async (req, res) => {
	const free = (cfg.routeSource || "free") === "free";
	const limit = free ? 60 : 12;
	const callsigns = Array.isArray(req.body.callsigns) ? req.body.callsigns.slice(0, limit) : [];
	const positions = (req.body && req.body.positions) || {};
	const result = {};

	if (free) {
		const routes = await freeroutes.getRoutes(cfg, callsigns, withAntennaData(callsigns, positions));
		for (const cs of callsigns) {
			const r = routes[cs];
			result[cs] = (r && r.origin && r.destination) ? {
				routeAbbr: `${r.origin.code}-${r.destination.code}`,
				originCity: r.origin.city || null,
				destinationCity: r.destination.city || null,
				airlineIata: callsignToIata(cs),
				flightNumber: callsignToNumber(cs),
				aircraftType: null
			} : null;
		}
		return res.json(result);
	}

	let i = 0;
	async function worker () {
		while (i < callsigns.length) {
			const cs = callsigns[i++];
			try {
				const route = await aeroapi.getAeroRoute(cfg, cs);
				if (route && (route.origin || route.destination)) {
					const o = route.origin || {}, d = route.destination || {};
					const oc = o.code_iata || o.code || null;
					const dc = d.code_iata || d.code || null;
					result[cs] = {
						routeAbbr: (oc && dc) ? `${oc}-${dc}` : null,
						airlineIata: callsignToIata(cs),
						flightNumber: callsignToNumber(cs),
						aircraftType: route.aircraftType || null
					};
				} else {
					result[cs] = null;
				}
			} catch (err) {
				result[cs] = null;
			}
		}
	}
	await Promise.all([worker(), worker(), worker(), worker()]);
	res.json(result);
});

/* ---- Name tables for the UI ----------------------------------------------- */
app.get("/api/meta", (req, res) => {
	res.json({ airlineNames: AIRLINE_NAMES, aircraftTypes: AIRCRAFT_TYPES, icaoIata: ICAO_IATA_AIRLINE });
});

/* ---- Health / troubleshooting --------------------------------------------- */
app.get("/api/health", (req, res) => {
	res.json({
		ok: true,
		tar1090: overhead.status(),
		planes: overhead.status(),

		vfrChartConfigured: !!cfg.vfrChartUrl,
		radarConfigured: !!cfg.radarWmsUrl,
		calendars: cfg.people.map((p) => ({
			id: p.id,
			configured: !!(p.icsUrl && !/^PASTE_/.test(p.icsUrl))
		}))
	});
});

app.listen(cfg.port, () => {
	console.log("");
	console.log("  FlightWall Web is running!");
	console.log(`  On this Pi:        http://localhost:${cfg.port}`);
	console.log(`  From other devices: http://<this-pi's-ip>:${cfg.port}`);
	console.log("  (find your ip with:  hostname -I )");
	console.log("");
});

/* Persist the state machine's memory on shutdown — without this a restart
 * mid-flight can forget that a leg was airborne, and a landed flight would
 * come back as "never departed". */
for (const sig of ["SIGINT", "SIGTERM"]) {
	process.on(sig, () => {
		try { flightstate.flush(cfg); } catch (e) { /* best effort */ }
		process.exit(0);
	});
}
