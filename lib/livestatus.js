/* lib/livestatus.js — "is this flight in the air right now?", from free data.
 *
 * This is the piece that replaces AeroAPI's status call. Everything else we
 * removed was convenience; this one is load-bearing, because `airborne` is what
 * gates telemetry, the "flying over" line and the ETA. Take the key away
 * without this and the cards go inert.
 *
 * HOW IT WORKS
 * The aircraft powers up at the gate and starts broadcasting its callsign
 * 20-40 minutes before departure, so we don't need to know the tail number in
 * advance — we look the flight up when its turn comes and the radio tells us
 * everything: which airframe, where it is, and whether it has moved.
 *
 *   1. Resolve the ident to the callsign that's actually on the air.
 *      UA100 -> UAL100. Airlines transmit their 3-letter ICAO code; the
 *      2-letter code is for tickets and never appears on the radio. identToIcaoCallsign() handles this.
 *   2. Ask the local antenna first — free, instant, no rate limit.
 *   3. Fall back to adsb.lol only if our own receiver can't hear it.
 *
 * THREE STATES, and the distinction matters:
 *   found + on ground   -> at the gate or taxiing. If it's past departure
 *                          time, that's a delay we can see rather than infer.
 *   found + airborne    -> flying; position and groundspeed are live.
 *   not found           -> not powered up yet, or out of coverage.
 *
 * A gate-parked aircraft is a POSITIVE signal — confirmed present, hasn't
 * left. That's much stronger than reasoning from absence.
 *
 * TWO COMMUNITY FEEDS, TAKING TURNS
 * adsb.lol now enforces a hard 500 requests/day (it answers 429 with
 * x-ratelimit-* headers once spent). Once the quota ran out the
 * night before, every lookup was refused, and the refusals were cached as
 * "not on the air" — so a leg that was flying showed "Not Departed" all day. So:
 *   - requests alternate between adsb.lol and adsb.fi, so neither carries it all
 *   - a "not found" from one is checked with the other before it's believed
 *     (the two networks have different receivers and hear different places)
 *   - a throttled/broken feed is benched until it recovers; the other carries on
 *   - a refusal is UNKNOWN, never "not flying". Callers keep their last state.
 * Both are keyless — a refusal is the worst case, never a bill.
 * adsb.fi terms: personal non-commercial use, 1 req/s, credit with a link.
 *
 * Requests are serialised with a minimum gap; hits and confirmed misses are
 * cached; the caller says how fresh it needs the answer (maxAgeMs) so quiet
 * phases of a flight cost far fewer requests.
 */

const overhead = require("./overhead");
const { identToIcaoCallsign } = require("./airlines");

const cache = {};           // CALLSIGN -> { data, fetchedAt }   (data null = confirmed miss)

/* The feeds. Same ADSBx-v2 response shape, so normalise() handles both. */
function sources (cfg) {
	return [
		{ name: "adsb.lol", base: cfg.adsbBase || "https://api.adsb.lol/v2" },
		{ name: "adsb.fi",  base: cfg.adsbFiBase || "https://opendata.adsb.fi/api/v2" }
	];
}
const bench = {};           // source name -> { until, backoffMs, reason }
let turn = 0;               // whose turn it is to go first
const counts = {};          // source name -> { ok, miss, refused, error }

const reserved = {};        // source name -> until: quota low, ask only if the other can't answer
function isBenched (name) {
	const b = bench[name];
	return !!(b && Date.now() < b.until);
}
function isReserved (name) {
	return !!(reserved[name] && Date.now() < reserved[name]);
}
function benchSource (name, ms, reason) {
	const until = Date.now() + ms;
	bench[name] = { until, backoffMs: ms, reason };
	const when = new Date(until).toLocaleTimeString("en-US", { timeZone: "America/New_York" });
	console.warn(`[livestatus] ${name} benched until ${when} ET (${reason}); using the other feed`);
}
function nextBackoff (name) {
	const b = bench[name];
	// 10 min, then doubling to a 2 h ceiling, when the feed doesn't say when.
	return b ? Math.min(b.backoffMs * 2, 2 * 60 * 60 * 1000) : 10 * 60 * 1000;
}
function tally (name, k) {
	counts[name] = counts[name] || { ok: 0, miss: 0, refused: 0, error: 0 };
	counts[name][k]++;
}

/* Serialise outbound requests — never more than one in flight, with a gap. */
let chain = Promise.resolve();
let lastCall = 0;
function queued (fn, gapMs) {
	chain = chain.then(async () => {
		const wait = Math.max(0, lastCall + gapMs - Date.now());
		if (wait) await new Promise((r) => setTimeout(r, wait));
		lastCall = Date.now();
		return fn();
	}).catch(() => null);
	return chain;
}

