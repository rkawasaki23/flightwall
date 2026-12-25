/* lib/taf.js — METAR (current) + TAF (forecast) aviation weather.
 *
 * Data from NOAA's Aviation Weather Center Data API (keyless, free):
 *   https://aviationweather.gov/api/data/metar?ids=KJFK&format=json
 *   https://aviationweather.gov/api/data/taf?ids=KJFK&format=json
 * We fetch both for the configured airports, cache for wxRefreshMinutes, and
 * hand the browser a compact structured payload it renders on the left panel.
 */

const cache = { data: null, fetchedAt: 0, key: "" };
const BASE = "https://aviationweather.gov/api/data";

function ttlMs (cfg) { return (cfg.wxRefreshMinutes || 10) * 60 * 1000; }
function airportsOf (cfg) {
	return (cfg.wxAirports || (cfg.metarAirport ? [cfg.metarAirport] : [])).map((s) => String(s).trim().toUpperCase()).filter(Boolean);
}

async function fetchJson (url) {
	const res = await fetch(url, { headers: { Accept: "application/json" } });
	if (!res.ok) throw new Error(`AWC HTTP ${res.status}`);
	return res.json();
}
function indexByIcao (arr) {
	const m = {};
	for (const x of (arr || [])) if (x && x.icaoId) m[x.icaoId.toUpperCase()] = x;
	return m;
}

function metarOut (m) {
	if (!m) return null;
	return {
		raw: m.rawOb || null,
		obsTime: m.reportTime || (m.obsTime ? new Date(m.obsTime * 1000).toISOString() : null),
		wdir: m.wdir, wspd: m.wspd, wgst: m.wgst || null,
		visib: m.visib, temp: m.temp, dewp: m.dewp, altim: m.altim,
		wx: m.wxString || null,
		clouds: m.clouds || []
	};
}
function tafOut (t) {
	if (!t) return null;
	return {
		raw: t.rawTAF || null,
		issue: t.issueTime || null,
		validFrom: t.validTimeFrom || null,
		validTo: t.validTimeTo || null,
		periods: (t.fcsts || []).map((f) => ({
			from: f.timeFrom, to: f.timeTo,
			change: f.fcstChange || "FM",
			prob: f.probability || null,
			wdir: f.wdir, wspd: f.wspd, wgst: f.wgst || null,
			visib: f.visib, wx: f.wxString || null,
			clouds: f.clouds || []
		}))
	};
}

async function getData (cfg) {
	const airports = airportsOf(cfg);
	if (!airports.length) return { airports: [], updatedAt: Date.now() };

	const key = airports.join(",");
	if (cache.data && cache.key === key && Date.now() - cache.fetchedAt < ttlMs(cfg)) {
		return cache.data;
	}

	let metars = [], tafs = [];
	try { metars = await fetchJson(`${BASE}/metar?ids=${encodeURIComponent(key)}&format=json`); }
	catch (e) { console.warn(`[taf] metar: ${e.message}`); }
	try { tafs = await fetchJson(`${BASE}/taf?ids=${encodeURIComponent(key)}&format=json`); }
	catch (e) { console.warn(`[taf] taf: ${e.message}`); }

	const mBy = indexByIcao(metars), tBy = indexByIcao(tafs);
	const out = airports.map((icao) => {
		const m = mBy[icao], t = tBy[icao];
		return {
			icao,
			name: (m && m.name) || (t && t.name) || icao,
			fltCat: (m && m.fltCat) || null,   // VFR / MVFR / IFR / LIFR
			metar: metarOut(m),
			taf: tafOut(t)
		};
	});

	cache.data = { airports: out, updatedAt: Date.now() };
	cache.fetchedAt = Date.now();
	cache.key = key;
	return cache.data;
}

/* Ad-hoc METARs for arbitrary airports (the active flight's dep/arr strip).
 * Per-airport cache so repeated card polls are free between refreshes. */
const metarCache = {}; // icao -> { data, fetchedAt }
async function getMetars (cfg, icaos) {
	const ttl = ttlMs(cfg);
	const want = [...new Set((icaos || []).map((s) => String(s).trim().toUpperCase()).filter(Boolean))];
	const need = want.filter((k) => !(metarCache[k] && Date.now() - metarCache[k].fetchedAt < ttl));
	if (need.length) {
		try {
			const arr = await fetchJson(`${BASE}/metar?ids=${encodeURIComponent(need.join(","))}&format=json`);
			const by = indexByIcao(arr);
			for (const k of need) {
				const m = by[k] || null;
				metarCache[k] = {
					data: m ? { icao: k, name: m.name || k, fltCat: m.fltCat || null, metar: metarOut(m) } : null,
					fetchedAt: Date.now()
				};
			}
		} catch (e) {
			console.warn(`[taf] metars ${need.join(",")}: ${e.message}`);
		}
	}
	return want.map((k) => (metarCache[k] && metarCache[k].data) || { icao: k, name: k, fltCat: null, metar: null });
}

/* Today's high and low so far, from the station's own observations since
 * local midnight (config.js timeZone). NOAA's free TAF forecasts no temperatures, so
 * this is the honest free answer: in the morning the "high" is the high so
 * far. One request per refresh (default 30 min) — same keyless NOAA API. */
const todayCache = {}; // icao -> { data, fetchedAt }
async function getToday (cfg, icao) {
	const k = String(icao || (airportsOf(cfg)[0]) || "").trim().toUpperCase();
	const ttl = (cfg.wxTodayRefreshMinutes || 30) * 60 * 1000;
	const c = todayCache[k];
	if (c && Date.now() - c.fetchedAt < ttl) return c.data;
	let data = (c && c.data) || { icao: k, highC: null, lowC: null, observations: 0 };
	try {
		const arr = await fetchJson(`${BASE}/metar?ids=${encodeURIComponent(k)}&format=json&hours=24`);
		const dayOf = (ms) => new Date(ms).toLocaleDateString("en-CA", { timeZone: cfg.timeZone || "America/New_York" });
		const today = dayOf(Date.now());
		const temps = (arr || [])
			.filter((m) => m && typeof m.temp === "number" && m.obsTime && dayOf(m.obsTime * 1000) === today)
			.map((m) => m.temp);
		data = {
			icao: k,
			highC: temps.length ? Math.max(...temps) : null,
			lowC: temps.length ? Math.min(...temps) : null,
			observations: temps.length,
			sinceMidnight: true
		};
	} catch (e) {
		console.warn(`[taf] today ${k}: ${e.message}`);
	}
	todayCache[k] = { data, fetchedAt: Date.now() };
	return data;
}

module.exports = { getData, getMetars, getToday };
