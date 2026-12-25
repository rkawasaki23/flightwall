/* lib/sightings.js — what kind of plane is this, and is it worth a second look?
 *
 * Feeds the v3 wall's extras. Everything here is local and free except the
 * GA name lookup, which asks adsbdb (keyless) once per airframe, ever.
 *   kindOf()      airline / cargo / ga / other
 *   gaInfo()      "N12345 · Cessna 172" for tail-only planes
 *   special()     medevac or police, from callsign or tail
 *   isRare()      types the wall should frame in gold
 *   inPattern()   low and circling near home (needs a few polls of history)
 *   emergency()   squawk 7500 / 7600 / 7700
 *   tally()       how many different planes passed today
 */
const fs = require("fs");
const path = require("path");
const { CARGO_IATA, callsignToIata, AIRCRAFT_TYPES } = require("./airlines");

function dataDir (cfg) { return (cfg && cfg.dataDir) || path.join(__dirname, "..", "data"); }
function nmBetween (aLat, aLon, bLat, bLon) {
	const r = Math.PI / 180, R = 3440.065;
	const dLat = (bLat - aLat) * r, dLon = (bLon - aLon) * r;
	const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(dLon / 2) ** 2;
	return 2 * R * Math.asin(Math.sqrt(h));
}

/* ---- Kind ---------------------------------------------------------------- */
const AIRLINE_CS = /^[A-Z]{3}\d{1,4}[A-Z]{0,2}$/;
// A US tail (N + 1-5 characters), or any callsign that IS the registration.
const N_NUMBER = /^N[1-9][0-9A-Z]{0,4}$/;
function isTailOnly (a) {
	const cs = (a.callsign || "").toUpperCase();
	const reg = (a.registration || "").toUpperCase().replace(/-/g, "");
	if (!cs) return !!reg;
	return N_NUMBER.test(cs) || (reg && cs.replace(/-/g, "") === reg);
}
function kindOf (a) {
	const cs = (a.callsign || "").toUpperCase();
	if (AIRLINE_CS.test(cs) && !N_NUMBER.test(cs)) {
		return CARGO_IATA.has(callsignToIata(cs)) ? "cargo" : "airline";
	}
	if (isTailOnly(a)) return "ga";
	return "other";
}

/* ---- GA names ------------------------------------------------------------- */
// The common small types by ICAO code: short, the way a pilot says them.
const GA_TYPES = {
	C150: "Cessna 150", C152: "Cessna 152", C162: "Cessna Skycatcher", C170: "Cessna 170",
	C172: "Cessna 172", C177: "Cessna Cardinal", C182: "Cessna 182", C206: "Cessna 206",
	C208: "Cessna Caravan", C210: "Cessna 210", C310: "Cessna 310", C340: "Cessna 340",
	C414: "Cessna 414", C421: "Cessna 421", C25A: "Citation CJ2", C25B: "Citation CJ3",
	C510: "Citation Mustang", C525: "Citation CJ", C560: "Citation V", C56X: "Citation Excel",
	C680: "Citation Sovereign", C68A: "Citation Latitude", C700: "Citation Longitude",
	P28A: "Piper Cherokee", P28B: "Piper Cherokee", P28R: "Piper Arrow", PA28: "Piper Cherokee",
	PA32: "Piper Saratoga", P32R: "Piper Saratoga", PA34: "Piper Seneca", PA44: "Piper Seminole",
	PA46: "Piper Malibu", PA18: "Piper Super Cub", PA24: "Piper Comanche", PA31: "Piper Navajo",
	SR20: "Cirrus SR20", SR22: "Cirrus SR22", S22T: "Cirrus SR22T", SF50: "Cirrus Vision Jet",
	DA40: "Diamond DA40", DA42: "Diamond DA42", DA62: "Diamond DA62", DA20: "Diamond DA20",
	BE33: "Beech Debonair", BE35: "Beech Bonanza", BE36: "Beech Bonanza", BE55: "Beech Baron",
	BE58: "Beech Baron", BE9L: "King Air 90", BE20: "King Air 200", B350: "King Air 350",
	M20P: "Mooney M20", M20T: "Mooney M20", RV7: "Van's RV-7", RV8: "Van's RV-8", RV10: "Van's RV-10",
	TBM7: "TBM 700", TBM8: "TBM 850", TBM9: "TBM 900", PC12: "Pilatus PC-12", PC24: "Pilatus PC-24",
	R22: "Robinson R22", R44: "Robinson R44", R66: "Robinson R66", EC35: "Airbus H135",
	EC45: "Airbus H145", EC30: "Airbus H130", AS50: "Airbus H125", B06: "Bell 206", B407: "Bell 407",
	B429: "Bell 429", A109: "AW109", A139: "AW139", S76: "Sikorsky S-76",
	E55P: "Phenom 300", E50P: "Phenom 100", LJ45: "Learjet 45", LJ75: "Learjet 75",
	GLF4: "Gulfstream IV", GLF5: "Gulfstream V", GLF6: "Gulfstream G650", GLEX: "Global Express",
	CL30: "Challenger 300", CL35: "Challenger 350", CL60: "Challenger 600", FA50: "Falcon 50",
	F900: "Falcon 900", F2TH: "Falcon 2000", HDJT: "HondaJet", AT8T: "Air Tractor", J3: "Piper Cub"
};
const PROP_TYPES = /^(C1[5-9]\d|C2[01]\d|C3[14]0|C4[12][14]|C208|P28|PA|P32|SR2|S22|DA[2-6]|BE[3-9]|M20|RV|TBM|PC12|R[246][246]|EC|AS|B06|B407|B429|A109|A139|S76|AT8|J3|B350|BE20|BE9)/;
// Rotorcraft: ADS-B category A7, or a known helicopter type.
const HELI_TYPES = /^(R22|R44|R66|EC\d|AS\d|B06|B407|B429|A109|A139|S76|H\d|UH|AH|MI)/;