function normalise (a, source) {
	if (!a) return null;
	const onGround = a.alt_baro === "ground" || a.onGround === true;
	const altBaro = a.alt_baro === "ground" ? 0
		: (typeof a.alt_baro === "number" ? a.alt_baro : null);
	const alt = altBaro != null ? altBaro
		: (typeof a.alt_geom === "number" ? a.alt_geom
			: (typeof a.altitude === "number" ? a.altitude : null));
	const gs = a.gs != null ? Math.round(a.gs)
		: (a.groundspeed != null ? Math.round(a.groundspeed) : null);

	// Airborne needs corroboration — a transponder reporting "airborne" while
	// sitting still at a gate is a known ADS-B quirk, so require real motion
	// or real altitude before we believe it.
	const airborne = !onGround && ((alt != null && alt > 500) || (gs != null && gs > 80));

	return {
		found: true,
		source,
		hex: a.hex || null,
		callsign: (a.flight || a.callsign || "").trim() || null,
		registration: a.r || a.registration || null,
		type: a.t || a.type || null,
		latitude: a.lat != null ? a.lat : (a.latitude != null ? a.latitude : null),
		longitude: a.lon != null ? a.lon : (a.longitude != null ? a.longitude : null),
		altitude: alt,
		groundspeed: gs,
		track: a.track != null ? Math.round(a.track)
			: (a.true_heading != null ? Math.round(a.true_heading) : null),
		verticalRate: a.baro_rate != null ? a.baro_rate
			: (a.geom_rate != null ? a.geom_rate : (a.verticalRate != null ? a.verticalRate : null)),
		squawk: a.squawk || null,
		onGround,
		airborne,
		seenAt: Date.now()
	};
}

const notFound = (cs, extra) => ({
	found: false, source: null, callsign: cs,
	onGround: null, airborne: false, seenAt: Date.now(), ...(extra || {})
});
/* Nobody could be asked (both feeds refused or broke). NOT evidence of anything. */
const unknown = (cs, why) => notFound(cs, { unknown: true, reason: why });

/* One request to one feed. Resolves { kind: "found", ac } | { kind: "miss" }
 * | { kind: "refused" } | { kind: "error" }. Never throws. */
async function askSource (cfg, src, cs) {
	try {
		const res = await fetch(`${src.base}/callsign/${encodeURIComponent(cs)}`, {
			headers: {
				Accept: "application/json",
				"User-Agent": cfg.userAgent || "FlightWall/1.0 (personal ADS-B dashboard)"
			}
		});
		if (res.status === 429 || res.status === 403) {
			// adsb.lol says exactly when the quota comes back; use that if given.
			const resetS = parseInt(res.headers.get("x-ratelimit-reset"), 10);
			const ms = (resetS > 0 && resetS <= 86400) ? resetS * 1000 + 60000 : nextBackoff(src.name);
			const left = res.headers.get("x-ratelimit-remaining");
			benchSource(src.name, ms, `HTTP ${res.status}${left != null ? `, remaining ${left}` : ""}`);
			tally(src.name, "refused");
			return { kind: "refused" };
		}
		if (!res.ok) {
			benchSource(src.name, 2 * 60 * 1000, `HTTP ${res.status}`);
			tally(src.name, "error");
			return { kind: "error" };
		}
		// It answered — forget any old backoff so a later blip starts at 10 min.
		if (bench[src.name] && !isBenched(src.name)) delete bench[src.name];
		// Running low? Step aside before we hit the wall, so the quota is
		// never spent mid-flight. The other feed carries the load meanwhile.
		const left = parseInt(res.headers.get("x-ratelimit-remaining"), 10);
		const resetS = parseInt(res.headers.get("x-ratelimit-reset"), 10);
		const reserve = cfg.adsbQuotaReserve != null ? cfg.adsbQuotaReserve : 100;
		if (!isNaN(left) && left <= reserve && resetS > 0 && !isReserved(src.name)) {
			reserved[src.name] = Date.now() + resetS * 1000 + 60000;
			console.warn(`[livestatus] ${src.name} quota low (${left} left) — held in reserve until it resets`);
		}
		const text = (await res.text()).trim();
		// Old-style throttling: an HTML error page with a 200.
		if (!text || text[0] === "<") {
			benchSource(src.name, nextBackoff(src.name), "HTML instead of JSON (throttled)");
			tally(src.name, "refused");
			return { kind: "refused" };
		}
		const j = JSON.parse(text);
		const ac = (j.ac || j.aircraft || [])[0] || null;
		tally(src.name, ac ? "ok" : "miss");
		return ac ? { kind: "found", ac } : { kind: "miss" };
	} catch (err) {
		console.warn(`[livestatus] ${src.name} ${cs}: ${err.message}`);
		tally(src.name, "error");
		return { kind: "error" };
	}
}

