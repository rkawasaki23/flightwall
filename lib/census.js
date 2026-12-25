/* lib/census.js — decides which aircraft the poster panel should show.
 *
 * The wall's left half is a vintage travel poster of whatever airliner is
 * closest overhead right now. This module answers one question:
 *
 *     given the current tar1090 snapshot, which aircraft is it, and do we
 *     know enough about it to draw a poster?
 *
 * Deliberately knows nothing about the wall, the artwork, or the DOM — it
 * returns a plain object. Same contract as every other lib module.
 *
 * WHY "hold previous" exists: a large share of ADS-B contacts carry no
 * callsign at all (a 5.7-hour census logged 142 of them). Without a hold, the
 * poster would blank out every time one of those became the nearest target.
 * So a candidate we can't identify never displaces one we could.
 */

const geo = require("./geo");
const airlines = require("./airlines");
const freeroutes = require("./freeroutes");

/* ---- ICAO type -> art family token --------------------------------------
 * One drawing per family. MAX and neo deliberately share art with their
 * classic siblings; the wall shows one aircraft at a time, so the small
 * winglet differences aren't worth doubling the art matrix for.
 * Keys are what tar1090 reports in `t`. */
const FAMILY = {
	// Boeing narrowbody — one drawing covers classic, NG and MAX
	B733: "737", B734: "737", B735: "737", B736: "737", B737: "737",
	B738: "737", B739: "737", B37M: "737", B38M: "737", B39M: "737", B3XM: "737",
	B712: "717",
	B752: "75x", B753: "75x",
	B762: "76x", B763: "76x", B764: "76x",
	B772: "77x", B773: "77x", B77L: "77x", B77W: "77x", B778: "77x", B779: "77x",
	B788: "78x", B789: "78x", B78X: "78x",
	B741: "74x", B742: "74x", B743: "74x", B744: "74x", B748: "74x", B74F: "74x",
	// Airbus narrowbody — ceo and neo share
	A318: "a32x", A319: "a32x", A320: "a32x", A321: "a32x",
	A19N: "a32x", A20N: "a32x", A21N: "a32x",
	BCS1: "bcs3", BCS3: "bcs3",                 // A220
	A332: "a33x", A333: "a33x", A338: "a33x", A339: "a33x",
	A342: "a34x", A343: "a34x", A345: "a34x", A346: "a34x",
	A359: "a35x", A35K: "a35x",
	A388: "a38x",
	// Regional
	CRJ1: "crj7", CRJ2: "crj7", CRJ7: "crj7",
	CRJ9: "crj9", CRJX: "crj9",
	E170: "e75x", E75S: "e75x", E75L: "e75x", E75M: "e75x",
	E190: "e19x", E195: "e19x", E290: "e19x", E295: "e19x",
	DH8A: "dh8x", DH8B: "dh8x", DH8C: "dh8x", DH8D: "dh8x",
	AT43: "at7x", AT45: "at7x", AT72: "at7x", AT75: "at7x", AT76: "at7x",
	// Older metal that still shows up
	MD82: "md8x", MD83: "md8x", MD88: "md8x", MD90: "md8x",
	MD11: "md11", B462: "rj", B463: "rj"
};

/* Last-resort family, so there is always SOME blank airframe to draw. */
const FALLBACK_FAMILY = "airliner";

/* Operators that squawk an airline-shaped callsign but aren't scheduled
 * airlines — fractional, charter and air-taxi. Editable; nothing breaks if a
 * code is missing, you just get the occasional Gulfstream on the wall. */
const DENY_ICAO = new Set([
	"LXJ",  // Flexjet
	"EJA",  // NetJets
	"JTL",  // Jet Linx
	"OPT",  // Flight Options
	"VTE",  // Vista / VistaJet
	"XOJ",  // XO Jet
	"WHE",  // Wheels Up
	"TWY",  // Airshare
	"DPJ", "GAJ", "JME"
]);

/* Remembered poster. Survives gaps in identification — see header. */
const state = {
	current: null,      // last COMPLETE poster payload we served
	currentAt: 0,
	lastConsidered: 0,
	lastReason: null
};

function familyFor (type) {
	if (!type) return null;
	return FAMILY[String(type).toUpperCase()] || null;
}

/* Is this callsign a scheduled operator, rather than a bizjet or a bare
 * N-number? Airline callsigns are three letters then digits ("JBU1085").
 * General aviation transmits its registration as the callsign, which is the
 * cheapest possible way to tell the two apart. */
function airlineIcaoOf (a) {
	const cs = (a.callsign || "").toUpperCase().replace(/\s+/g, "");
	if (!cs) return null;
	const reg = (a.registration || "").toUpperCase().replace(/[\s-]+/g, "");
	if (reg && cs === reg) return null;                 // GA squawking its tail
	const m = cs.match(/^([A-Z]{3})\d[A-Z0-9]*$/);
	if (!m) return null;
	const icao = m[1];
	if (DENY_ICAO.has(icao)) return null;
	return icao;
}

function distanceNm (cfg, a) {
	const km = geo.haversineKm(cfg.lat, cfg.lon, a.lat, a.lon);
	return km / 1.852;
}

/* Everything the poster needs before it's allowed to replace what's up.
 * Route is included on purpose: the poster's whole middle band is
 * "JFK -> LAX", and it looks broken without one. */
