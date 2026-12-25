/* lib/geo.js — "Flying over <place>", answered offline.
 *
 * REPLACES BigDataCloud, which the wall has been calling from the server with
 * aircraft coordinates. Their fair-use policy forbids exactly that — calls must
 * come from the client, using the device's own location — and says such usage
 * "may be blocked". It works today; it's a trap waiting to spring. This has no
 * such problem because there is no service: the data lives on the Pi.
 *
 * DATA: GeoNames cities500 — every populated place on earth with more than 500
 * people, about 200,000 of them. Downloaded once (13 MB), then used forever
 * with no network at all. Public domain-ish (CC-BY).
 *
 * WHY IT READS BETTER
 * BigDataCloud answers "what administrative area is this point inside", which
 * near Dayton is "Greene County". GeoNames is a list of *places*, so it answers
 * "what town is this" and gives Dayton.
 *
 * THE SELECTION RULE — accuracy first
 * Size may only break ties between places you are genuinely near. It must never
 * let a distant city claim the aircraft:
 *
 *   1. anything within 25 km  -> pick the LARGEST        "Over Dayton, OH"
 *   2. else nearest within 80 km                          "Near Ozona, TX"
 *   3. else nothing
 *
 * 25 km is a hard ceiling for everyone, so flying over empty country 90 km from
 * Dallas names the town of 900 that's actually there — never Dallas. A
 * confidently wrong big-city name is worse than an unfamiliar accurate one.
 *
 * MEMORY: parallel typed arrays rather than 200k objects, so the whole thing is
 * ~20 MB on a Pi. Lookups go through a 1-degree grid, so they touch a few dozen
 * candidates instead of scanning everything.
 */

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const DEFAULT_FILE = "cities500";
const BASE_URL = "https://download.geonames.org/export/dump/";
const MAX_AGE = 180 * 24 * 60 * 60 * 1000;      // refresh twice a year

const state = {
	n: 0,
	lat: null, lon: null, pop: null,             // typed arrays
	name: null, region: null,                    // string arrays
	grid: null,                                  // "gy|gx" -> [indices]
	loading: null,
	failedAt: 0,
	source: null
};

function dataDir (cfg) {
	const dir = (cfg && cfg.dataDir) || path.join(__dirname, "..", "data");
	try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* exists */ }
	return dir;
}
const cf = (cfg, k, d) => (cfg && cfg[k] != null ? cfg[k] : d);

/* ---- Minimal ZIP reader -------------------------------------------------
 * Node's zlib does gzip, not .zip archives, and GeoNames ships .zip. These
 * archives contain exactly one file, so reading the local header and inflating
 * is enough — no dependency needed. */
function unzipSingle (buf) {
	if (buf.readUInt32LE(0) !== 0x04034b50) throw new Error("not a zip archive");
	const method = buf.readUInt16LE(8);
	const flags = buf.readUInt16LE(6);
	let compSize = buf.readUInt32LE(18);
	const nameLen = buf.readUInt16LE(26);
	const extraLen = buf.readUInt16LE(28);
	const start = 30 + nameLen + extraLen;

	// Bit 3 means the sizes live in a trailing descriptor and the header says 0.
	// Inflating to the end of the buffer still works; the stream stops itself.
	if (compSize === 0 || (flags & 0x08)) compSize = buf.length - start;

	const body = buf.subarray(start, start + compSize);
	if (method === 0) return body;                       // stored
	if (method !== 8) throw new Error(`unsupported zip method ${method}`);
	return zlib.inflateRawSync(body, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
}

/* ---- Parse the GeoNames tab-separated dump ------------------------------
 * Columns: 0 id, 1 name, 4 lat, 5 lon, 8 country, 10 admin1, 14 population */
function parse (text) {
	const lines = text.split("\n");
	const lat = new Float32Array(lines.length);
	const lon = new Float32Array(lines.length);
	const pop = new Uint32Array(lines.length);
	const name = new Array(lines.length);
	const region = new Array(lines.length);
	const grid = new Map();
	let n = 0;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (!line) continue;
		const f = line.split("\t");
		if (f.length < 15) continue;
		const la = +f[4], lo = +f[5];
		if (!isFinite(la) || !isFinite(lo)) continue;
		if (Math.abs(la) > 90 || Math.abs(lo) > 180) continue;

		lat[n] = la; lon[n] = lo;
		pop[n] = Math.min(4294967295, parseInt(f[14], 10) || 0);
		name[n] = f[1];
		// US/CA admin1 are the familiar two-letter codes; elsewhere fall back
		// to the country so we never print a bare FIPS number.
		const c = f[8], a1 = f[10];
		region[n] = (a1 && a1.length === 2 && /^[A-Z]{2}$/.test(a1)) ? a1 : c;

		const key = `${Math.floor(la)}|${Math.floor(lo)}`;
		let cell = grid.get(key);
		if (!cell) { cell = []; grid.set(key, cell); }
		cell.push(n);
		n++;
	}

	return { n, lat, lon, pop, name, region, grid };
}

