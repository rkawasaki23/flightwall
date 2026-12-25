/* lib/flightstate.js — what state is this leg in, decided by observation.
 *
 * This is what finally replaces AeroAPI for the cards. livestatus.js answers
 * "where is this aircraft right now"; this turns a series of those answers
 * into a story: at the gate, taxiing, airborne, landed.
 *
 * WHY MEMORY IS NEEDED
 * A single lookup can't tell landed from out-of-coverage — both are silence.
 * The difference is what came *before*. If we watched it climb out of its airport,
 * saw it descending near CLT, and then it went quiet, it landed. If it went
 * quiet over the Gulf at 37,000 ft, it's still flying and we just can't hear
 * it. So we keep a small amount of history per leg, on disk, and interpret
 * absence in light of it.
 *
 * THE RULE THAT MATTERS
 * A leg never leaves the card because a clock ran out. It leaves because it
 * was seen to fly and land, or because the calendar replaced it. That is the
 * fix for the delayed-leg-gets-skipped bug, made structural.
 *
 * States:
 *   scheduled     nothing seen yet, still before departure time
 *   at-gate       aircraft present and stationary
 *   taxiing       aircraft moving on the ground
 *   airborne      flying
 *   landed        was airborne, now down at/near the destination
 *   not-departed  past departure time and the aircraft has never appeared
 *
 * Everything degrades safely: if livestatus returns nothing at all, the state
 * falls back to what the schedule implies and the card behaves as it does now.
 */

const fs = require("fs");
const path = require("path");
const { haversineNm } = require("./eta");

const MEM_VERSION = 1;
let mem = null;           // { version, legs: { key: {...} } }
let dirty = false;
let saveTimer = null;

function memPath (cfg) {
	const dir = (cfg && cfg.dataDir) || path.join(__dirname, "..", "data");
	try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* exists */ }
	return path.join(dir, "flightstate.json");
}

function load (cfg) {
	if (mem) return mem;
	try {
		const raw = JSON.parse(fs.readFileSync(memPath(cfg), "utf8"));
		mem = (raw && raw.version === MEM_VERSION && raw.legs) ? raw : { version: MEM_VERSION, legs: {} };
	} catch (e) {
		mem = { version: MEM_VERSION, legs: {} };
	}
	return mem;
}

/* Batch writes — this is called every poll and a Pi's SD card is not immortal. */
function save (cfg) {
	dirty = true;
	if (saveTimer) return;
	saveTimer = setTimeout(() => {
		saveTimer = null;
		if (!dirty || !mem) return;
		dirty = false;
		try { fs.writeFileSync(memPath(cfg), JSON.stringify(mem)); }
		catch (e) { console.warn(`[flightstate] save failed: ${e.message}`); }
	}, 30000);
	if (saveTimer.unref) saveTimer.unref();
}

/* One key per leg, not per flight number — the same number flies every day. */
function legKey (ident, scheduledDeparture) {
	const day = scheduledDeparture
		? new Date(scheduledDeparture).toISOString().slice(0, 10)
		: new Date().toISOString().slice(0, 10);
	return `${String(ident || "?").toUpperCase()}@${day}`;
}

/* Drop legs we stopped caring about days ago. */
function prune (cfg) {
	const m = load(cfg);
	const cutoff = Date.now() - 3 * 24 * 60 * 60 * 1000;
	let n = 0;
	for (const [k, v] of Object.entries(m.legs)) {
		if ((v.updatedAt || 0) < cutoff) { delete m.legs[k]; n++; }
	}
	if (n) save(cfg);
	return n;
}

/* ---- The state machine ---------------------------------------------------
 * ident   flight ident from the calendar
 * status  result of livestatus.lookup() (may be null)
 * ctx     { scheduledDeparture, scheduledArrival, destination:{lat,lon} }
 * Returns { state, since, wasAirborne, landedAt, lastSeenAt, reason }
 */