/* ident ("UA100" | "UAL100" | "9E3300") -> live status. Never throws.
 *
 * opts.maxAgeMs  how old a cached answer may be (default adsbCacheSeconds)
 * opts.network   false = local antenna and cache only, never ask a feed
 *
 * Results: found:true (with .source) · found:false (confirmed not on the air)
 * · found:false + unknown:true (couldn't ask — treat as no information)
 * · cached:true on anything served from cache (no new evidence). */
async function lookup (cfg, ident, opts) {
	if (!ident) return null;
	const o = opts || {};
	const cs = String(identToIcaoCallsign(ident) || ident).toUpperCase().replace(/\s+/g, "");
	if (!cs) return null;

	// 1) Our own antenna. Local data, refreshed every few seconds, no limits.
	const local = overhead.findByCallsign(cs);
	if (local) return normalise({ ...local, alt_baro: local.onGround ? "ground" : local.altitude }, "local");

	// 2) Cached community answer (hits AND confirmed misses).
	const ttl = o.maxAgeMs != null ? o.maxAgeMs : (cfg.adsbCacheSeconds || 60) * 1000;
	const hit = cache[cs];
	if (o.network === false) {
		return hit ? { ...(hit.data || notFound(cs)), cached: true } : null;
	}
	if (hit && Date.now() - hit.fetchedAt < ttl) return { ...(hit.data || notFound(cs)), cached: true };

	// 3) Ask the feeds, taking turns. First choice alternates every lookup;
	//    the other is asked only if the first misses or can't answer.
	const all = sources(cfg);
	const first = turn++ % all.length;
	const live = [all[first], all[(first + 1) % all.length]].filter((s) => !isBenched(s.name));
	if (!live.length) return unknown(cs, "both feeds unavailable");
	// A feed whose quota is nearly spent goes last, and is only asked if
	// nobody else could give an answer at all.
	const order = live.filter((s) => !isReserved(s.name));
	const spare = live.filter((s) => isReserved(s.name));

	const gap = cfg.adsbMinGapMs != null ? cfg.adsbMinGapMs : 1100;   // ~1 req/sec overall
	let misses = 0;
	for (const src of order.concat(spare)) {
		if (spare.includes(src) && misses > 0) break;       // someone answered; keep the reserve
		const r = await queued(() => askSource(cfg, src, cs), gap);
		if (!r) continue;                                    // queue swallowed an error
		if (r.kind === "found") {
			const out = normalise(r.ac, src.name);
			cache[cs] = { data: out, fetchedAt: Date.now() };
			return out;
		}
		if (r.kind === "miss") misses++;
	}
	// Believe "not on the air" only if someone actually said so. A refusal
	// is not a miss — that mix-up once stranded a flying leg on "Not Departed".
	if (misses > 0) {
		cache[cs] = { data: null, fetchedAt: Date.now() };
		return notFound(cs);
	}
	return unknown(cs, "feeds refused or errored");
}

/* Convenience for the state machine (Phase 5): what should we call this? */
function phaseOf (status, scheduledDepartureMs, now) {
	const t = now || Date.now();
	if (!status || !status.found) {
		return (scheduledDepartureMs && t > scheduledDepartureMs) ? "not-seen" : "scheduled";
	}
	if (status.airborne) return "airborne";
	if (status.onGround && status.groundspeed != null && status.groundspeed > 5) return "taxiing";
	return "at-gate";
}

function cacheStats () {
	const keys = Object.keys(cache);
	const now = Date.now();
	return {
		cached: keys.length,
		hits: keys.filter((k) => cache[k].data).length,
		misses: keys.filter((k) => !cache[k].data).length,
		// Per-feed request tallies since start, and who is benched right now.
		feeds: Object.fromEntries(["adsb.lol", "adsb.fi"].map((n) => [n, {
			...(counts[n] || { ok: 0, miss: 0, refused: 0, error: 0 }),
			benchedUntil: (bench[n] && bench[n].until > now) ? new Date(bench[n].until).toISOString() : null,
			benchReason: (bench[n] && bench[n].until > now) ? bench[n].reason : null,
			reservedUntil: isReserved(n) ? new Date(reserved[n]).toISOString() : null
		}]))
	};
}

module.exports = { lookup, phaseOf, cacheStats };
