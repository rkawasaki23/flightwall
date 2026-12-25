/* lib/freeroutes.js — FREE route lookups, checked against the plane itself.
 *
 * Sources (both keyless):
 *  1. adsb.im routeset — the service tar1090's "Lookup route" uses.
 *       POST http://adsb.im/api/0/routeset  {"planes":[{callsign,lat,lng}]}
 *       -> [{ callsign, _airports:[{iata,icao,name,location,lat,lon}], plausible }]
 *     It needs the plane's POSITION: it uses it to pick the leg the plane is
 *     actually on, and says whether the route is plausible. Asked without
 *     positions it answers 403 "discontinued endpoint", which is why it was
 *     wrongly dropped. Plain http, as adsb.im asks of tar1090.
 *     Batched: every plane near the house in one request.
 *  2. adsbdb.com — fallback when adsb.im has nothing plausible.
 *       GET https://api.adsbdb.com/v0/callsign/{CS}
 *     It stores ONE route per callsign, often a different leg of a reused
 *     flight number (a SWA flight once came back as "SJC→OGG" while landing on the
 *     other side of the country, where adsb.im had the right leg).
 *
 * WHY EVERY ROUTE IS STILL CHECKED
 * Either source can be wrong for this plane, so a route is shown only if
 * it fits:
 *   - multi-stop routes are split into legs; each leg is tested
 *   - the plane must be roughly between the leg's two airports, and (away
 *     from the airports) heading toward the leg's destination
 *   - below 10,000 ft it must be within 80 nm of one of the leg's airports
 *   - near home, a leg into a nearby airport needs the plane descending
 *     (or low and not climbing); a leg out of one needs it climbing (or low
 *     and not descending)
 * No leg fits → no route (the label shows airline and type only).
 *
 * Caching, per callsign per Eastern day, misses included:
 *   - adsb.im: legs it called plausible are remembered all day; the callsign
 *     is asked again only if none of them fits the plane now (a reused number
 *     arriving, then departing on its next leg), at most every 30 minutes.
 *   - adsbdb: one answer a day. Network errors retry after 30 minutes.
 * Everything fails soft.
 */

const cache = {};           // CALLSIGN -> { day, data, until }   adsbdb: data = { stops:[airport], airlineIcao } | null
const imCache = {};         // CALLSIGN -> { day, legs:[[a,b]], airlineIcao, askedAt }   adsb.im
const ERR_RETRY_MS = 30 * 60 * 1000;
const IM_REASK_MS = 30 * 60 * 1000;
let imDownUntil = 0;        // adsb.im unreachable: leave it alone for a while
let imInflight = null;      // one batch at a time; concurrent callers wait for it

function adsbImUrl (cfg) {
	return cfg.adsbImRoutesetUrl || "http://adsb.im/api/0/routeset";
}

function adsbdbBase (cfg) {
	return (cfg.adsbdbBase || "https://api.adsbdb.com/v0").replace(/\/+$/, "");
}
function userAgent (cfg) {
	return cfg.userAgent || "FlightWall/1.0 (personal ADS-B dashboard)";
}
function isAirlineCallsign (cs) {
	return /^[A-Z]{3}\d{1,4}[A-Z]{0,2}$/.test(cs); // ICAO airline callsign (not a tail number)
}
function today () {
	return new Date(Date.now()).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
}

/* ---- geometry ------------------------------------------------------------ */
const R_NM = 3440.065;
const rad = (d) => d * Math.PI / 180;
function distNm (aLat, aLon, bLat, bLon) {
	const dLat = rad(bLat - aLat), dLon = rad(bLon - aLon);
	const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLon / 2) ** 2;
	return 2 * R_NM * Math.asin(Math.min(1, Math.sqrt(h)));
}
function bearing (aLat, aLon, bLat, bLon) {
	const y = Math.sin(rad(bLon - aLon)) * Math.cos(rad(bLat));
	const x = Math.cos(rad(aLat)) * Math.sin(rad(bLat)) - Math.sin(rad(aLat)) * Math.cos(rad(bLat)) * Math.cos(rad(bLon - aLon));
	return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}
function angleOff (a, b) { return Math.abs(((a - b) + 540) % 360 - 180); }