function isComplete (p, cfg) {
	const need = cfg.posterRequire || ["callsign", "type", "registration", "altitude", "route"];
	for (const k of need) {
		if (k === "route") { if (!p.origin || !p.destination) return false; }
		else if (p[k] == null || p[k] === "") return false;
	}
	return true;
}

/* Rank the airline traffic in a snapshot, nearest first. */
function rankAirliners (cfg, snapshot) {
	const max = cfg.posterRadiusNm || 60;
	return (snapshot.aircraft || [])
		.filter((a) => !a.onGround && a.lat != null && a.lon != null)
		.map((a) => ({ a, icao: airlineIcaoOf(a), distNm: distanceNm(cfg, a) }))
		.filter((r) => r.icao && r.distNm <= max)
		.sort((x, y) => x.distNm - y.distNm);
}

/* Main entry: (config, snapshot) -> poster payload.
 * Never throws. A dead lookup means a missing label, never a blank wall. */
async function poster (cfg, snapshot) {
	state.lastConsidered = Date.now();
	const ranked = rankAirliners(cfg, snapshot || { aircraft: [] });

	if (!ranked.length) {
		state.lastReason = "no airline traffic in radius";
		return served();
	}

	// Look up routes for the few nearest at once — adsb.im batches 20 per
	// request and freeroutes caches, so this is one call at most.
	const head = ranked.slice(0, cfg.posterRouteLookups || 6);
	let routes = {};
	try {
		const positions = {};
		for (const r of head) positions[r.a.callsign.toUpperCase()] = { lat: r.a.lat, lon: r.a.lon };
		routes = await freeroutes.getRoutes(cfg, head.map((r) => r.a.callsign), positions) || {};
	} catch (err) {
		routes = {};                                     // fail soft
	}

	// Walk nearest-first and serve the first candidate we fully know.
	for (const r of head) {
		const p = build(cfg, r, routes);
		if (isComplete(p, cfg)) {
			state.current = p;
			state.currentAt = Date.now();
			state.lastReason = "fresh";
			return served();
		}
	}

	state.lastReason = `nearest ${head.length} incomplete — holding previous`;
	return served();
}

function build (cfg, r, routes) {
	const a = r.a;
	const cs = (a.callsign || "").toUpperCase().replace(/\s+/g, "");
	const route = routes[cs] || null;
	const iata = airlines.icaoToIataAirline(r.icao);
	const fam = familyFor(a.type);

	return {
		hex: a.hex,
		callsign: cs || null,
		airlineIcao: r.icao,
		airlineIata: iata || null,
		airlineName: (iata && airlines.AIRLINE_NAMES[iata]) || null,
		type: a.type || null,
		typeName: (a.type && airlines.AIRCRAFT_TYPES[a.type]) || null,
		family: fam || FALLBACK_FAMILY,
		familyKnown: !!fam,
		registration: a.registration || null,
		altitude: a.altitude,
		groundSpeed: a.gs,
		track: a.track,
		distNm: Math.round(r.distNm * 10) / 10,
		origin: route && route.origin ? route.origin.code : null,
		originCity: route && route.origin ? route.origin.city : null,
		destination: route && route.destination ? route.destination.code : null,
		destinationCity: route && route.destination ? route.destination.city : null,
		// The art the frontend should try, in order. Blank airframe is the
		// fallback; if even that is missing the poster keeps what it has.
		// When the family is unknown there's no point asking for a livery —
		// "jbu-airliner.png" is a filename nobody will ever draw, and asking
		// for it 404s on every single poster swap. Go straight to the blank.
		art: fam
			? [`${r.icao.toLowerCase()}-${fam}.png`, `${fam}.png`]
			: [`${FALLBACK_FAMILY}.png`],
		at: Date.now()
	};
}

/* The "planes around me" table. Same ranking the poster uses, just more of
 * it — nearest first, already resolved to airline name and aircraft type. */
function nearby (cfg, snapshot, limit) {
	const airlines_ = airlines;
	return rankAirliners(cfg, snapshot || { aircraft: [] })
		.slice(0, limit || cfg.planeListRows || 8)
		.map((r) => {
			const iata = airlines_.icaoToIataAirline(r.icao);
			return {
				callsign: r.a.callsign,
				airline: (iata && airlines_.AIRLINE_NAMES[iata]) || r.icao,
				airlineIcao: r.icao,
				type: r.a.type || null,
				typeName: (r.a.type && airlines_.AIRCRAFT_TYPES[r.a.type]) || r.a.type || null,
				registration: r.a.registration || null,
				altitude: r.a.altitude,
				groundSpeed: r.a.gs,
				distNm: Math.round(r.distNm * 10) / 10
			};
		});
}

function served () {
	if (!state.current) return { ok: false, reason: state.lastReason, poster: null };
	const ageSec = Math.round((Date.now() - state.currentAt) / 1000);
	return {
		ok: true,
		reason: state.lastReason,
		heldSeconds: state.lastReason === "fresh" ? 0 : ageSec,
		poster: state.current
	};
}

function status () {
	return {
		hasPoster: !!state.current,
		currentAt: state.currentAt,
		lastConsidered: state.lastConsidered,
		lastReason: state.lastReason,
		familiesMapped: Object.keys(FAMILY).length,
		denyList: [...DENY_ICAO]
	};
}

module.exports = { poster, nearby, familyFor, rankAirliners, airlineIcaoOf, FAMILY, status };
