/* lib/calendar.js — calendar flight tracking for the people in config.js.
 * Ported from MMM-FlightWall's node_helper (calendar mode), with one upgrade:
 * if the tracked plane is over YOUR antenna, telemetry comes from tar1090
 * before falling back to the free adsb.lol feed.
 *
 * Per person, produces: { active, next } in the exact shape the cards expect.
 */

const ical = require("node-ical");
const aeroapi = require("./aeroapi");
const overhead = require("./overhead");
const eta = require("./eta");
const livestatus = require("./livestatus");
const flightstate = require("./flightstate");
const freeroutes = require("./freeroutes");
const airports = require("./airports");
const geo = require("./geo");
const {
	identToIata, identToNumber, identToIcaoCallsign, isKnownAirlineCode
} = require("./airlines");

const cache = {
	ics: {},   // url -> { data, fetchedAt }
	geo: {},   // ident -> { city, fetchedAt }   (see reverseGeocode)
	tele: {}   // CALLSIGN -> { data, fetchedAt }
};

function icsConfigured (url) {
	return !!(url && !/^PASTE_/.test(url));
}

/* ---- ICS fetch + parse (with cache-busting, the Google CDN freeze fix) --- */
async function fetchIcs (url) {
	const bust = url + (url.includes("?") ? "&" : "?") + "_cb=" + Date.now();
	const res = await fetch(bust, {
		cache: "no-store",
		headers: {
			"Cache-Control": "no-cache, no-store, must-revalidate",
			"Pragma": "no-cache",
			"Accept": "text/calendar, text/plain, */*"
		}
	});
	if (!res.ok) throw new Error(`ICS HTTP ${res.status}`);
	const text = await res.text();
	return ical.async.parseICS(text);
}

async function getCalendarEvents (cfg, url) {
	const ttl = (cfg.calendarRefreshMinutes || 2) * 60 * 1000;
	const cached = cache.ics[url];
	if (cached && Date.now() - cached.fetchedAt < ttl) return cached.data;
	const parsed = await fetchIcs(url);
	const evs = [];
	for (const key of Object.keys(parsed)) {
		const ev = parsed[key];
		if (!ev || ev.type !== "VEVENT") continue;
		evs.push({
			summary: (ev.summary || "").toString(),
			description: (ev.description || "").toString(),
			location: (ev.location || "").toString(),
			start: ev.start ? new Date(ev.start) : null,
			end: ev.end ? new Date(ev.end) : null
		});
	}
	cache.ics[url] = { data: evs, fetchedAt: Date.now() };
	return evs;
}