/* ---- adsbdb -------------------------------------------------------------- */
function adsbdbAirport (ap) {
	if (!ap) return null;
	const code = ap.iata_code || ap.icao_code || null;
	if (!code) return null;
	return {
		code,
		name: ap.name || null,
		city: ap.municipality || null,
		lat: typeof ap.latitude === "number" ? ap.latitude : null,
		lon: typeof ap.longitude === "number" ? ap.longitude : null,
		icao: ap.icao_code || null,
		iata: ap.iata_code || null
	};
}

function imAirport (ap) {
	if (!ap) return null;
	const code = ap.iata || ap.icao || null;
	if (!code || typeof ap.lat !== "number" || typeof ap.lon !== "number") return null;
	return { code, name: ap.name || null, city: ap.location || null,
		lat: ap.lat, lon: ap.lon, icao: ap.icao || null, iata: ap.iata || null };
}

/* POST one batch to adsb.im, the way tar1090 does.
 * planes: [{ callsign, lat, lng }]
 * -> { CALLSIGN: { stops, airlineIcao } | null }   (null = unknown or not plausible)
 * -> undefined on network trouble */
async function adsbImFetch (cfg, planes) {
	try {
		const res = await fetch(adsbImUrl(cfg), {
			method: "POST",
			headers: { "Content-Type": "application/json", Accept: "application/json", "User-Agent": userAgent(cfg) },
			body: JSON.stringify({ planes }),
			signal: AbortSignal.timeout(cfg.adsbImTimeoutMs || 10000)
		});
		if (!res.ok) { console.warn(`[freeroutes] adsb.im ${planes.length} cs -> HTTP ${res.status}`); return undefined; }
		const arr = await res.json();
		if (!Array.isArray(arr)) return undefined;
		const out = {};
		for (const r of arr) {
			const cs = String((r && r.callsign) || "").trim().toUpperCase();
			if (!cs) continue;
			const stops = (r._airports || []).map(imAirport).filter(Boolean);
			out[cs] = (r.plausible === true && stops.length >= 2)
				? { stops, airlineIcao: (r.airline_code && r.airline_code !== "unknown") ? r.airline_code : null }
				: null;
		}
		return out;
	} catch (err) {
		console.warn(`[freeroutes] adsb.im: ${err.message}`);
		return undefined;
	}
}

/* -> { stops, airlineIcao } | null (definitive miss) | undefined (network trouble) */
async function adsbdbFetch (cfg, cs) {
	try {
		const res = await fetch(`${adsbdbBase(cfg)}/callsign/${encodeURIComponent(cs)}`, {
			headers: { Accept: "application/json", "User-Agent": userAgent(cfg) }
		});
		if (res.status === 404) return null;
		if (!res.ok) { console.warn(`[freeroutes] adsbdb ${cs} -> HTTP ${res.status}`); return undefined; }
		const j = await res.json();
		const fr = j && j.response && j.response.flightroute;
		if (!fr) return null;                              // "unknown callsign"
		const mids = Array.isArray(fr.midpoint) ? fr.midpoint : (fr.midpoint ? [fr.midpoint] : []);
		const stops = [fr.origin, ...mids, fr.destination].map(adsbdbAirport).filter(Boolean);
		if (stops.length < 2) return null;
		return { stops, airlineIcao: (fr.airline && fr.airline.icao) || null };
	} catch (err) {
		console.warn(`[freeroutes] adsbdb ${cs}: ${err.message}`);
		return undefined;
	}
}

/* ---- does a leg fit the plane? -------------------------------------------
 * pos: { lat, lon, track?, verticalRate?, altitude?, onGround? }
 * Returns a score (lower is better) or null if it doesn't fit. */
