/* lib/acdb.js — aircraft registration + type, read straight off YOUR Pi.
 *
 * tar1090 ships an offline database (html/db-<hash>/) mapping ICAO hex codes
 * to registration and aircraft type. It's a trie split across gzipped JSON
 * files, exactly as tar1090's own dbloader.js walks it:
 *
 *   hex A39781 -> load "A.js";  is "39781" a key?      -> record
 *                 else, does A.js list child "A3"?     -> load "A3.js"
 *                 is "9781" a key?                     -> record   ... etc.
 *
 * Records are arrays: [ registration, icaoTypeCode, flags... ]
 *
 * This is completely offline: no API, no key, no rate limit, and it covers
 * general-aviation and private aircraft that commercial feeds often miss.
 */

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const CANDIDATE_ROOTS = [
	"/usr/local/share/tar1090/html",
	"/usr/share/tar1090/html",
	"/usr/local/share/tar1090",
	"/usr/share/tar1090"
];

const state = {
	dir: undefined,      // resolved db directory (null = not found)
	files: new Map(),    // bkey -> parsed JSON (LRU-ish)
	misses: new Set(),   // bkeys with no file, so we stop re-checking
	maxFiles: 40
};

/* Locate the db-<hash> folder once. */
function dbDir (cfg) {
	if (state.dir !== undefined) return state.dir;
	state.dir = null;
	const explicit = cfg && cfg.tar1090DbDir;
	const roots = explicit ? [explicit] : CANDIDATE_ROOTS;
	for (const root of roots) {
		try {
			// An explicit path may already BE the db folder.
			if (explicit && fs.existsSync(path.join(root, "A.js"))) { state.dir = root; break; }
			const hit = fs.readdirSync(root).find((n) => /^db(-|$)/.test(n));
			if (hit && fs.statSync(path.join(root, hit)).isDirectory()) {
				state.dir = path.join(root, hit);
				break;
			}
		} catch (e) { /* try next root */ }
	}
	if (state.dir) console.log(`[acdb] using tar1090 aircraft database: ${state.dir}`);
	else console.warn("[acdb] tar1090 aircraft database not found — set tar1090DbDir in config.js");
	return state.dir;
}

/* Load and parse one prefix file. Files are gzipped on disk (tar1090 serves
 * them with Content-Encoding: gzip), but handle plain JSON too. */
function loadPrefix (cfg, bkey) {
	if (state.files.has(bkey)) return state.files.get(bkey);
	if (state.misses.has(bkey)) return null;
	const dir = dbDir(cfg);
	if (!dir) return null;

	const file = path.join(dir, `${bkey}.js`);
	let data = null;
	try {
		let buf = fs.readFileSync(file);
		if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
		data = JSON.parse(buf.toString("utf8"));
	} catch (e) {
		if (e.code !== "ENOENT") console.warn(`[acdb] ${bkey}.js: ${e.message}`);
		state.misses.add(bkey);
		return null;
	}

	// Keep memory sane on a Pi — evict the oldest entry when we're full.
	if (state.files.size >= state.maxFiles) {
		state.files.delete(state.files.keys().next().value);
	}
	state.files.set(bkey, data);
	return data;
}

function parseRecord (rec) {
	if (!rec) return null;
	if (Array.isArray(rec)) {
		return {
			registration: rec[0] || null,
			type: rec[1] || null,
			// rec[3] is a long description in some builds; keep it if present.
			typeLong: (typeof rec[7] === "string" && rec[7]) || null
		};
	}
	if (typeof rec === "object") {
		return {
			registration: rec.r || rec.reg || null,
			type: rec.t || rec.type || null,
			typeLong: rec.desc || null
		};
	}
	return null;
}

/* hex -> { registration, type, typeLong } | null   (walks the trie) */
function lookup (cfg, hex) {
	const icao = String(hex || "").trim().toUpperCase();
	if (!icao || icao.startsWith("~")) return null;   // ~ = non-ICAO (TIS-B etc.)
	for (let level = 1; level <= icao.length; level++) {
		const bkey = icao.substring(0, level);
		const dkey = icao.substring(level);
		const data = loadPrefix(cfg, bkey);
		if (!data) return null;
		if (Object.prototype.hasOwnProperty.call(data, dkey)) return parseRecord(data[dkey]);
		const children = data.children;
		if (Array.isArray(children) && children.includes(bkey + dkey.substring(0, 1))) continue;
		return null;
	}
	return null;
}

function status (cfg) {
	return {
		dir: dbDir(cfg),
		filesCached: state.files.size,
		prefixesMissing: state.misses.size
	};
}

module.exports = { lookup, status };