function observe (cfg, ident, status, ctx) {
	const m = load(cfg);
	const key = legKey(ident, ctx && ctx.scheduledDeparture);
	const now = Date.now();
	const leg = m.legs[key] || {
		ident, firstSeenAt: null, lastSeenAt: null, wasAirborne: false,
		maxAltitude: null, lastLat: null, lastLon: null,
		landedAt: null, state: "scheduled", since: now
	};

	const dep = ctx && ctx.scheduledDeparture;
	const dest = ctx && ctx.destination;
	const graceMin = cfg.landedGraceMinutes != null ? cfg.landedGraceMinutes : 10;
	const nearNm = cfg.landedWithinNm != null ? cfg.landedWithinNm : 40;

	let state, reason;

	// Only a fresh answer is evidence. A cached answer, a skipped lookup, or a
	// feed that refused us (status.unknown) tells us nothing new — and must
	// never be read as "it isn't there". That mix-up is what turned a quota
	// refusal into "Not Departed" all day.
	const fresh = !!(status && !status.cached && !status.unknown);
	const prevState = leg.state;

	if (!fresh && !leg.wasAirborne && leg.firstSeenAt &&
		(prevState === "at-gate" || prevState === "taxiing")) {
		// Seen on the ground, and nothing new since: it's still where we saw it.
		state = prevState; reason = "no new data since last seen on the ground";
	} else if (fresh && status.found) {
		leg.lastSeenAt = now;
		if (!leg.firstSeenAt) leg.firstSeenAt = now;
		if (status.latitude != null) { leg.lastLat = status.latitude; leg.lastLon = status.longitude; }
		if (status.altitude != null) {
			leg.maxAltitude = Math.max(leg.maxAltitude || 0, status.altitude);
			leg.lastAltitude = status.altitude;      // for the descent heuristic
		}
		if (status.groundspeed != null) leg.lastGs = status.groundspeed;   // for the ETA-aware backstop
		leg.lastVr = status.verticalRate != null ? status.verticalRate : null; // for lost-on-final

		if (status.airborne) {
			leg.wasAirborne = true;
			state = "airborne"; reason = "aircraft airborne";
		} else if (leg.wasAirborne) {
			// On the ground having flown — landed, if we're anywhere near where
			// it was going. (Near the ORIGIN having flown means a return/divert,
			// which still counts as down.)
			state = "landed"; reason = "on the ground after being airborne";
			if (!leg.landedAt) leg.landedAt = now;
		} else if (status.groundspeed != null && status.groundspeed > 5) {
			state = "taxiing"; reason = "moving on the ground";
		} else {
			state = "at-gate"; reason = "present and stationary";
		}
	} else {
		// --- Silence. What it means depends entirely on what came before. ---
		if (leg.wasAirborne) {
			const quietFor = leg.lastSeenAt ? (now - leg.lastSeenAt) / 60000 : 0;
			const distToDest = (dest && leg.lastLat != null)
				? haversineNm(leg.lastLat, leg.lastLon, dest.lat, dest.lon) : null;
			const arr = ctx && ctx.scheduledArrival;
			const arrGrace = cfg.arrivedAfterScheduledMinutes != null ? cfg.arrivedAfterScheduledMinutes : 15;
			const maxQuiet = cfg.maxQuietMinutes != null ? cfg.maxQuietMinutes : 45;
			const lowAlt = cfg.landedBelowAltitude != null ? cfg.landedBelowAltitude : 10000;
			// estimated = inferred from the clock, not from where we last saw it;
			// the card says "Arrived (est.)" for those.
			const done = (why, estimated) => {
				state = "landed"; reason = why;
				if (!leg.landedAt) { leg.landedAt = now; leg.landedEstimated = !!estimated; }
			};
			const finalNm = cfg.lostOnFinalNm != null ? cfg.lostOnFinalNm : 10;
			const finalAlt = cfg.lostOnFinalBelowFt != null ? cfg.lostOnFinalBelowFt : 3000;
			const finalQuiet = cfg.lostOnFinalQuietMinutes != null ? cfg.lostOnFinalQuietMinutes : 5;
			const estAfter = cfg.arrivedEstAfterScheduledMinutes != null ? cfg.arrivedEstAfterScheduledMinutes : 20;

			// When could it have got there, going by where and how fast we last
			// saw it? Over oceans and remote areas, community coverage is thin and an
			// hour of silence at cruise is normal: an over-water leg went quiet
			// hundreds of miles out and the 45-minute backstop called it landed
			// well before it arrived. Rules 3 and 4 now wait for this as well.
			const fixEta = (distToDest != null && leg.lastGs != null && leg.lastGs >= 150 && leg.lastSeenAt)
				? leg.lastSeenAt + (distToDest / leg.lastGs) * 3600000 : null;
			const pastFixEta = !fixEta || now > fixEta + arrGrace * 60000;

			if (leg.landedAt) {
				state = "landed"; reason = "already landed";

			// 0. Lost on final. Antennas lose a plane as it drops below the
			//    trees on short final; that silence IS the landing. Last seen
			//    close in, low and descending, then quiet a few minutes: down.
			//    Checked before the 10-minute "brief gap" so the card doesn't
			//    say "En Route" while they're taxiing in.
			} else if (distToDest != null && distToDest <= finalNm &&
				leg.lastAltitude != null && leg.lastAltitude < finalAlt &&
				leg.lastVr != null && leg.lastVr < 0 && quietFor >= finalQuiet) {
				done(`lost on final: last seen ${Math.round(distToDest)}nm out at ${leg.lastAltitude}ft descending, quiet ${Math.round(quietFor)}min`);

			} else if (quietFor < graceMin) {
				state = "airborne"; reason = "brief gap in coverage";

			// 1. Went quiet near where it was going. The strongest signal.
			} else if (distToDest != null && distToDest <= nearNm) {
				done(`last seen ${Math.round(distToDest)}nm from destination, quiet ${Math.round(quietFor)}min`);

			// 2. Went quiet while low. You don't cruise at 4,000 ft — if the last
			//    thing we saw was a descent and then nothing, it landed. This
			//    works with no destination at all.
			} else if (leg.lastAltitude != null && leg.lastAltitude < lowAlt) {
				done(`last seen at ${leg.lastAltitude}ft, quiet ${Math.round(quietFor)}min`);

			// 3. Quiet past when it was due: scheduled arrival + 20 min. Only
			//    legs we saw airborne get here (this whole block is wasAirborne);
			//    a leg never seen keeps its card. Shown as "Arrived (est.)".
			} else if (arr && now > arr + estAfter * 60000 && pastFixEta) {
				done(`quiet ${Math.round(quietFor)}min, ${estAfter}min past scheduled arrival`, true);

			// 4. Backstop. An hour of silence on a domestic leg is not a
			//    coverage gap — without this a flight can hang on the card
			//    forever, which is exactly what happened to one flight. It still
			//    always fires: fixEta is finite, so it only waits, never blocks.
			} else if (quietFor >= maxQuiet && pastFixEta) {
				done(`no signal for ${Math.round(quietFor)}min`, true);

			} else {
				state = "airborne";
				reason = `out of coverage ${Math.round(quietFor)}min, still en route` +
					(fixEta ? `, due about ${new Date(fixEta).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" })} ET` : "");
			}
		} else if (dep && now > dep) {
			state = "not-departed"; reason = "past departure time, aircraft never seen";
		} else {
			state = "scheduled"; reason = "before departure";
		}
	}

	if (state !== leg.state) {
		// One line per change of state — cheap, and it's the record we didn't
		// have the first time a leg got stuck in the wrong state.
		console.log(`[flightstate] ${key} ${leg.state || "new"} → ${state} (${reason})`);
		leg.state = state; leg.since = now;
	}
	leg.updatedAt = now;
	m.legs[key] = leg;
	save(cfg);

	return {
		state,
		reason,
		since: leg.since,
		wasAirborne: !!leg.wasAirborne,
		landedAt: leg.landedAt || null,
		landedEstimated: !!(leg.landedAt && leg.landedEstimated),
		lastSeenAt: leg.lastSeenAt || null,
		maxAltitude: leg.maxAltitude || null
	};
}