/* ---- Pull a flight number / route out of the event text ------------------ */
function extractIdent (ev) {
	const summary = ev.summary || "";
	const location = ev.location || "";
	const description = ev.description || "";

	// 1) Explicit "Flight ..." tag anywhere — always trusted.
	const all = `${summary} ${description} ${location}`;
	let m = all.toUpperCase().match(/FLIGHT\s*#?:?\s*([A-Z]{3}|[A-Z0-9]{2})\s?(\d{1,4})\b/);
	if (m && /[A-Z]/.test(m[1])) return m[1] + m[2];

	// 2) STRUCTURED fields (title + location). These are short and purposeful —
	//    "JFK-BOS" / "AA 2073" / "WN4139" — so a space between code and number
	//    is fine here. Must be a code we recognize as an airline.
	const structured = `${summary} ${location}`.toUpperCase();
	const reS = /\b([A-Z]{3}|[A-Z0-9]{2})\s?(\d{1,4})\b/g;
	while ((m = reS.exec(structured)) !== null) {
		if (/[A-Z]/.test(m[1]) && isKnownAirlineCode(m[1])) return m[1] + m[2];
	}

	// 3) DESCRIPTION is prose, so it's full of traps: "at 1300" looks like
	//    Royal Air Maroc (AT), "to 1300" like Transavia (TO), "2-av8" like
	//    Avianca. So here we require the ident to be written the way a real
	//    flight number is: code and number joined, in UPPERCASE, and not
	//    hanging off a digit or dash ("2-av8", "5x18").
	const reD = /(^|[^\w-])([A-Z]{3}|[A-Z][A-Z0-9])(\d{1,4})\b/g;
	while ((m = reD.exec(description)) !== null) {
		if (isKnownAirlineCode(m[2])) return m[2] + m[3];
	}

	// 4) Last resort: an unrecognized airline code, but ONLY from the event
	//    TITLE, and never a travel-noise word ("GEN2", "GRP3", "ROW12").
	const reT = /\b([A-Z]{2,3})\s?(\d{1,4})\b/g;
	const title = summary.toUpperCase();
	while ((m = reT.exec(title)) !== null) {
		if (!NON_AIRLINE_CODES.has(m[1])) return m[1] + m[2];
	}
	return null;
}

/* Tokens that look like an airline code but aren't — common in travel events. */
const NON_AIRLINE_CODES = new Set([
	"GEN", "GRP", "GRO", "ROW", "SEQ", "REF", "PNR", "CNF", "CON", "CONF",
	"GATE", "GTE", "TRM", "TERM", "ZON", "ZONE", "BAG", "SEA", "SEAT", "DOC",
	"VER", "PIN", "KEY", "APT", "RM", "NO", "ID", "TSA", "USD", "EUR", "PM",
	"AM", "HRS", "HR", "MIN", "DAY", "WIFI", "GRO", "VIP", "ETA", "ETD"
]);
function extractRoute (ev) {
	const haystack = `${ev.summary} ${ev.location}`.toUpperCase();
	const m = haystack.match(/\b([A-Z]{3})\s*(?:-|–|—|\bTO\b)\s*([A-Z]{3})\b/);
	return m ? `${m[1]}-${m[2]}` : null;
}

/* "JFK-LAX AA100" -> { marketingIata: "AA", marketingNumber: "100" }. Title
 * only, two-letter known airline codes only (the ticketed flight number). */
function marketingOf (ev) {
	const title = String((ev && ev.summary) || "").toUpperCase();
	const re = /\b([A-Z][A-Z0-9]|[0-9][A-Z])\s?(\d{1,4})\b/g;
	let m;
	while ((m = re.exec(title)) !== null) {
		if (isKnownAirlineCode(m[1])) return { marketingIata: m[1], marketingNumber: m[2] };
	}
	return { marketingIata: null, marketingNumber: null };
}

function computeCalendarState (cfg, events) {
	const now = Date.now();
	const pre = (cfg.preDepartureMinutes || 90) * 60 * 1000;
	const post = (cfg.postArrivalMinutes || 30) * 60 * 1000;

	const flights = events
		.map((ev) => {
			if (!ev.start) return null;
			const ident = extractIdent(ev);
			if (!ident && cfg.requireIdent !== false) return null;
			const dep = ev.start.getTime();
			const arr = ev.end ? ev.end.getTime() : dep + 3 * 60 * 60 * 1000;
			return { ...ev, ident, scheduledDeparture: dep, scheduledArrival: arr };
		})
		.filter(Boolean)
		.sort((a, b) => a.scheduledDeparture - b.scheduledDeparture);

	const inWindow = flights.filter((f) =>
		now >= f.scheduledDeparture - pre && now <= f.scheduledArrival + post);

	// Flights the SCHEDULE says landed recently — but delays happen. These are
	// candidates to keep alive if AeroAPI says they're actually still going.
	const overrun = (cfg.maxArrivalOverrunHours || 6) * 60 * 60 * 1000;
	const recent = flights.filter((f) =>
		now > f.scheduledArrival + post &&
		now <= f.scheduledArrival + overrun &&
		now >= f.scheduledDeparture - pre);
	const recentEv = recent.length ? recent[recent.length - 1] : null;

	return { flights, activeEv: inWindow[0] || null, recentEv };
}

/* ---- Merge calendar event + AeroAPI leg into one flight object ----------- */
function deriveStatus (aero) {
	if (aero.cancelled) return "Canceled";
	if (aero.diverted) return "Diverted";
	if (aero.status && /cancel/i.test(aero.status)) return "Canceled";
	const schedOut = aero.scheduled_out ? new Date(aero.scheduled_out).getTime() : null;
	const estOut = aero.estimated_out ? new Date(aero.estimated_out).getTime() : null;
	const delay = 15 * 60 * 1000;
	if (aero.actual_on || aero.actual_in) return "Arrived";
	if (aero.actual_off || aero.actual_out) {
		if (schedOut && estOut && estOut - schedOut > delay) return "Delayed";
		return "En Route";
	}
	if (schedOut && estOut && estOut - schedOut > delay) return "Delayed";
	if (aero.status && /scheduled|filed|proposed/i.test(aero.status)) return "Scheduled";
	return "On Time";
}

function mergeFlight (ev, aero) {
	const out = {
		source: "calendar",
		ident: ev.ident,
		scheduledDeparture: ev.scheduledDeparture,
		scheduledArrival: ev.scheduledArrival,
		status: "Scheduled",
		airborne: false,
		arrived: false,
		cancelled: false,
		origin: null,
		destination: null,
		routeAbbr: null,
		aircraftType: null,
		airlineIata: identToIata(ev.ident),
		flightNumber: identToNumber(ev.ident),
		routeFromTitle: extractRoute(ev),
		// The flight number as sold ("AA3300"), when the title carries one —
		// a regional partner may fly it under its own radio code, but people
		// know it by the airline that sold it.
		...marketingOf(ev),
		live: null,
		scheduledOut: ev.scheduledDeparture,
		estimatedOut: null,
		departureDelayed: false,
		departed: false
	};
	if (!aero) { out.routeAbbr = out.routeFromTitle; return out; }

	out.cancelled = !!aero.cancelled;
	out.diverted = !!aero.diverted;
	out.status = deriveStatus(aero);
	out.aircraftType = aero.aircraft_type || null;
	out.faFlightId = aero.fa_flight_id || null;
	out.identIcao = aero.ident_icao || null;
	out.identIata = aero.ident_iata || null;

	const o = aero.origin || {}, d = aero.destination || {};
	out.origin = { code: o.code_iata || o.code || o.code_icao || null, name: o.name || null, city: o.city || null };
	out.destination = { code: d.code_iata || d.code || d.code_icao || null, name: d.name || null, city: d.city || null };
	out.originIcao = o.code_icao || null;        // for dep/arr METAR lookups
	out.destinationIcao = d.code_icao || null;
	if (out.origin.code && out.destination.code) out.routeAbbr = `${out.origin.code}-${out.destination.code}`;
	if (!out.routeAbbr) out.routeAbbr = out.routeFromTitle;

	out.originGate = aero.gate_origin || null;
	out.destinationGate = aero.gate_destination || null;
	out.originTerminal = aero.terminal_origin || null;
	out.destinationTerminal = aero.terminal_destination || null;

	const off = aero.actual_off || aero.actual_out;
	const on = aero.actual_on || aero.actual_in;
	out.arrived = !!on && !out.cancelled;
	out.airborne = !!off && !on && !out.cancelled;

	// Departure timing — expected pushback vs scheduled (for the "delayed" case).
	const schedOut = aero.scheduled_out ? new Date(aero.scheduled_out).getTime() : out.scheduledDeparture;
	const estOutRaw = aero.estimated_out || aero.actual_out || aero.estimated_off;
	const estOut = estOutRaw ? new Date(estOutRaw).getTime() : null;
	out.scheduledOut = schedOut || null;
	out.estimatedOut = estOut;
	out.departed = !!(aero.actual_out || aero.actual_off);
	out.departureDelayed = !!(estOut && schedOut && !out.departed && estOut > schedOut + 15 * 60 * 1000);

	const estIn = aero.estimated_in || aero.actual_in || aero.scheduled_in;
	out.eta = estIn ? new Date(estIn).getTime() : null;
	out.actualArrival = (aero.actual_in || aero.actual_on)
		? new Date(aero.actual_in || aero.actual_on).getTime() : null;
	const schedIn = aero.scheduled_in ? new Date(aero.scheduled_in).getTime() : out.scheduledArrival;
	out.delayed = !!(out.eta && schedIn && out.eta > schedIn + 5 * 60 * 1000);

	const pos = aero.last_position;
	if (pos) {
		out.live = {
			latitude: pos.latitude, longitude: pos.longitude,
			altitude: pos.altitude != null ? pos.altitude * 100 : null,
			groundspeed: pos.groundspeed != null ? pos.groundspeed : null,
			track: pos.heading != null ? pos.heading : null,
			verticalRate: pos.vertical_rate != null ? pos.vertical_rate : null
		};
	}
	return out;
}

/* ---- Live telemetry: local antenna first, then free ADS-B feed ----------- */
async function fetchAdsbTelemetry (cfg, callsign) {
	if (!callsign) return null;
	const cs = callsign.toUpperCase().replace(/\s+/g, "");

	// Shared cache. The wall, the MagicMirror and any phone all poll
	// /api/calendar independently; without this, each client triggered its own
	// request to the free community feed (3 clients x 60/hr = rude). One fetch
	// now serves everyone for adsbCacheSeconds.
	const ttl = (cfg.adsbCacheSeconds || 60) * 1000;
	const hit = cache.tele[cs];
	if (hit && Date.now() - hit.fetchedAt < ttl) return hit.data;

	// 1) Is it over our own antenna right now? Free and instant — no caching
	//    needed, this is local data that refreshes every few seconds.
	const local = overhead.findByCallsign(cs);
	if (local) {
		return {
			altitude: local.altitude,
			groundspeed: local.gs,
			track: local.track,
			verticalRate: local.verticalRate,
			latitude: local.lat,
			longitude: local.lon
		};
	}

	// 2) Otherwise ask the free community feed.
	const base = cfg.adsbBase || "https://api.adsb.lol/v2";
	const url = `${base}/callsign/${encodeURIComponent(cs)}`;
	try {
		const res = await fetch(url, {
			headers: {
				Accept: "application/json",
				"User-Agent": (cfg && cfg.userAgent) || "FlightWall/1.0 (personal ADS-B dashboard)"
			}
		});
		if (!res.ok) { cache.tele[cs] = { data: null, fetchedAt: Date.now() }; return null; }
		const j = await res.json();
		const ac = (j.ac || j.aircraft || [])[0];
		// Cache misses too — a flight the feed can't hear won't become audible
		// a second later, and this is what stops repeat hammering.
		if (!ac) { cache.tele[cs] = { data: null, fetchedAt: Date.now() }; return null; }
		const altBaro = ac.alt_baro === "ground" ? 0
			: (typeof ac.alt_baro === "number" ? ac.alt_baro : null);
		const alt = altBaro != null ? altBaro
			: (typeof ac.alt_geom === "number" ? ac.alt_geom : null);
		const data = {
			altitude: alt,
			groundspeed: ac.gs != null ? Math.round(ac.gs) : null,
			track: ac.track != null ? Math.round(ac.track)
				: (ac.true_heading != null ? Math.round(ac.true_heading) : null),
			verticalRate: ac.baro_rate != null ? ac.baro_rate
				: (ac.geom_rate != null ? ac.geom_rate : null),
			latitude: ac.lat != null ? ac.lat : null,
			longitude: ac.lon != null ? ac.lon : null
		};
		cache.tele[cs] = { data, fetchedAt: Date.now() };
		return data;
	} catch (err) {
		console.warn(`[calendar] ADS-B telemetry ${cs}: ${err.message}`);
		return null;
	}
}

/* ---- "Flying over [city]" ------------------------------------------------
 * Primary: BigDataCloud (keyless). Fallback: OpenStreetMap Nominatim.
 * Successes cache 10 min; failures are LOGGED and not cached, so a blip
 * doesn't blank the line for 10 minutes. */
async function geocodeNominatim (lat, lon, cfg) {
	const url = `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lon}&format=jsonv2&zoom=10`;
	const res = await fetch(url, {
		headers: {
			Accept: "application/json",
			// Nominatim (like adsb.lol) requires an identifying UA with contact
			// info — set `userAgent` in config.js.
			"User-Agent": (cfg && cfg.userAgent) || "FlightWall/1.0 (personal ADS-B dashboard)"
		}
	});
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	const j = await res.json();
	const a = j.address || {};
	return a.city || a.town || a.village || a.county || a.state || null;
}
/* NOTE on the cache key: this used to be keyed on the coordinates rounded to
 * 2 decimals (~1.1 km). A jet covers that in ~4 seconds, so every poll made a
 * brand-new key and the cache NEVER hit — ~900 geocoder requests per flight.
 * Keying per FLIGHT instead means one lookup every geoCacheMinutes, and the
 * displayed city is city-sized anyway so nothing looks different. */
async function reverseGeocode (cfg, lat, lon, key) {
	if (!key) key = `${lat.toFixed(1)},${lon.toFixed(1)}`;   // fallback if no ident
	const ttl = (cfg.geoCacheMinutes || 5) * 60 * 1000;
	const cached = cache.geo[key];
	if (cached && Date.now() - cached.fetchedAt < ttl) return cached.city;

	// OFFLINE FIRST. The GeoNames database on the Pi answers this with no
	// network call, which also retires our misuse of BigDataCloud's keyless
	// endpoint (server-side calls with others' coordinates break its terms).
	try {
		const hit = await geo.nearest(cfg, lat, lon);
		if (hit) {
			cache.geo[key] = { city: hit.label, fetchedAt: Date.now(), tier: hit.tier };
			return hit.label;
		}
		// A real "nothing within 80 km" — ocean or empty country. Cache the
		// silence so we don't retry every poll; saying nothing is correct.
		if (geo.status().loaded) {
			cache.geo[key] = { city: null, fetchedAt: Date.now() };
			return null;
		}
	} catch (e) {
		console.warn(`[calendar] geo lookup ${key}: ${e.message}`);
	}

	// Only reached if the offline database failed to load at all, and only if
	// explicitly re-enabled. Off by default — see the note above.
	if (cfg.allowOnlineGeocode !== true) return null;
	let city = null, failed = false;
	try {
		city = await geocodeNominatim(lat, lon, cfg);
	} catch (e2) {
		console.warn(`[calendar] geocode nominatim ${key}: ${e2.message}`);
		failed = true;
	}
	if (!failed) cache.geo[key] = { city, fetchedAt: Date.now() };
	return city;
}

/* ---- Evidence-based state (the free replacement for AeroAPI status) -------
 * Looks the leg up on ADS-B, feeds the observation to the state machine, and
 * stamps the resulting state onto the flight object. Everything degrades: if
 * the aircraft can't be found at all, the state machine says so honestly
 * ("not-departed" / "scheduled") rather than guessing.
 *
 * Returns the flight, mutated. Never throws. */
/* Fill in the 4-letter ICAO codes for the departure and arrival airports.
 * The dep/arr METAR strip on the card asks NOAA by ICAO, and without these it
 * simply renders nothing — which is what happened when the cards moved off
 * AeroAPI, since originIcao/destinationIcao were only ever set on the paid
 * path. Resolves from whatever we have: the route service's own codes first,
 * then the offline airport database via the "JFK-BOS" route string. */
async function fillIcaoCodes (cfg, f) {
	if (!f) return f;
	if (f.originIcao && f.destinationIcao) return f;

	// 1) Straight from the route lookup, if it gave us ICAO codes.
	if (!f.originIcao && f.origin && f.origin.icao) f.originIcao = f.origin.icao;
	if (!f.destinationIcao && f.destination && f.destination.icao) f.destinationIcao = f.destination.icao;
	if (f.originIcao && f.destinationIcao) return f;

	// 2) Otherwise resolve each half of the route through the offline database.
	const abbr = f.routeAbbr || f.routeFromTitle;
	if (!abbr || !/^[A-Z0-9]{3,4}-[A-Z0-9]{3,4}$/i.test(abbr)) return f;
	const [oCode, dCode] = abbr.toUpperCase().split("-");
	try {
		if (!f.originIcao && oCode) {
			const ap = await airports.lookup(cfg, oCode);
			if (ap) {
				f.originIcao = ap.icao || (oCode.length === 4 ? oCode : null);
				if (!f.origin) f.origin = { code: ap.iata || oCode, name: ap.name, city: ap.city };
			}
		}
		if (!f.destinationIcao && dCode) {
			const ap = await airports.lookup(cfg, dCode);
			if (ap) {
				f.destinationIcao = ap.icao || (dCode.length === 4 ? dCode : null);
				if (!f.destination) f.destination = { code: ap.iata || dCode, name: ap.name, city: ap.city };
			}
		}
	} catch (e) { /* weather strip is a nicety — never break the card for it */ }
	return f;
}

/* How fresh does this leg's answer need to be? This is the request budget.
 * adsb.lol allows 500 requests a day; looking every leg up every minute,
 * including for 6 h after it landed, was costing ~2,300/day.
 *   landed                     never ask a feed (our own antenna still counts)
 *   around scheduled departure every 2 min  (−10 … +20 min)
 *   taxiing                    every 2 min
 *   airborne, climb/descent or within 150 nm of destination  every 2 min
 *   airborne, cruise           every 5 min (ETA keeps the card moving between)
 *   otherwise on the ground / not seen yet  every 10 min
 * Roughly 50 requests per leg, ~200-300/day for two busy people. */
function lookupPlan (cfg, f, ev, dest) {
	const L = cfg.lookupMinutes || {};
	const M = 60000;
	const dep = f.scheduledDeparture || (ev && ev.scheduledDeparture);
	const leg = flightstate.peek(cfg, f.ident, dep);
	const now = Date.now();
	if (leg && leg.landedAt) return { network: false };
	if (leg && leg.wasAirborne) {
		const low = leg.lastAltitude != null && leg.lastAltitude < 20000;
		const near = dest && leg.lastLat != null &&
			eta.haversineNm(leg.lastLat, leg.lastLon, dest.lat, dest.lon) <= 150;
		return { maxAgeMs: ((low || near) ? (L.terminal || 2) : (L.cruise || 5)) * M };
	}
	if (leg && leg.state === "taxiing") return { maxAgeMs: (L.departure || 2) * M };
	if (dep && now >= dep - 10 * M && now <= dep + 20 * M) return { maxAgeMs: (L.departure || 2) * M };
	return { maxAgeMs: (L.ground || 10) * M };
}

/* Is this sighting actually THIS leg? We look flights up by callsign, and the
 * same flight number often flies another segment later the same day: a
 * flight was once found at cruise altitude, far from home, hours
 * after the leg being tracked had landed, and the card said "En Route".
 *   on the ground  within 25 nm of the origin or destination airport
 *   in the air     within 120 nm of either, or heading toward the destination
 * Anything else is someone else's flight: treated as not found for this leg.
 * If we can't place the airports, we can't judge, so the sighting stands. */
function bearingDeg (lat1, lon1, lat2, lon2) {
	const r = Math.PI / 180;
	const y = Math.sin((lon2 - lon1) * r) * Math.cos(lat2 * r);
	const x = Math.cos(lat1 * r) * Math.sin(lat2 * r) - Math.sin(lat1 * r) * Math.cos(lat2 * r) * Math.cos((lon2 - lon1) * r);
	return (Math.atan2(y, x) / r + 360) % 360;
}
async function originCoords (cfg, f) {
	const abbr = f.routeAbbr || f.routeFromTitle;
	if (!abbr || !/^[A-Z0-9]{3,4}-[A-Z0-9]{3,4}$/i.test(abbr)) return null;
	try {
		const ap = await airports.lookup(cfg, abbr.split("-")[0]);
		return (ap && ap.lat != null) ? { lat: ap.lat, lon: ap.lon } : null;
	} catch (e) { return null; }
}
function sightingFitsLeg (status, origin, dest) {
	if (!status || !status.found || status.latitude == null || !dest) return true;
	const d = (p) => p ? eta.haversineNm(status.latitude, status.longitude, p.lat, p.lon) : Infinity;
	const near = Math.min(d(origin), d(dest));
	if (!status.airborne) return near <= 25;
	if (near <= 120) return true;
	if (status.track == null) return true;
	const want = bearingDeg(status.latitude, status.longitude, dest.lat, dest.lon);
	const off = Math.abs(((status.track - want) + 540) % 360 - 180);
	return off <= 90;
}

async function applyEvidence (cfg, f, ev) {
	if (!f) return f;
	try {
		await fillIcaoCodes(cfg, f);
		const dest = await eta.destinationCoords(cfg, f);
		const orig = await originCoords(cfg, f);
		// Both ends of the leg, for v3's route map and progress bar. From the
		// offline airport database, so no lookup cost.
		if (orig) f.originCoords = { lat: orig.lat, lon: orig.lon };
		if (dest) f.destinationCoords = { lat: dest.lat, lon: dest.lon };
		let status = await livestatus.lookup(cfg, f.ident || (ev && ev.ident), lookupPlan(cfg, f, ev, dest));
		if (status && status.found && !sightingFitsLeg(status, orig, dest)) {
			if (!status.cached) {
				console.log(`[calendar] ${f.ident}: ignoring a sighting that isn't this leg ` +
					`(${status.latitude.toFixed(2)},${status.longitude.toFixed(2)} ` +
					`${status.airborne ? `FL${Math.round((status.altitude || 0) / 100)} track ${status.track}` : "on the ground"}, ` +
					`route ${f.routeAbbr || f.routeFromTitle || "?"})`);
			}
			status = { found: false, callsign: status.callsign, cached: !!status.cached, airborne: false };
		}
		const st = flightstate.observe(cfg, f.ident, status, {
			scheduledDeparture: f.scheduledDeparture || (ev && ev.scheduledDeparture),
			scheduledArrival: f.scheduledArrival || (ev && ev.scheduledArrival),
			destination: dest
		});
		flightstate.applyTo(f, st);

		// Carry through what the radio told us: position, and the airframe.
		if (status && status.found) {
			if (status.latitude != null) {
				f.live = {
					...(f.live || {}),
					latitude: status.latitude, longitude: status.longitude,
					altitude: status.altitude, groundspeed: status.groundspeed,
					track: status.track, verticalRate: status.verticalRate
				};
			}
			if (status.registration && !f.registration) f.registration = status.registration;
			if (status.type && !f.aircraftType) f.aircraftType = status.type;
			f.detectedBy = status.source;
		}
	} catch (err) {
		console.warn(`[calendar] evidence state ${f.ident}: ${err.message}`);
	}
	return f;
}

/* Diagnostic + shadow mode: what WOULD the evidence state be for this event,
 * without touching the live flight object. */
async function peekEvidence (cfg, ev) {
	if (!ev || !ev.ident) return null;
	const probe = mergeFlight(ev, null);
	await applyEvidence(cfg, probe, ev);
	return {
		ident: ev.ident,
		state: probe.state,
		reason: probe.stateReason,
		status: probe.status,
		airborne: !!probe.airborne,
		arrived: !!probe.arrived,
		detectedBy: probe.detectedBy || null,
		registration: probe.registration || null,
		live: probe.live || null
	};
}

/* ---- Public: full payload for one person --------------------------------- */
async function getPersonData (cfg, person) {
	if (!icsConfigured(person.icsUrl)) {
		return {
			id: person.id, name: person.name,
			configured: false, active: null, next: null,
			hint: `Paste ${person.name}'s secret .ics link into config.js`
		};
	}

	const events = await getCalendarEvents(cfg, person.icsUrl);
	const { flights, activeEv, recentEv } = computeCalendarState(cfg, events);

	let active = null, next = null;

	// Which engine decides "is this flight flying?" — ADS-B observation (free)
	// or AeroAPI (paid). Set useEvidenceStates: true in config.js to switch.
	const evidence = cfg.useEvidenceStates === true;

	// PRIORITY RULE: a previous leg that is STILL GOING (delayed past its
	// scheduled arrival) always outranks the next leg's countdown — a delay
	// must never make the wall skip a flight that's actually in the air.
	// Once it truly lands, the normal post-arrival window applies from the
	// ACTUAL landing time, then the next leg takes over.
	// Look at the leg that's in its window now, even if an earlier leg ends up
	// keeping the card — otherwise the next leg is never looked up and its
	// takeoff is never recorded. Budgeted like any leg.
	let probe = null;
	if (evidence && activeEv && recentEv && recentEv.ident) {
		try {
			probe = mergeFlight(activeEv, null);
			await applyEvidence(cfg, probe, activeEv);
		} catch (e) { probe = null; }
	}
	// For airline crew, the next leg can't fly until this one has landed.
	// So the next leg seen AIRBORNE (or landed) proves the earlier one is done.
	// Being at the gate, or past its departure time, proves nothing — a delayed
	// first leg must keep the card however late it runs.
	const laterLegFlew = !!probe && (probe.state === "airborne" || probe.state === "landed");

	if (recentEv && recentEv.ident) {
		try {
			const post = (cfg.postArrivalMinutes || 30) * 60 * 1000;
			let m = null;
			if (evidence) {
				m = mergeFlight(recentEv, null);
				await applyEvidence(cfg, m, recentEv);
				// Seen on the ground or in the air: it keeps the card, however late.
				// Never seen at all ("not-departed"): it may be delayed and out of
				// earshot, so it also keeps the card — until the next leg is seen
				// flying, which it couldn't be with this crew still on the ground.
				const seenNow = m.airborne || m.state === "at-gate" || m.state === "taxiing";
				m._stillGoing = !m.arrived && (seenNow || (m.state === "not-departed" && !laterLegFlew));
			} else {
				const aero = await aeroapi.getAeroStatus(cfg, recentEv.ident, recentEv.scheduledDeparture);
				if (aero) {
					m = mergeFlight(recentEv, aero);
					m._stillGoing = !m.cancelled && !m.arrived;
				}
			}
			if (m) {
				const justLanded = m.arrived && m.actualArrival &&
					Date.now() <= m.actualArrival + post;
				if (m._stillGoing || (justLanded && !activeEv)) {
					active = m;
					await enrichAirborne(cfg, active);
				}
			}
		} catch (e) { /* no data — fall through */ }
	}

	if (!active && activeEv) {
		if (evidence) {
			if (probe) {
				active = probe;                      // already looked up this poll
			} else {
				active = mergeFlight(activeEv, null);
				await applyEvidence(cfg, active, activeEv);
			}
		} else {
			const aero = activeEv.ident
				? await aeroapi.getAeroStatus(cfg, activeEv.ident, activeEv.scheduledDeparture)
				: null;
			active = mergeFlight(activeEv, aero);
		}
		await enrichAirborne(cfg, active);
	}

	if (!active) {
		const now = Date.now();
		const nextEv = flights.find((f) => f.scheduledDeparture > now);
		if (nextEv) {
			// Countdown card only — NO AeroAPI. Polling a flight that's days
			// out every few minutes just to show "Next flight in 3 Days" was
			// burning thousands of paid queries a month. Airline + number come
			// from the ident, route from the event title; live status starts
			// once the flight enters the active window near departure.
			const m = mergeFlight(nextEv, null);
			next = {
				ident: nextEv.ident,
				airlineIata: m.airlineIata,
				flightNumber: m.flightNumber,
				routeAbbr: m.routeAbbr,
				scheduledDeparture: nextEv.scheduledDeparture,
				marketingIata: m.marketingIata, marketingNumber: m.marketingNumber
			};
			// City names for v3's "next flight" card — offline airport database.
			if (m.routeAbbr && /^[A-Z0-9]{3,4}-[A-Z0-9]{3,4}$/i.test(m.routeAbbr)) {
				try {
					const [o, d] = m.routeAbbr.split("-");
					const [ao, ad] = await Promise.all([airports.lookup(cfg, o), airports.lookup(cfg, d)]);
					next.originCity = (ao && ao.city) || null;
					next.destinationCity = (ad && ad.city) || null;
				} catch (e) { /* codes still show */ }
			}
		}
	}

	return { id: person.id, name: person.name, configured: true, active, next };
}

/* ---- Shared helpers reused by the user-entered flight tracker ------------- */

/* If a flight is airborne, attach live telemetry (local antenna first, then
 * the free ADS-B feed) and the "flying over" city. Mutates and returns f. */
async function enrichAirborne (cfg, f) {
	if (f && f.airborne) {
		const callsign = f.identIcao || identToIcaoCallsign(f.ident);
		// In evidence mode applyEvidence() has already asked the feeds (taking
		// turns, within budget) and put the position on f.live. Asking adsb.lol
		// again here doubled every airborne lookup, outside the budget.
		let tele = (cfg.useEvidenceStates === true) ? null : await fetchAdsbTelemetry(cfg, callsign);
		// Free community feed can't hear this flight? Ask FlightAware itself
		// (same positions their site shows). Throttled + cached in aeroapi.
		if (!tele && f.faFlightId) {
			tele = await aeroapi.getAeroPosition(cfg, f.faFlightId);
		}
		if (tele) f.live = { ...(f.live || {}), ...tele };
		if (f.live && f.live.latitude != null) {
			// Key the lookup on the flight, not the moving coordinate.
			f.nearestCity = await reverseGeocode(cfg, f.live.latitude, f.live.longitude,
				f.identIcao || f.ident || null);
		}
		// Arrival estimate computed here on the Pi from position + groundspeed.
		// Fills in only when AeroAPI hasn't already supplied one, so this runs
		// silently alongside the paid ETA until the key is removed.
		await eta.attach(cfg, f);
	}
	return f;
}

/* Build a full flight payload from just a flight number (no calendar event).
 * Used by lib/tracked.js. Returns { flight } where flight has notFound:true
 * if AeroAPI has nothing for that ident. */
async function getFlightStatus (cfg, ident, targetMs) {
	const t = targetMs || Date.now();

	// FREE PATH — a phone-entered flight number, tracked entirely off ADS-B.
	// The aircraft is broadcasting its callsign, so we can find it, work out
	// its route from the community database, and follow it to landing without
	// a paid lookup anywhere.
	if (cfg.useEvidenceStates === true || !aeroapi.hasKey(cfg)) {
		const status = await livestatus.lookup(cfg, ident);
		const f = mergeFlight({ ident, scheduledDeparture: t, scheduledArrival: null }, null);

		// Route (and airport coordinates) from adsb.im, using the aircraft's
		// own position so it picks today's leg rather than a typical one.
		try {
			const pos = {};
			const cs = (status && status.callsign) || identToIcaoCallsign(ident);
			if (status && status.latitude != null) pos[cs] = { lat: status.latitude, lon: status.longitude };
			const r = (await freeroutes.getRoutes(cfg, [cs], pos))[cs];
			if (r && r.origin && r.destination) {
				// Carry icao through — the dep/arr METAR strip asks NOAA by ICAO.
				f.origin = { code: r.origin.code, name: r.origin.name, city: r.origin.city, icao: r.origin.icao || null };
				f.destination = { code: r.destination.code, name: r.destination.name, city: r.destination.city, icao: r.destination.icao || null };
				f.routeAbbr = `${r.origin.code}-${r.destination.code}`;
				if (r.destination.lat != null) {
					f.destinationCoords = { lat: r.destination.lat, lon: r.destination.lon };
				}
			}
		} catch (e) { /* route is a nicety — carry on without it */ }

		await applyEvidence(cfg, f, { ident, scheduledDeparture: t });
		if (!status || !status.found) {
			// Nothing on the air. Say so plainly rather than inventing a card.
			f.notFound = !f.state || f.state === "scheduled";
		}
		await enrichAirborne(cfg, f);
		return { flight: f };
	}

	const aero = await aeroapi.getAeroStatus(cfg, ident, t);
	if (!aero) return { flight: { ident, notFound: true } };
	const ev = {
		ident,
		scheduledDeparture: aero.scheduled_out ? new Date(aero.scheduled_out).getTime() : t,
		scheduledArrival: aero.scheduled_in ? new Date(aero.scheduled_in).getTime() : t + 3 * 60 * 60 * 1000
	};
	const f = mergeFlight(ev, aero);
	await enrichAirborne(cfg, f);
	return { flight: f };
}

/* ---- Diagnostic: what does the parser actually see in a person's feed? ----
 * Served at /api/calendar-debug?person=<id> — shows every event pulled from the
 * .ics, whether a flight number was extracted, and why it was kept or dropped. */
async function debugPerson (cfg, person) {
	const out = { id: person.id, name: person.name, icsConfigured: icsConfigured(person.icsUrl) };
	if (!out.icsConfigured) { out.note = "icsUrl still says PASTE_… in config.js"; return out; }
	try {
		// Bypass the cache so we see the feed as it is right now.
		delete cache.ics[person.icsUrl];
		const events = await getCalendarEvents(cfg, person.icsUrl);
		out.eventsInFeed = events.length;
		const now = Date.now();
		out.events = events
			.slice()
			.sort((a, b) => (a.start ? a.start.getTime() : 0) - (b.start ? b.start.getTime() : 0))
			.map((ev) => {
				const ident = extractIdent(ev);
				return {
					summary: ev.summary,
					description: (ev.description || "").slice(0, 120),
					location: ev.location,
					start: ev.start ? ev.start.toISOString() : null,
					startsInHours: ev.start ? +((ev.start.getTime() - now) / 3600000).toFixed(1) : null,
					identFound: ident,
					kept: !!(ev.start && (ident || cfg.requireIdent === false))
				};
			});
		const state = computeCalendarState(cfg, events);
		out.flightsKept = state.flights.length;
		out.activeEvent = state.activeEv ? state.activeEv.ident : null;
		out.recentEvent = state.recentEv ? state.recentEv.ident : null;
		const nextEv = state.flights.find((f) => f.scheduledDeparture > now);
		out.nextEvent = nextEv ? { ident: nextEv.ident, start: new Date(nextEv.scheduledDeparture).toISOString() } : null;
		out.requireIdent = cfg.requireIdent !== false;
	} catch (err) {
		out.error = err.message;
	}
	return out;
}

module.exports = {
	getPersonData, getFlightStatus, enrichAirborne, debugPerson,
	applyEvidence, peekEvidence, computeCalendarState, getCalendarEvents
};
