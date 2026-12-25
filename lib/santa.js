/* Santa's route for the v3 wall's Santa tracker.
 *
 * Google's Santa Tracker publishes the whole route as one keyless static file.
 * It hasn't changed since 2019, so it's fetched once, trimmed to what the wall
 * draws (no details or photos), and kept on disk for good. Times stay in 2019:
 * the browser shifts them to the current year, so next Christmas needs nothing.
 *
 * If the fetch fails, the copy shipped in public/santa/route.json is served
 * instead, and the fetch is retried no more than every 30 minutes. */
const fs = require("fs");
const path = require("path");

const URL = "https://firebasestorage.googleapis.com/v0/b/santa-tracker-firebase.appspot.com/o/route%2Fsanta_en.json?alt=media";
const BUNDLED = path.join(__dirname, "..", "public", "santa", "route.json");
const RETRY_MS = 30 * 60000;

let route = null;
let lastTry = 0;

function trim (raw) {
	const list = raw && Array.isArray(raw.destinations) ? raw.destinations : null;
	if (!list || !list.length) throw new Error("no destinations in Santa route");
	return {
		source: "Google Santa Tracker route (santa_en.json), 2019 times",
		destinations: list.map((s) => ({
			id: s.id, city: s.city, region: s.region,
			arrival: s.arrival, departure: s.departure,
			presentsDelivered: s.presentsDelivered,
			location: s.location ? { lat: s.location.lat, lng: s.location.lng } : null
		}))
	};
}

async function getRoute (cfg) {
	if (route) return route;
	const dir = (cfg && cfg.dataDir) || path.join(__dirname, "..", "data");
	const file = path.join(dir, "santa-route.json");
	try {
		route = JSON.parse(fs.readFileSync(file, "utf8"));
		return route;
	} catch (e) { /* not cached yet */ }

	if (Date.now() - lastTry > RETRY_MS) {
		lastTry = Date.now();
		try {
			const ctl = new AbortController();
			const t = setTimeout(() => ctl.abort(), 20000);
			const r = await fetch(URL, { signal: ctl.signal }).finally(() => clearTimeout(t));
			if (!r.ok) throw new Error(`Santa route HTTP ${r.status}`);
			route = trim(await r.json());
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(file, JSON.stringify(route));
			return route;
		} catch (e) {
			console.warn("[santa] route fetch failed:", e.message);
		}
	}
	// Fail soft: the bundled copy is the same data.
	return JSON.parse(fs.readFileSync(BUNDLED, "utf8"));
}

module.exports = { getRoute };
