/* lib/airports.js — airport coordinates, offline and free.
 *
 * The flight card's little route map needs the lat/lon of the origin and
 * destination airports. We used to ask AeroAPI for those (a paid call each).
 * Instead we download the OurAirports public-domain database ONCE (~10 MB CSV,
 * every airport on earth) and keep it on the Pi. After that, every lookup is a
 * hash-table hit: no API, no key, no rate limit, works offline.
 *
 *   data/airports.csv   <- downloaded on first run, refreshed every 90 days
 *
 * Lookups accept either an ICAO code (KJFK) or an IATA code (JFK).
 * If the download ever fails we simply return null and the caller falls back
 * to its other sources, so this can never break the dashboard.
 */

const fs = require("fs");
const path = require("path");

const SOURCE = "https://davidmegginson.github.io/ourairports-data/airports.csv";
const MAX_AGE = 90 * 24 * 60 * 60 * 1000;    // re-download quarterly

const state = {
	byIcao: null,      // null = not loaded yet
	byIata: null,
	loading: null,     // in-flight promise, so we only ever load once
	failedAt: 0
};

function csvPath (cfg) {
	const dir = (cfg && cfg.dataDir) || path.join(__dirname, "..", "data");
	try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* already there */ }
	return path.join(dir, "airports.csv");
}

/* Split one CSV line, honouring "quoted, fields" and "" escapes. */
function splitCsv (line) {
	const out = [];
	let cur = "", inQ = false;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (inQ) {
			if (ch === '"') {
				if (line[i + 1] === '"') { cur += '"'; i++; }
				else inQ = false;
			} else cur += ch;
		} else if (ch === '"') inQ = true;
		else if (ch === ",") { out.push(cur); cur = ""; }
		else cur += ch;
	}
	out.push(cur);
	return out;
}

function parse (text) {
	const lines = text.split(/\r?\n/);
	const head = splitCsv(lines[0] || "");
	const col = (name) => head.indexOf(name);
	const cIdent = col("ident"), cName = col("name"), cLat = col("latitude_deg"),
		cLon = col("longitude_deg"), cCity = col("municipality"),
		// icao_code is the authoritative column; gps_code is the older one and
		// some rows only have that, so accept either.
		cIcao = col("icao_code"), cGps = col("gps_code"),
		cIata = col("iata_code"), cType = col("type");
	if (cIdent < 0 || cLat < 0 || cLon < 0) throw new Error("unexpected CSV columns");

	const byIcao = new Map(), byIata = new Map();
	for (let i = 1; i < lines.length; i++) {
		if (!lines[i]) continue;
		const f = splitCsv(lines[i]);
		const type = f[cType] || "";
		// Skip heliports/closed strips/seaplane bases — airliners don't use them
		// and dropping them keeps memory small on a Pi.
		if (!/airport$/.test(type) || type === "closed") continue;
		const lat = parseFloat(f[cLat]), lon = parseFloat(f[cLon]);
		if (!isFinite(lat) || !isFinite(lon)) continue;
		if (Math.abs(lat) > 90 || Math.abs(lon) > 180) continue;

		const rec = {
			icao: ((cIcao >= 0 ? f[cIcao] : "") || (cGps >= 0 ? f[cGps] : "")
				|| f[cIdent] || "").toUpperCase() || null,
			iata: (cIata >= 0 ? f[cIata] : "").toUpperCase() || null,
			name: f[cName] || null,
			city: (cCity >= 0 ? f[cCity] : "") || null,
			lat, lon
		};
		const ident = (f[cIdent] || "").toUpperCase();
		if (ident) byIcao.set(ident, rec);
		if (rec.icao && !byIcao.has(rec.icao)) byIcao.set(rec.icao, rec);
		// Large airports win a contested IATA code (e.g. duplicated in the data).
		if (rec.iata && (!byIata.has(rec.iata) || type === "large_airport")) {
			byIata.set(rec.iata, rec);
		}
	}
	return { byIcao, byIata };
}

async function download (file, cfg) {
	const url = (cfg && cfg.airportsCsvUrl) || SOURCE;
	console.log("[airports] downloading the airport database (one time, ~10 MB)…");
	const res = await fetch(url, {
		headers: { "User-Agent": (cfg && cfg.userAgent) || "FlightWall/1.0" }
	});
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	const text = await res.text();
	if (text.length < 100000) throw new Error("download looks truncated");
	fs.writeFileSync(file, text);
	return text;
}

/* Load into memory; downloads first if the file is missing or stale. */
async function load (cfg) {
	if (state.byIcao) return true;
	if (state.loading) return state.loading;
	// After a failure, wait 10 minutes before trying the network again.
	if (state.failedAt && Date.now() - state.failedAt < 10 * 60 * 1000) return false;

	state.loading = (async () => {
		const file = csvPath(cfg);
		let text = null;
		try {
			const st = fs.statSync(file);
			if (Date.now() - st.mtimeMs < MAX_AGE) text = fs.readFileSync(file, "utf8");
		} catch (e) { /* not downloaded yet */ }

		try {
			if (!text) text = await download(file, cfg);
			const { byIcao, byIata } = parse(text);
			state.byIcao = byIcao;
			state.byIata = byIata;
			console.log(`[airports] ready — ${byIcao.size} airports, no API needed`);
			return true;
		} catch (err) {
			console.warn(`[airports] unavailable (${err.message}); falling back to other sources`);
			state.failedAt = Date.now();
			return false;
		} finally {
			state.loading = null;
		}
	})();
	return state.loading;
}

/* "KJFK" or "JFK" -> { code, lat, lon, name, city } | null */
async function lookup (cfg, code) {
	const c = String(code || "").trim().toUpperCase();
	if (!c) return null;
	if (!(await load(cfg))) return null;
	const rec = state.byIcao.get(c) || state.byIata.get(c)
		// A 3-letter US code is often the ICAO minus its leading K (JFK/KJFK).
		|| (c.length === 3 ? state.byIcao.get("K" + c) : null);
	if (!rec) return null;
	// icao/iata are carried through because the dep/arr METAR strip needs the
	// 4-letter ICAO code, while labels want the IATA one.
	return {
		code: c, lat: rec.lat, lon: rec.lon, name: rec.name, city: rec.city,
		icao: rec.icao || null, iata: rec.iata || null
	};
}

function status () {
	return {
		loaded: !!state.byIcao,
		airports: state.byIcao ? state.byIcao.size : 0,
		lastFailure: state.failedAt || null
	};
}

module.exports = { lookup, load, status };