const gaCache = { loaded: false, file: null, map: {} };   // hex -> { name, at } (name null = miss)
const gaPending = new Set();
function loadGa (cfg) {
	if (gaCache.loaded) return;
	gaCache.loaded = true;
	gaCache.file = path.join(dataDir(cfg), "ga-aircraft.json");
	try { gaCache.map = JSON.parse(fs.readFileSync(gaCache.file, "utf8")); } catch (e) { gaCache.map = {}; }
}
function saveGa () {
	try { fs.mkdirSync(path.dirname(gaCache.file), { recursive: true }); fs.writeFileSync(gaCache.file, JSON.stringify(gaCache.map)); }
	catch (e) { /* fail soft */ }
}
const MISS_RETRY_MS = 24 * 3600000;
// One adsbdb request per airframe, ever (misses retried after a day), in the
// background: the wall shows the ICAO type until the name arrives.
function askAdsbdb (cfg, hex) {
	if (gaPending.has(hex)) return;
	gaPending.add(hex);
	const ctl = new AbortController();
	const t = setTimeout(() => ctl.abort(), 8000);
	fetch(`https://api.adsbdb.com/v0/aircraft/${encodeURIComponent(hex)}`, { signal: ctl.signal, headers: { "User-Agent": cfg.userAgent || "FlightWall" } })
		.then(async (r) => {
			let name = null, reg = null, icao = null;
			if (r.ok) {
				const j = await r.json();
				const ac = j && j.response && j.response.aircraft;
				if (ac) {
					icao = ac.icao_type || null; reg = ac.registration || null;
					name = GA_TYPES[icao] || [ac.manufacturer, ac.type].filter(Boolean).join(" ").replace(/\s+/g, " ").slice(0, 32) || null;
				}
			}
			gaCache.map[hex] = { name, reg, icao, at: Date.now() };
			saveGa();
		})
		.catch(() => { gaCache.map[hex] = { name: null, at: Date.now() }; })
		.finally(() => { clearTimeout(t); gaPending.delete(hex); });
}
function gaInfo (cfg, a) {
	loadGa(cfg);
	const hex = (a.hex || "").toLowerCase();
	const tail = ((a.registration || a.callsign || "").toUpperCase()) || null;
	let name = a.type ? GA_TYPES[a.type] : null;
	const hit = gaCache.map[hex];
	if (!name && hit && hit.name) name = hit.name;
	if (!name && hex && (!hit || (!hit.name && Date.now() - hit.at > MISS_RETRY_MS))) askAdsbdb(cfg, hex);
	if (!name && a.type) name = (AIRCRAFT_TYPES && AIRCRAFT_TYPES[a.type]) || a.type;
	const t = a.type || (hit && hit.icao) || "";
	const heli = a.category === "A7" || HELI_TYPES.test(t);
	return {
		tail: tail || (hit && hit.reg) || null,
		name: name || null,
		label: [tail || (hit && hit.reg), name].filter(Boolean).join(" · ") || null,
		icon: heli ? "heli" : (PROP_TYPES.test(t) || !t ? "prop" : "jet")
	};
}

/* ---- Medevac / police ------------------------------------------------------ */
// Conservative defaults; add local operators' tails in config.js.
const MEDEVAC_CS = /^(LIFE|MEDIC|MEDSTAR|MED\d|EVAC|ANGEL|TRAUMA|AIRCARE|AIRMED|MERCY|LIFEFLT|LN\d)/;
const POLICE_CS = /^(POLICE|SHERIFF|COPTER|TROOPER|CBP\d|FHP|SO\d|PD\d)/;
function special (cfg, a) {
	const cs = (a.callsign || "").toUpperCase();
	const reg = (a.registration || "").toUpperCase();
	const has = (list) => (list || []).map((x) => String(x).toUpperCase()).some((x) => x === cs || x === reg);
	if (has(cfg.medevacTails) || MEDEVAC_CS.test(cs)) return "medevac";
	if (has(cfg.policeTails) || POLICE_CS.test(cs)) return "police";
	return null;
}

