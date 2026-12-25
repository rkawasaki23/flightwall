/* lib/overhead.js — reads live aircraft from your local tar1090 receiver
 * (or, with none, the free online feeds: see fetchOverhead).
 *
 * tar1090 publishes /data/aircraft.json ~once a second. We poll it, keep the
 * latest snapshot in memory, and serve a normalized list to the browser.
 * The first URL that answers is remembered, so config typos usually self-heal
 * via the fallback list.
 */

const acdb = require("./acdb");

const state = {
	workingUrl: null,
	last: { now: 0, aircraft: [] },
	lastFetchOk: 0,
	lastError: null
};

function candidateUrls (cfg) {
	const list = [cfg.tar1090Url, ...(cfg.tar1090Fallbacks || [])];
	if (state.workingUrl) list.unshift(state.workingUrl);
	return [...new Set(list.filter(Boolean))];
}

function normalize (cfg, json) {
	const staleAfter = cfg.staleAfterSeconds || 60;
	const aircraft = (json.aircraft || [])
		.filter((a) => a.lat != null && a.lon != null)
		.filter((a) => (a.seen_pos == null || a.seen_pos < staleAfter))
		.map((a) => {
			const altBaro = a.alt_baro === "ground" ? 0
				: (typeof a.alt_baro === "number" ? a.alt_baro : null);
			// aircraft.json carries no model/tail number, but tar1090's own
			// offline database does — look it up locally (no API, no cost).
			const info = (cfg.useTar1090Db !== false) ? acdb.lookup(cfg, a.hex) : null;
			return {
				hex: a.hex,
				callsign: (a.flight || "").trim() || null,
				lat: a.lat,
				lon: a.lon,
				altitude: altBaro != null ? altBaro
					: (typeof a.alt_geom === "number" ? a.alt_geom : null), // feet
				onGround: a.alt_baro === "ground",
				gs: a.gs != null ? Math.round(a.gs) : null,                 // knots
				track: a.track != null ? Math.round(a.track) : null,        // degrees
				verticalRate: a.baro_rate != null ? a.baro_rate
					: (a.geom_rate != null ? a.geom_rate : null),           // fpm
				squawk: a.squawk || null,
				category: a.category || null,
				type: a.t || (info && info.type) || null,                   // ICAO type (feed, else local db)
				registration: a.r || (info && info.registration) || null,
				seenPos: a.seen_pos != null ? a.seen_pos : null,
				rssi: a.rssi != null ? a.rssi : null
			};
		});
	return { now: json.now || Date.now() / 1000, aircraft };
}

/* Where the planes come from (config.js `receiver`):
 *   "auto"   (default) your own tar1090/readsb receiver if one answers,
 *            otherwise the free online feeds
 *   "local"  receiver only
 *   "online" free online feeds only (no receiver)
 * Online = adsb.fi's open data, with adsb.lol as backup. Both are keyless.
 * adsb.lol caps a client at 500 requests a day and adsb.fi asks for at most
 * 1 request a second, so the online snapshot is reused for
 * `onlineRefreshSeconds` (default 15): a wall polling every few seconds
 * still costs adsb.fi ~6,000 small requests a day and adsb.lol none unless
 * adsb.fi fails. */
async function fetchLocal (cfg) {
	for (const url of candidateUrls(cfg)) {
		const ctl = new AbortController();
		const t = setTimeout(() => ctl.abort(), 3000);
		try {
			const res = await fetch(url, { headers: { Accept: "application/json" }, signal: ctl.signal });
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const json = await res.json();
			state.workingUrl = url;
			return normalize(cfg, json);
		} catch (err) {
			state.lastError = `${url} -> ${err.message}`;
		} finally { clearTimeout(t); }
	}
	return null;
}

const online = { at: 0, snap: null };
function onlineUrls (cfg) {
	const nm = Math.max(1, Math.min(250, Math.round(cfg.radiusNm || 25)));
	const lat = Number(cfg.lat).toFixed(3), lon = Number(cfg.lon).toFixed(3);
	return [
		`${cfg.adsbFiBase || "https://opendata.adsb.fi/api/v2"}/lat/${lat}/lon/${lon}/dist/${nm}`,
		`${cfg.adsbBase || "https://api.adsb.lol/v2"}/point/${lat}/${lon}/${nm}`
	];
}
async function fetchOnline (cfg) {
	const ttl = (cfg.onlineRefreshSeconds || 15) * 1000;
	if (online.snap && Date.now() - online.at < ttl) return online.snap;
	if (cfg.lat == null || cfg.lon == null) return null;
	online.at = Date.now();   // also paces retries after a failure
	for (const url of onlineUrls(cfg)) {
		const ctl = new AbortController();
		const t = setTimeout(() => ctl.abort(), 8000);
		try {
			const res = await fetch(url, { headers: { Accept: "application/json", "User-Agent": cfg.userAgent || "FlightWall" }, signal: ctl.signal });
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const json = await res.json();   // HTML error pages throw here: never "no planes"
			const list = json.ac || json.aircraft;
			if (!Array.isArray(list)) throw new Error("no aircraft list");
			online.snap = normalize(cfg, { aircraft: list, now: json.now ? json.now / 1000 : Date.now() / 1000 });
			state.workingUrl = url.split("/api")[0].split("/v2")[0];
			return online.snap;
		} catch (err) {
			state.lastError = `${url.split("/v2")[0]} -> ${err.message}`;
		} finally { clearTimeout(t); }
	}
	return null;
}

async function fetchOverhead (cfg) {
	const mode = cfg.receiver || "auto";
	let snap = null;
	if (mode !== "online") snap = await fetchLocal(cfg);
	if (snap) state.source = "receiver";
	else if (mode !== "local") {
		snap = await fetchOnline(cfg);
		if (snap) state.source = "online";
	}
	if (snap) {
		state.last = snap;
		state.lastFetchOk = Date.now();
		state.lastError = null;
		return state.last;
	}
	// Every source failed: return the last good snapshot (may be empty).
	return state.last;
}

/* Find one aircraft by callsign in the latest local snapshot (used to fill
 * telemetry for a tracked flight if it happens to be over your antenna). */
function findByCallsign (callsign) {
	if (!callsign) return null;
	const cs = callsign.toUpperCase().replace(/\s+/g, "");
	// Snapshot older than 2 min? Don't trust it.
	if (Date.now() - state.lastFetchOk > 2 * 60 * 1000) return null;
	return state.last.aircraft.find(
		(a) => a.callsign && a.callsign.toUpperCase().replace(/\s+/g, "") === cs
	) || null;
}

function status () {
	return {
		source: state.source || null,
		workingUrl: state.workingUrl,
		lastFetchOk: state.lastFetchOk,
		lastError: state.lastError,
		count: state.last.aircraft.length
	};
}

module.exports = { fetchOverhead, findByCallsign, status };
