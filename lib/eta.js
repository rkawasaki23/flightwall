/* lib/eta.js — arrival estimate computed on the Pi, from free data only.
 *
 * FlightAware sells an ETA because it's a *prediction*, not an observation.
 * Nobody gives one away. But the inputs are all free and we already have them:
 * the aircraft's position and groundspeed come off ADS-B, and the destination
 * airport's coordinates come out of the offline OurAirports database.
 *
 * WHY NOT JUST distance / groundspeed?
 * Because cruise groundspeed is not the speed the last hundred miles get
 * covered at. The aircraft descends, slows to approach speed, lands, and then
 * taxis — none of that happens at 450 knots. A naive divide runs optimistic by
 * 10–20 minutes, which is exactly the error that makes an ETA useless.
 *
 * So this uses two phases:
 *
 *   FAR  (> 100 nm out)   cruise the distance beyond 100 nm at the actual
 *                         groundspeed, then add a fixed allowance for the
 *                         final 100 nm and the taxi in.
 *
 *   NEAR (< 100 nm out)   the aircraft is already slowing, so average its
 *                         current groundspeed with a typical approach speed
 *                         and fly the remainder at that, plus taxi.
 *
 * Groundspeed from ADS-B already contains the winds aloft, so the cruise
 * portion needs no wind model at all — that part is genuinely accurate.
 *
 * Expect within 5–10 minutes at cruise, tightening to a few minutes on
 * approach. Every constant is config-tunable; see the defaults below.
 */

const airports = require("./airports");

/* ---- Tunables (override any of these in config.js) ---------------------- */
const D = {
	etaTerminalNm: 100,      // where the "final approach phase" is deemed to start
	etaTerminalMinutes: 20,  // minutes to fly that final 100 nm (descent + approach)
	etaTaxiMinutes: 7,       // wheels-down to gate
	etaApproachKt: 140,      // speed the aircraft is converging on
	etaRouteFactor: 1.03,    // real tracks are a few % longer than a great circle
	etaMinGroundspeed: 60,   // below this we assume it isn't really flying
	// This close AND slow/on-ground = arrived. Generous enough to cover a long
	// taxi at a big airport; safe because a landing aircraft passing through
	// this ring is still doing ~150 kt, well above etaMinGroundspeed.
	etaArrivedWithinNm: 5
};
const cf = (cfg, k) => (cfg && cfg[k] != null ? cfg[k] : D[k]);

/* ---- Geometry ----------------------------------------------------------- */
function haversineNm (lat1, lon1, lat2, lon2) {
	const R = 3440.065;                      // earth radius in nautical miles
	const rad = Math.PI / 180;
	const dLat = (lat2 - lat1) * rad;
	const dLon = (lon2 - lon1) * rad;
	const a = Math.sin(dLat / 2) ** 2
		+ Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
	return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

function validCoord (lat, lon) {
	if (typeof lat !== "number" || typeof lon !== "number") return false;
	if (!isFinite(lat) || !isFinite(lon)) return false;
	if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return false;
	// 0,0 is the Gulf of Guinea — always a failed lookup, never a real flight.
	if (Math.abs(lat) < 0.5 && Math.abs(lon) < 0.5) return false;
	return true;
}

/* ---- The estimate -------------------------------------------------------
 * live  = { latitude, longitude, groundspeed, altitude, onGround }
 * dest  = { lat, lon }
 * Returns { etaMs, minutes, method, remainingNm } or null when we can't say.
 */
function estimate (cfg, live, dest, now) {
	if (!live || !dest) return null;
	const lat = live.latitude, lon = live.longitude;
	if (!validCoord(lat, lon) || !validCoord(dest.lat, dest.lon)) return null;

	const t0 = now || Date.now();
	const straight = haversineNm(lat, lon, dest.lat, dest.lon);
	const remaining = straight * cf(cfg, "etaRouteFactor");
	const gs = typeof live.groundspeed === "number" ? live.groundspeed : null;

	// Already there.
	if (straight <= cf(cfg, "etaArrivedWithinNm") && (live.onGround || (gs != null && gs < cf(cfg, "etaMinGroundspeed")))) {
		return { etaMs: t0, minutes: 0, method: "arrived", remainingNm: straight };
	}
	// Stationary or implausibly slow — nothing sensible to say.
	if (gs == null || gs < cf(cfg, "etaMinGroundspeed")) return null;

	const terminalNm = cf(cfg, "etaTerminalNm");
	const taxi = cf(cfg, "etaTaxiMinutes");
	let minutes, method;

	if (remaining > terminalNm) {
		// Cruise the distance beyond the terminal ring, then a fixed allowance.
		const enroute = remaining - terminalNm;
		minutes = (enroute / gs) * 60 + cf(cfg, "etaTerminalMinutes") + taxi;
		method = "cruise";
	} else {
		// Inside the ring the aircraft is already decelerating toward approach
		// speed, so fly the remainder at the average of now and then.
		const avg = Math.max((gs + cf(cfg, "etaApproachKt")) / 2, cf(cfg, "etaMinGroundspeed"));
		minutes = (remaining / avg) * 60 + taxi;
		method = "approach";
	}

	return {
		etaMs: t0 + Math.round(minutes * 60000),
		minutes: Math.round(minutes),
		method,
		remainingNm: Math.round(straight)
	};
}

/* Resolve a destination to coordinates: explicit lat/lon, an airport code, or
 * the "JFK-BOS" style route string the calendar title gives us. */
async function destinationCoords (cfg, flight) {
	if (!flight) return null;
	if (flight.destinationCoords && validCoord(flight.destinationCoords.lat, flight.destinationCoords.lon)) {
		return flight.destinationCoords;
	}
	const codes = [];
	if (flight.destinationIcao) codes.push(flight.destinationIcao);
	if (flight.destination && flight.destination.code) codes.push(flight.destination.code);
	// Fall back to the second half of "JFK-BOS" — works with no AeroAPI at all.
	const abbr = flight.routeAbbr || flight.routeFromTitle;
	if (abbr && /^[A-Z0-9]{3,4}-[A-Z0-9]{3,4}$/i.test(abbr)) codes.push(abbr.split("-")[1]);

	for (const c of codes) {
		const ap = await airports.lookup(cfg, c);
		if (ap && validCoord(ap.lat, ap.lon)) return { lat: ap.lat, lon: ap.lon, code: ap.code };
	}
	return null;
}

/* Attach a computed ETA to a flight object. Only fills in what's missing, so
 * a real AeroAPI ETA (while the key still exists) always wins. Mutates f. */
async function attach (cfg, f, now) {
	if (!f || !f.live) return f;
	if (f.arrived || f.cancelled) return f;
	if (f.eta && cfg && cfg.preferComputedEta !== true) return f;   // already have one

	const dest = await destinationCoords(cfg, f);
	if (!dest) return f;

	const est = estimate(cfg, f.live, dest, now);
	if (!est) return f;

	f.eta = est.etaMs;
	f.etaSource = "computed";
	f.etaMethod = est.method;
	f.remainingNm = est.remainingNm;

	// Late relative to the schedule we do have (calendar or AeroAPI).
	const schedIn = f.scheduledArrival || null;
	if (schedIn) f.delayed = est.etaMs > schedIn + 5 * 60 * 1000;
	return f;
}

module.exports = { estimate, attach, destinationCoords, haversineNm };