/* ---- Rare ----------------------------------------------------------------- */
const RARE_TYPES = new Set([
	"A124", "A225", "AN12", "AN22", "AN26", "IL76", "IL96", "A388", "A3ST", "A337", "BLCF",
	"B741", "B742", "B743", "B744", "B748", "B74S", "B74R", "DC10", "MD11", "DC8", "DC3",
	"CONC", "B52", "B1", "B2", "C5", "C5M", "C17", "KC10", "K35R", "KC46", "E3TF", "E3CF",
	"E6", "P8", "U2", "V22", "H47", "F35", "F22", "F16", "F15", "F18", "FA18", "A10", "T38",
	"B17", "B25", "B29", "P51", "SPIT", "C47", "DC6", "L049", "CVLT", "AN2", "B377"
]);
function isRare (cfg, a) {
	const t = (a.type || "").toUpperCase();
	if (!t) return false;
	return RARE_TYPES.has(t) || (cfg.rareTypes || []).map((x) => String(x).toUpperCase()).includes(t);
}

/* ---- In the pattern: low and circling near home ---------------------------
 * The wall polls every few seconds, so each plane's track builds a short
 * history. Circling = its heading has turned through most of a full circle
 * the same way within the last 8 minutes, while low and near home. */
const hist = new Map();   // hex -> [{t, track}]
const HIST_MS = 8 * 60000;
function remember (snapshotAircraft) {
	const now = Date.now();
	for (const a of snapshotAircraft || []) {
		if (!a.hex || a.track == null) continue;
		const h = hist.get(a.hex) || [];
		if (!h.length || now - h[h.length - 1].t > 4000) h.push({ t: now, track: a.track });
		while (h.length && now - h[0].t > HIST_MS) h.shift();
		hist.set(a.hex, h);
	}
	if (hist.size > 2000) for (const [k, h] of hist) if (!h.length || now - h[h.length - 1].t > HIST_MS) hist.delete(k);
}
function inPattern (cfg, a) {
	if (a.altitude == null || a.altitude > (cfg.patternMaxFt || 3000) || a.onGround) return false;
	if (cfg.lat == null || nmBetween(cfg.lat, cfg.lon, a.lat, a.lon) > (cfg.patternRadiusNm || 8)) return false;
	const h = hist.get(a.hex) || [];
	let turn = 0;
	for (let i = 1; i < h.length; i++) {
		let d = h[i].track - h[i - 1].track;
		if (d > 180) d -= 360; else if (d < -180) d += 360;
		turn += d;
	}
	return Math.abs(turn) >= 300;
}

/* ---- Emergencies ---------------------------------------------------------- */
const SQUAWK = { 7500: "Hijack", 7600: "Radio failure", 7700: "Emergency" };
function emergency (a) {
	const s = String(a.squawk || "");
	return SQUAWK[s] ? { squawk: s, meaning: SQUAWK[s] } : null;
}

/* ---- Daily tally ---------------------------------------------------------- */
const tal = { loaded: false, file: null, day: null, hexes: new Set(), dirty: false };
function localDay (cfg) {
	return new Date().toLocaleDateString("en-CA", { timeZone: cfg.timeZone || "America/New_York" });
}
function tally (cfg, aircraft) {
	if (!tal.loaded) {
		tal.loaded = true;
		tal.file = path.join(dataDir(cfg), "tally.json");
		try { const j = JSON.parse(fs.readFileSync(tal.file, "utf8")); tal.day = j.day; tal.hexes = new Set(j.hexes || []); } catch (e) { /* first run */ }
		setInterval(() => {
			if (!tal.dirty) return;
			tal.dirty = false;
			try { fs.mkdirSync(path.dirname(tal.file), { recursive: true }); fs.writeFileSync(tal.file, JSON.stringify({ day: tal.day, hexes: [...tal.hexes] })); } catch (e) { /* fail soft */ }
		}, 60000).unref();
	}
	const day = localDay(cfg);
	if (tal.day !== day) { tal.day = day; tal.hexes = new Set(); tal.dirty = true; }
	for (const a of aircraft || []) {
		if (!a.hex || tal.hexes.has(a.hex)) continue;
		tal.hexes.add(a.hex); tal.dirty = true;
	}
	return tal.hexes.size;
}

module.exports = { kindOf, isTailOnly, gaInfo, special, isRare, remember, inPattern, emergency, tally, nmBetween, GA_TYPES };
