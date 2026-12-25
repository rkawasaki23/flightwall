/* lib/tracked.js — user-entered flight tracking.
 *
 * These are flights someone types into the phone entry box (not from a
 * calendar). Each one is stored to disk (so a reboot doesn't lose it) and
 * rendered on the wall as a card, using the same pipeline as the calendar cards
 * (calendar.getFlightStatus). Entries auto-expire once the flight has
 * landed (plus your post-arrival window), or after a hard max age if AeroAPI
 * never finds them.
 */

const fs = require("fs");
const path = require("path");
const aeroapi = require("./aeroapi");
const calendar = require("./calendar");

const FILE = path.join(__dirname, "..", "data", "tracked.json");

let items = load();

function load () {
	try { return JSON.parse(fs.readFileSync(FILE, "utf8")) || []; }
	catch (e) { return []; }
}
function save () {
	try {
		fs.mkdirSync(path.dirname(FILE), { recursive: true });
		fs.writeFileSync(FILE, JSON.stringify(items, null, 2));
	} catch (e) { console.warn(`[tracked] save failed: ${e.message}`); }
}

function cap (cfg) { return cfg.trackedMax || 3; }
function maxAgeMs (cfg) { return (cfg.trackedMaxAgeHours || 24) * 60 * 60 * 1000; }
function normIdent (s) { return (s || "").toUpperCase().replace(/\s+/g, ""); }
function httpErr (status, msg) { const e = new Error(msg); e.status = status; return e; }

function list () {
	return items.map((x) => ({ id: x.id, ident: x.ident, label: x.label || null }));
}

/* Add a flight by number. Validates against AeroAPI so we don't store dead
 * entries; enforces the cap and rejects duplicates. */
async function add (cfg, rawIdent, label) {
	if (!aeroapi.hasKey(cfg)) throw httpErr(400, "AeroAPI key required to track flights (set it in config.js).");
	const ident = normIdent(rawIdent);
	if (!/^[A-Z0-9]{3,8}$/.test(ident) || !/\d/.test(ident)) {
		throw httpErr(400, "Enter a flight number like AA1140.");
	}
	if (items.some((x) => x.ident === ident)) throw httpErr(409, "That flight is already being tracked.");
	if (items.length >= cap(cfg)) throw httpErr(409, `Tracking limit reached (${cap(cfg)}). Remove one first.`);

	const { flight } = await calendar.getFlightStatus(cfg, ident, Date.now());
	if (!flight || flight.notFound) throw httpErr(404, "Couldn't find that flight — check the number.");

	const item = {
		id: "trk_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
		ident,
		label: label ? String(label).slice(0, 40) : null,
		addedAt: Date.now()
	};
	items.push(item);
	save();
	return list();
}

function remove (id) {
	const before = items.length;
	items = items.filter((x) => x.id !== id);
	if (items.length !== before) save();
	return list();
}

/* Live payload for every tracked flight, in the same card shape the frontend
 * already knows. Also prunes anything that has expired. */
async function getData (cfg) {
	const out = [];
	const keep = [];
	const post = (cfg.postArrivalMinutes || 30) * 60 * 1000;
	const pre = (cfg.preDepartureMinutes || 90) * 60 * 1000;
	const now = Date.now();

	for (const it of items) {
		const payload = { id: it.id, ident: it.ident, label: it.label, configured: true, active: null, next: null };
		let flight = null;
		try {
			const r = await calendar.getFlightStatus(cfg, it.ident, now);
			flight = r.flight && !r.flight.notFound ? r.flight : null;
		} catch (e) { payload.error = e.message; }

		if (flight) {
			// Expired? Landed and past the post-arrival window -> drop it.
			if (flight.arrived && flight.actualArrival && now > flight.actualArrival + post) {
				continue;
			}
			// Before departure (outside the pre-departure window) -> countdown card.
			if (!flight.airborne && !flight.arrived && flight.scheduledDeparture &&
				now < flight.scheduledDeparture - pre) {
				payload.next = {
					ident: flight.ident,
					airlineIata: flight.airlineIata,
					flightNumber: flight.flightNumber,
					routeAbbr: flight.routeAbbr,
					scheduledDeparture: flight.scheduledDeparture
				};
			} else {
				payload.active = flight;
			}
		} else if (now - it.addedAt > maxAgeMs(cfg)) {
			// No AeroAPI data and it's old -> give up on it.
			continue;
		}

		keep.push(it);
		out.push(payload);
	}

	if (keep.length !== items.length) { items = keep; save(); }
	return { tracked: out, max: cap(cfg), updatedAt: now };
}

module.exports = { list, add, remove, getData };