function legFit (cfg, a, b, pos) {
	if (a.lat == null || b.lat == null || a.code === b.code) return null;
	const total = distNm(a.lat, a.lon, b.lat, b.lon);
	const dA = distNm(pos.lat, pos.lon, a.lat, a.lon);
	const dB = distNm(pos.lat, pos.lon, b.lat, b.lon);
	// 1. Roughly between the two airports (an ellipse with both as foci).
	const excess = dA + dB - total;
	if (excess > total * 0.25 + 60) return null;

	const nearEnd = Math.min(dA, dB) <= 25;
	const vr = pos.verticalRate, alt = pos.altitude;

	// 1b. Low means near an airport of this leg. A flight at
	//     1,275 ft on final into a city between two far-apart airports was
	//     once given that far leg, because the city sits inside the ellipse.
	if (!pos.onGround && alt != null && alt < (cfg.routeLowAltFt || 10000) &&
		Math.min(dA, dB) > (cfg.routeLowNearNm || 80)) return null;

	// 2. Heading: away from the airports, it should be flying toward b.
	if (!pos.onGround && pos.track != null && !nearEnd) {
		if (angleOff(pos.track, bearing(pos.lat, pos.lon, b.lat, b.lon)) > 90) return null;
	}

	// 3. Near home, a leg to or from a nearby airport must show the right vertical direction.
	if (cfg.lat != null && distNm(pos.lat, pos.lon, cfg.lat, cfg.lon) <= (cfg.routeHomeNm || 60)) {
		const nearHome = (ap) => distNm(ap.lat, ap.lon, cfg.lat, cfg.lon) <= 35;
		const low = alt != null && alt < 6000;
		if (nearHome(b) && !nearHome(a)) {
			const landing = (vr != null && vr <= -200) || (low && (vr == null || vr < 300));
			if (!landing) return null;
		} else if (nearHome(a) && !nearHome(b)) {
			const departing = (vr != null && vr >= 200) || (low && (vr == null || vr > -300));
			if (!departing) return null;
		}
	}
	return excess / Math.max(total, 1);
}

function legsOf (stops) {
	const legs = [];
	for (let i = 0; i < stops.length - 1; i++) legs.push([stops[i], stops[i + 1]]);
	return legs;
}
const hasPos = (pos) => !!(pos && typeof pos.lat === "number" && typeof pos.lon === "number");

/* Best-fitting leg for this plane, or null. */
function bestLeg (cfg, legs, pos) {
	// No position to judge by: a single leg stands; a multi-stop route can't be split.
	if (!hasPos(pos)) return legs.length === 1 ? { leg: legs[0], phase: null } : null;
	let best = null;
	for (const [a, b] of legs) {
		const s = legFit(cfg, a, b, pos);
		if (s != null && (!best || s < best.s)) best = { s, leg: [a, b] };
	}
	if (!best) return null;
	const [a, b] = best.leg;
	let phase = null;
	if (cfg.lat != null) {
		if (distNm(b.lat, b.lon, cfg.lat, cfg.lon) <= 35) phase = "landing";
		else if (distNm(a.lat, a.lon, cfg.lat, cfg.lon) <= 35) phase = "departing";
	}
	return { leg: best.leg, phase };
}
function pickLeg (cfg, data, pos) { return bestLeg(cfg, legsOf(data.stops), pos); }

function shape (pick, airlineIcao, legs, source) {
	return {
		origin: pick.leg[0], destination: pick.leg[1], phase: pick.phase,
		airlineIcao, legs, source, flightNumber: null, aircraftType: null
	};
}

/* Ask adsb.im about the callsigns that need it, in batches. Fills imCache. */
async function askAdsbIm (cfg, list, positions, day) {
	const batchMax = cfg.adsbImBatch || 20;
	for (let i = 0; i < list.length; i += batchMax) {
		const chunk = list.slice(i, i + batchMax);
		const now = Date.now();
		const res = await adsbImFetch(cfg, chunk.map((cs) => ({
			callsign: cs, lat: positions[cs].lat, lng: positions[cs].lon })));
		if (res === undefined) { imDownUntil = now + (cfg.adsbImBackoffMs || 10 * 60 * 1000); return; }
		for (const cs of chunk) {
			let c = imCache[cs];
			if (!c || c.day !== day) c = imCache[cs] = { day, legs: [], airlineIcao: null, askedAt: 0 };
			c.askedAt = now;
			const r = res[cs];
			if (!r) continue;                                     // unknown / implausible: a miss
			if (r.airlineIcao) c.airlineIcao = r.airlineIcao;
			for (const leg of legsOf(r.stops)) {
				if (!c.legs.some(([a, b]) => a.code === leg[0].code && b.code === leg[1].code)) c.legs.push(leg);
			}
		}
	}
}

/* ---- public -------------------------------------------------------------- */

/* Look up many callsigns at once.
 * `positions` maps CALLSIGN -> { lat, lon, track?, verticalRate?, altitude?, onGround? }
 * Returns { CALLSIGN: { origin, destination, phase, airlineIcao, legs, source } | null }.
 * Never throws. */