async function download (cfg, file) {
	const url = cf(cfg, "geoCitiesUrl", BASE_URL + file + ".zip");
	console.log(`[geo] downloading the place-name database (one time, ~13 MB)…`);
	const res = await fetch(url, {
		headers: { "User-Agent": cf(cfg, "userAgent", "FlightWall/1.0") }
	});
	if (!res.ok) throw new Error(`HTTP ${res.status}`);
	const buf = Buffer.from(await res.arrayBuffer());
	if (buf.length < 100000) throw new Error("download looks truncated");
	return buf;
}

async function load (cfg) {
	if (state.grid) return true;
	if (state.loading) return state.loading;
	if (state.failedAt && Date.now() - state.failedAt < 10 * 60 * 1000) return false;

	state.loading = (async () => {
		const file = cf(cfg, "geoCitiesFile", DEFAULT_FILE);
		const dir = dataDir(cfg);
		const txtPath = path.join(dir, file + ".txt");
		const zipPath = path.join(dir, file + ".zip");
		let text = null, source = null;

		try {
			// 1) Already unzipped (either by us before, or by hand).
			try {
				const st = fs.statSync(txtPath);
				if (Date.now() - st.mtimeMs < MAX_AGE) {
					text = fs.readFileSync(txtPath, "utf8"); source = txtPath;
				}
			} catch (e) { /* not there */ }

			// 2) A zip on disk.
			if (!text) {
				try {
					const st = fs.statSync(zipPath);
					if (Date.now() - st.mtimeMs < MAX_AGE) {
						text = unzipSingle(fs.readFileSync(zipPath)).toString("utf8");
						source = zipPath;
					}
				} catch (e) { /* not there */ }
			}

			// 3) Fetch it.
			if (!text) {
				const buf = await download(cfg, file);
				fs.writeFileSync(zipPath, buf);
				text = unzipSingle(buf).toString("utf8");
				source = zipPath + " (downloaded)";
			}

			const parsed = parse(text);
			Object.assign(state, parsed, { source });
			console.log(`[geo] ready — ${parsed.n} places, no API needed`);
			return true;
		} catch (err) {
			console.warn(`[geo] unavailable (${err.message}); "flying over" will be blank`);
			state.failedAt = Date.now();
			return false;
		} finally {
			state.loading = null;
		}
	})();
	return state.loading;
}

function haversineKm (lat1, lon1, lat2, lon2) {
	const R = 6371, rad = Math.PI / 180;
	const dLat = (lat2 - lat1) * rad, dLon = (lon2 - lon1) * rad;
	const a = Math.sin(dLat / 2) ** 2
		+ Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) ** 2;
	return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/* lat/lon -> { name, region, label, distanceKm, tier } | null */
async function nearest (cfg, lat, lon) {
	if (typeof lat !== "number" || typeof lon !== "number") return null;
	if (!isFinite(lat) || !isFinite(lon)) return null;
	if (Math.abs(lat) < 0.5 && Math.abs(lon) < 0.5) return null;   // null island
	if (!(await load(cfg))) return null;

	const nearKm = cf(cfg, "geoNearKm", 25);
	const farKm = cf(cfg, "geoFarKm", 80);

	// 5x5 cells of 1 degree — comfortably covers the 80 km far ring even where
	// longitude degrees are short.
	const gy = Math.floor(lat), gx = Math.floor(lon);
	let bestNear = -1, bestNearPop = -1;
	let bestFar = -1, bestFarDist = Infinity;

	for (let dy = -2; dy <= 2; dy++) {
		for (let dx = -2; dx <= 2; dx++) {
			const cell = state.grid.get(`${gy + dy}|${gx + dx}`);
			if (!cell) continue;
			for (const i of cell) {
				const d = haversineKm(lat, lon, state.lat[i], state.lon[i]);
				if (d <= nearKm) {
					// Tier 1: largest wins, distance only breaks exact ties.
					if (state.pop[i] > bestNearPop) { bestNearPop = state.pop[i]; bestNear = i; }
				} else if (d <= farKm && d < bestFarDist) {
					// Tier 2: plain nearest, whatever its size.
					bestFarDist = d; bestFar = i;
				}
			}
		}
	}

	const idx = bestNear >= 0 ? bestNear : bestFar;
	if (idx < 0) return null;                      // ocean, wilderness — say nothing
	const tier = bestNear >= 0 ? "over" : "near";
	const dist = haversineKm(lat, lon, state.lat[idx], state.lon[idx]);
	const nm = state.name[idx];
	const rg = state.region[idx];
	return {
		name: nm,
		region: rg || null,
		distanceKm: Math.round(dist),
		tier,
		// "Over" vs "Near" stops the display implying more precision than it has.
		label: rg ? `${nm}, ${rg}` : nm
	};
}

function status () {
	return {
		loaded: !!state.grid,
		places: state.n,
		cells: state.grid ? state.grid.size : 0,
		source: state.source,
		lastFailure: state.failedAt || null
	};
}

module.exports = { nearest, load, status, haversineKm, unzipSingle };