/* Map a state onto the flags the cards already understand, so the rest of the
 * app needs no changes. Mutates and returns f. */
function applyTo (f, st) {
	if (!f || !st) return f;
	f.state = st.state;
	f.stateReason = st.reason;
	f.stateSince = st.since;
	f.lastSeenAt = st.lastSeenAt || null;      // v3: "No live data" when this goes stale
	switch (st.state) {
		case "airborne":
			f.airborne = true; f.arrived = false; f.departed = true;
			f.status = "En Route"; break;
		case "landed":
			f.airborne = false; f.arrived = true; f.departed = true;
			f.actualArrival = st.landedAt || f.actualArrival || null;
			f.arrivedEstimated = !!st.landedEstimated;
			f.status = st.landedEstimated ? "Arrived (est.)" : "Arrived"; break;
		case "taxiing":
			f.airborne = false; f.arrived = false; f.departed = true;
			f.status = "Taxiing"; break;
		case "at-gate":
			f.airborne = false; f.arrived = false; f.departed = false;
			f.status = "At Gate"; break;
		case "not-departed":
			f.airborne = false; f.arrived = false; f.departed = false;
			// Past its scheduled arrival and never seen, "Not Departed" is a
			// claim we can't back up — it may well have flown unheard.
			f.status = (f.scheduledArrival && Date.now() > f.scheduledArrival)
				? "No Live Data" : "Not Departed";
			f.departureDelayed = true; break;
		default:
			f.airborne = false; f.arrived = false; f.departed = false;
			f.status = f.status || "Scheduled";
	}
	return f;
}

/* Write immediately rather than waiting for the debounce. Called on shutdown
 * so a restart doesn't lose the last half-minute of observations — which
 * would otherwise turn a landed flight back into "still airborne". */
function flush (cfg) {
	if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
	if (!mem) return false;
	dirty = false;
	try { fs.writeFileSync(memPath(cfg), JSON.stringify(mem)); return true; }
	catch (e) { console.warn(`[flightstate] flush failed: ${e.message}`); return false; }
}

/* Forget everything in memory — used by tests and by /api/flightstate-reset. */
function reset () { mem = null; dirty = false; if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; } }

function debugDump (cfg) {
	const m = load(cfg);
	return Object.entries(m.legs).map(([k, v]) => ({ key: k, ...v }));
}

/* Read a leg's memory without touching it — used to decide how often to
 * look the leg up. Returns null if we've never observed it. */
function peek (cfg, ident, scheduledDeparture) {
	const m = load(cfg);
	const leg = m.legs[legKey(ident, scheduledDeparture)];
	return leg ? { ...leg } : null;
}

module.exports = { observe, applyTo, legKey, prune, debugDump, flush, reset, peek };