async function getRoutes (cfg, callsigns, positions) {
	const out = {};
	positions = positions || {};
	const want = [...new Set((callsigns || [])
		.map((c) => String(c || "").trim().toUpperCase()).filter(Boolean))]
		.filter((cs) => { if (isAirlineCallsign(cs)) return true; out[cs] = null; return false; });  // tail numbers have no route
	if (!want.length) return out;

	const day = today();
	const imFit = (cs) => {
		const c = imCache[cs];
		if (!c || c.day !== day || !c.legs.length || !hasPos(positions[cs])) return null;
		const pick = bestLeg(cfg, c.legs, positions[cs]);
		return pick ? shape(pick, c.airlineIcao, c.legs.length, "adsb.im") : null;
	};

	// 1. adsb.im — only with a position (it needs one), only when what we
	//    remember from it doesn't already fit, at most every 30 min a callsign.
	if (cfg.adsbImEnabled !== false) {
		if (imInflight) { try { await imInflight; } catch (e) { /* fails soft */ } }
		const now = Date.now();
		const ask = want.filter((cs) => {
			if (!hasPos(positions[cs]) || imFit(cs)) return false;
			const c = imCache[cs];
			return !c || c.day !== day || now - c.askedAt >= IM_REASK_MS;
		});
		if (ask.length && now >= imDownUntil) {
			imInflight = askAdsbIm(cfg, ask, positions, day);
			try { await imInflight; } finally { imInflight = null; }
		}
	}

	// 2. adsbdb fallback for whatever adsb.im couldn't place.
	const now = Date.now();
	const cap = cfg.adsbdbMaxPerCycle || 25;            // politeness cap per call
	let asked = 0;
	for (const cs of want) {
		const im = imFit(cs);
		if (im) { out[cs] = im; continue; }
		let c = cache[cs];
		const fresh = c && c.day === day && (c.until == null || now < c.until);
		if (!fresh) {
			if (asked >= cap) { out[cs] = null; continue; }           // next cycle
			asked++;
			const data = await adsbdbFetch(cfg, cs);
			c = cache[cs] = (data === undefined)
				? { day, data: null, until: now + ERR_RETRY_MS }   // network trouble: retry later
				: { day, data, until: null };                       // answer or miss: good all day
		}
		if (!c.data) { out[cs] = null; continue; }
		const pick = pickLeg(cfg, c.data, positions[cs]);
		out[cs] = pick ? shape(pick, c.data.airlineIcao, c.data.stops.length - 1, "adsbdb") : null;
	}
	return out;
}

/* Convenience for the flight card's route map: callsign -> airport coords. */
async function getRouteCoords (cfg, callsign, lat, lon) {
	const cs = String(callsign || "").trim().toUpperCase();
	if (!cs) return null;
	const pos = {};
	if (typeof lat === "number" && !isNaN(lat) && typeof lon === "number" && !isNaN(lon)) pos[cs] = { lat, lon };
	const r = (await getRoutes(cfg, [cs], pos))[cs];
	if (!r || r.origin.lat == null || r.destination.lat == null) return null;
	return {
		origin: { lat: r.origin.lat, lon: r.origin.lon, code: r.origin.code },
		destination: { lat: r.destination.lat, lon: r.destination.lon, code: r.destination.code }
	};
}

/* Diagnostic for /api/routes-debug. */
async function debugLookup (cfg, callsign, lat, lon) {
	const cs = String(callsign || "").trim().toUpperCase();
	const pos = (lat != null && lon != null && !isNaN(lat) && !isNaN(lon)) ? { lat: Number(lat), lon: Number(lon) } : null;
	const routes = await getRoutes(cfg, [cs], pos ? { [cs]: pos } : {});
	const c = cache[cs] || null;
	return {
		callsign: cs,
		adsbIm: { url: adsbImUrl(cfg), cached: imCache[cs] || null, downUntil: imDownUntil || null },
		adsbdb: { url: `${adsbdbBase(cfg)}/callsign/${cs}`, cached: c, airlineCallsign: isAirlineCallsign(cs) },
		position: pos,
		effective: routes[cs] || null
	};
}

function cacheStats () {
	const day = today();
	const v = Object.values(cache).filter((c) => c.day === day);
	const im = Object.values(imCache).filter((c) => c.day === day);
	return {
		adsbIm: { today: im.length, routes: im.filter((c) => c.legs.length).length, misses: im.filter((c) => !c.legs.length).length },
		adsbdb: { today: v.length, routes: v.filter((c) => c.data).length, misses: v.filter((c) => !c.data).length }
	};
}

module.exports = { getRoutes, getRouteCoords, debugLookup, cacheStats, _pickLeg: pickLeg, _distNm: distNm };
