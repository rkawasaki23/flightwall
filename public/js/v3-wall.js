/* FlightWall v3 — 1920x1080 TV wall.
 * A fixed layout; live data fills it in.
 * Everything fails soft: a dead endpoint leaves the last good render in place. */
(function () {
	"use strict";

	const POLL_NEARBY_MS = 5000;
	const POLL_CAL_MS = 60000;
	const POLL_WX_MS = 15 * 60000;
	const POLL_TODAY_MS = 30 * 60000;
	const STALE_LIVE_MS = 10 * 60000;   // airborne but unheard this long → "No live data"
	// Card colors by position: first person blue, second teal.
	const RING = ["#2f6fd0", "#13706e"];
	// AA-marketed regionals fly as "American Eagle" and wear the AA logo.
	const EAGLE = new Set(["OH", "MQ", "PT", "YX", "OO", "9E", "ZW"]);
	const EAGLE_ICAO = new Set(["JIA", "ENY", "PDT"]);

	const S = { cfg: null, meta: null, nearby: null, cal: null, wx: null, today: null, metar: null };
	const V3 = () => (S.cfg && S.cfg.v3) || {};
	const $ = (id) => document.getElementById(id);

	/* ---- Scale the 1920x1080 stage to the screen ---- */
	function fit () {
		const s = Math.min(window.innerWidth / 1920, window.innerHeight / 1080);
		const st = $("stage");
		st.style.transform = `scale(${s})`;
		st.style.left = `${(window.innerWidth - 1920 * s) / 2}px`;
		st.style.top = `${(window.innerHeight - 1080 * s) / 2}px`;
	}
	window.addEventListener("resize", fit);

	async function getJSON (url) {
		const ctl = new AbortController();
		const t = setTimeout(() => ctl.abort(), 15000);
		try {
			const r = await fetch(url, { cache: "no-store", signal: ctl.signal });
			if (!r.ok) return null;
			return await r.json();
		} catch (e) { return null; }
		finally { clearTimeout(t); }
	}

	/* ---- Small helpers ---- */
	const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
		({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
	const num = (n) => Math.round(n).toLocaleString("en-US");
	let ZONE = "America/New_York";   // config.js timeZone, set in start()
	function fmtTime (ms) {
		return new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: ZONE });
	}
	function sameDay (a, b) {
		const f = (x) => new Date(x).toLocaleDateString("en-US", { timeZone: ZONE });
		return f(a) === f(b);
	}
	function fmtWhen (ms) {
		const now = Date.now();
		if (sameDay(ms, now)) return fmtTime(ms);
		return `${new Date(ms).toLocaleDateString("en-US", { weekday: "short", timeZone: ZONE })} ${fmtTime(ms)}`;
	}
	function fmtLeft (min) {
		min = Math.max(0, Math.round(min));
		const h = Math.floor(min / 60), m = min % 60;
		if (!h) return `${m} min`;
		return `${h} hr${m ? ` ${m} min` : ""}`;
	}
	function nm (aLat, aLon, bLat, bLon) {
		const r = Math.PI / 180, R = 3440.065;
		const dLat = (bLat - aLat) * r, dLon = (bLon - aLon) * r;
		const h = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(dLon / 2) ** 2;
		return 2 * R * Math.asin(Math.sqrt(h));
	}
	const cityOf = (a) => a ? (a.city || a.code || "") : "";

	function airlineName (iata) {
		return (S.meta && S.meta.airlineNames && S.meta.airlineNames[iata]) || null;
	}
	/* Each wall supplies its own fallback logo (README, "Airline logos").
	   Without one, a missing logo leaves the tile blank, never a broken image. */
	const DEFAULT_LOGO = "logos/default_airline_logo.png";
	function logoFailed (img) {
		if (img.getAttribute("src") === DEFAULT_LOGO) { img.onerror = null; img.style.visibility = "hidden"; }
		else img.src = DEFAULT_LOGO;
	}
	window.fwLogoFailed = logoFailed;
	function logoImg (iata) {
		const src = iata ? `logos/${encodeURIComponent(iata)}.png` : DEFAULT_LOGO;
		return `<img src="${src}" alt="" onerror="fwLogoFailed(this)">`;
	}
	function setLogo (img, iata) {
		img.onerror = () => logoFailed(img);
		const want = iata ? `logos/${encodeURIComponent(iata)}.png` : DEFAULT_LOGO;
		if (img.getAttribute("src") !== want) { img.style.visibility = ""; img.src = want; }
	}

	/* What a crew leg is called on the wall, and whose logo it wears. */
	function brand (f) {
		const mk = f.marketingIata || null;
		const op = f.airlineIata || null;
		const icao = (f.ident || "").slice(0, 3);
		if ((mk === "AA" && op && op !== "AA") || (!mk && EAGLE_ICAO.has(icao)) || (mk === "AA" && EAGLE.has(op))) {
			return { name: "American Eagle", logo: "AA", number: f.marketingNumber || f.flightNumber };
		}
		const iata = mk || op;
		return { name: airlineName(iata) || iata || f.ident || "", logo: iata, number: f.marketingNumber || f.flightNumber };
	}

	/* ---- Day / night: sunset − 1 h to sunrise + 1 h is night ---- */
	// NOAA's low-precision solar position; a minute or two of error is irrelevant here.
	function sunTimes (lat, lon, date) {
		const r = Math.PI / 180;
		const start = Date.UTC(date.getUTCFullYear(), 0, 0);
		const doy = Math.floor((date.getTime() - start) / 86400000);
		const g = 2 * Math.PI / 365 * (doy - 1);
		const eqt = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g)
			- 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
		const decl = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g)
			+ 0.000907 * Math.sin(2 * g) - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
		const cosH = (Math.cos(90.833 * r) / (Math.cos(lat * r) * Math.cos(decl))) - Math.tan(lat * r) * Math.tan(decl);
		const ha = Math.acos(Math.max(-1, Math.min(1, cosH))) / r;
		const midnight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
		const rise = midnight + (720 - 4 * (lon + ha) - eqt) * 60000;
		const set = midnight + (720 - 4 * (lon - ha) - eqt) * 60000;
		return { rise, set };
	}
	function isNight (now) {
		const lat = S.cfg && S.cfg.lat, lon = S.cfg && S.cfg.lon;
		if (lat == null || lon == null) {
			const h = Number(new Date(now).toLocaleString("en-US", { hour: "numeric", hour12: false, timeZone: ZONE }));
			return h >= 17 || h < 8;
		}
		// The UTC day boundary can fall in the local evening, so check yesterday,
		// today and tomorrow's (UTC) suns and see whether now sits in any "day" window.
		const H = 3600000;
		for (const d of [-1, 0, 1]) {
			const t = sunTimes(lat, lon, new Date(now + d * 86400000));
			if (now >= t.rise + H && now < t.set - H) return false;
		}
		return true;
	}
	function applyTheme () {
		const bg = V3().background || {};
		const night = bg.mode === "night" ? true : bg.mode === "day" ? false : isNight(Date.now());
		document.body.classList.toggle("night", night);
		document.body.classList.toggle("day", !night);
	}

	/* ---- Row 1-3: planes near the house ---- */
	function heroHeadline (p) {
		const dist = p.distanceMi != null ? p.distanceMi : null;
		const where = dist == null ? "" :
			(dist < 0.6 ? "Right overhead" : `${dist < 10 ? Math.round(dist) || 1 : Math.round(dist)} mile${Math.round(dist) === 1 ? "" : "s"} ${p.direction || ""}`.trim());
		let doing = "";
		const r = p.route;
		if (r && r.phase === "landing") doing = `landing in ${cityOf(r.destination)}${p.etaMin ? ` in ${p.etaMin} min` : ""}`;
		else if (r && r.phase === "departing") doing = `just left ${cityOf(r.origin)}`;
		else if (r && r.destination) doing = `headed to ${cityOf(r.destination)}`;
		return [where, doing].filter(Boolean).join(" · ");
	}
	function altitudeChip (p) {
		if (p.altitude == null) return null;
		const a = `${num(p.altitude)} ft`;
		if (p.trend === "descending") return `${a} and coming down`;
		if (p.trend === "climbing") return `${a} and climbing`;
		return a;
	}
	function flightLabel (p) {
		if (p.ga && p.ga.label) return p.ga.label;
		if (p.airlineName && p.flightNumber) return `${p.airlineName} ${p.flightNumber}`;
		return p.airlineName || p.callsign || "Unknown";
	}

	/* Tile pictures for planes with no airline logo. Drawn in currentColor. */
	const ICONS = {
		prop: '<svg viewBox="0 0 48 48"><path fill="currentColor" d="M24 6c1.6 0 2.4 1.8 2.4 4v7l15 4.5v3.6L26.4 23v9l5 3.6v2.6L24 36.8l-7.4 1.4v-2.6l5-3.6v-9l-15 2.1v-3.6l15-4.5v-7c0-2.2.8-4 2.4-4z"/><path fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" d="M16 6.5h16"/></svg>',
		heli: '<svg viewBox="0 0 48 48"><path fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" d="M8 9h32M24 9v6M30 33l3 5M18 38h18"/><path fill="currentColor" d="M24 15c7 0 11 5 11 11 0 4-3 7-7 7h-8c-5 0-8-3-8-7h-6l-3-5h9c1-3.5 5-6 12-6z"/></svg>',
		jet: '<svg viewBox="0 0 48 48"><path fill="currentColor" d="M24 4c1.6 0 2.4 2 2.4 4.5V19l17 9v4l-17-4.5V37l5 4v3L24 42.5 18.6 44v-3l5-4v-9.5l-17 4.5v-4l17-9V8.5C21.6 6 22.4 4 24 4z"/></svg>',
		medevac: '<svg viewBox="0 0 48 48"><rect x="6" y="6" width="36" height="36" rx="9" fill="#c8102e"/><path fill="#fff" d="M20 13h8v7h7v8h-7v7h-8v-7h-7v-8h7z"/></svg>',
		police: '<svg viewBox="0 0 48 48"><path fill="#1f3f8a" d="M24 4l16 6v12c0 10-7 18-16 22C15 40 8 32 8 22V10z"/><path fill="#f2d27a" d="M24 13l3 6.4 7 .8-5.2 4.7 1.5 6.9L24 28.3l-6.3 3.5 1.5-6.9L14 20.2l7-.8z"/></svg>'
	};
	function iconFor (p) {
		if (p.special && ICONS[p.special]) return p.special;
		if (p.kind === "ga") return (p.ga && p.ga.icon) || "prop";
		if (!p.airlineIata && p.kind === "other") return "jet";
		return null;
	}
	function tileHTML (p) {
		const ic = iconFor(p);
		return ic ? `<span class="tile-icon">${ICONS[ic]}</span>` : logoImg(p.airlineIata);
	}
	function tileClasses (p) {
		return [p.rare ? "rare" : "", p.highlight ? "glow" : "", iconFor(p) ? "icon" : ""].filter(Boolean).join(" ");
	}

	function fitText (el, cls, minPx) {
		el.classList.remove(cls);
		el.style.fontSize = "";
		if (el.scrollWidth <= el.clientWidth) return;
		el.classList.add(cls);
		if (el.scrollWidth <= el.clientWidth) return;
		// Still too long (a long city pair): scale down to fit, not below minPx.
		const cur = parseFloat(getComputedStyle(el).fontSize);
		const want = Math.max(minPx, Math.floor(cur * el.clientWidth / el.scrollWidth));
		el.style.fontSize = `${want}px`;
	}

	function renderPlanes () {
		const planes = (S.nearby && S.nearby.planes) || [];
		if (SANTA.active) return renderSantaPlanes(planes);
		$("nearbyLabel").textContent = "Also nearby";
		const hero = document.querySelector(".hero");
		const p = planes[0];
		if (!p) {
			hero.classList.add("empty");
			$("r1Title").textContent = "Nothing flying over the house right now";
			$("r1Detail").textContent = "";
			$("heroFlight").textContent = "";
			$("heroCities").textContent = "Quiet skies";
			$("heroChips").innerHTML = "";
		} else {
			hero.classList.remove("empty");
			$("r1Title").textContent = p.distanceMi != null && p.distanceMi <= 5
				? "Flying over the house now" : "Nearest plane to the house";
			$("r1Detail").textContent = heroHeadline(p);
			const ic = iconFor(p);
			document.querySelector(".hero__logo").className = `logo-tile hero__logo ${tileClasses(p)}`;
			$("heroIcon").innerHTML = ic ? ICONS[ic] : "";
			if (!ic) setLogo($("heroLogo"), p.airlineIata);
			$("heroFlight").textContent = flightLabel(p);
			const chips = [];
			if (p.inPattern) {
				// Low and circling near home: say so, not "headed to".
				$("heroCities").textContent = "In the pattern";
				if (p.typeName && !(p.ga && p.ga.label)) chips.push(p.typeName);
			} else if (p.route && p.route.origin && p.route.destination) {
				$("heroCities").textContent = `${cityOf(p.route.origin)} → ${cityOf(p.route.destination)}`;
				if (p.typeName) chips.push(p.typeName);
			} else if (p.kind === "ga") {
				$("heroCities").textContent = p.special === "medevac" ? "Medical flight"
					: p.special === "police" ? "Police" : (p.typeName || p.callsign);
			} else {
				// No route that fits this plane: airline and type only.
				$("heroCities").textContent = p.typeName || p.airlineName || p.callsign;
			}
			if (p.rare) chips.unshift("Rare visitor");
			const alt = altitudeChip(p);
			if (alt) chips.push(alt);
			if (p.mph) chips.push(`${num(p.mph)} mph`);
			$("heroChips").innerHTML = chips.map((c) => `<span class="chip">${esc(c)}</span>`).join("");
		}
		fitText($("heroCities"), "shrink", 72);

		const rest = planes.slice(1, 3);
		const nb = document.querySelector(".nearby");
		nb.classList.toggle("empty", rest.length === 0);
		$("nearbyPills").innerHTML = rest.map((q) => pillHTML(q)).join("");
	}
	function pillBits (q) {
		const bits = [flightLabel(q)];
		if (q.inPattern) bits.push("In the pattern");
		else if (q.route && q.route.origin && q.route.destination) bits.push(`${cityOf(q.route.origin)} → ${cityOf(q.route.destination)}`);
		else if (q.typeName && !(q.ga && q.ga.label)) bits.push(q.typeName);
		if (q.altitude != null) bits.push(`${num(q.altitude)} ft`);
		return bits;
	}
	function pillHTML (q, prefix) {
		const txt = (prefix ? `${prefix}: ` : "") + pillBits(q).join(" · ");
		return `<div class="pill${q.rare ? " rare" : ""}${q.highlight ? " glow" : ""}"><span class="logo-tile ${tileClasses(q)}">${tileHTML(q)}</span><span>${esc(txt)}</span></div>`;
	}

	/* Squawk 7500 / 7600 / 7700 anywhere in range: a red banner over row 1. */
	function renderAlerts () {
		const a = (S.nearby && S.nearby.alerts) || [];
		const el = $("alertBanner");
		el.hidden = !a.length;
		if (!a.length) return;
		const x = a[0];
		const where = x.distanceMi != null ? `${Math.max(1, Math.round(x.distanceMi))} mi ${x.direction || ""}`.trim() : "";
		el.textContent = [`Squawk ${x.squawk}: ${x.meaning}`, x.callsign,
			x.altitude != null ? `${num(x.altitude)} ft` : "", where].filter(Boolean).join(" · ");
	}
	function renderTally () {
		const n = S.nearby && S.nearby.tally;
		$("tally").textContent = n ? `${num(n)} planes today` : "";
	}

	/* ---- Row 4: people's flight cards ---- */
	function legOf (person) {
		if (!person) return null;
		return person.active || person.next || null;
	}
	function isOpen (f) {
		return !!(f && f.airborne && !f.arrived && !f.cancelled);
	}
	function liveStale (f) {
		if (!f) return true;
		if (f.stateReason && /out of coverage|no live/i.test(f.stateReason)) return true;
		if (!f.lastSeenAt) return !f.live;
		return Date.now() - f.lastSeenAt > STALE_LIVE_MS;
	}
	function routeCities (f) {
		const o = (f.origin && (f.origin.city || f.origin.code)) || f.originCity;
		const d = (f.destination && (f.destination.city || f.destination.code)) || f.destinationCity;
		if (o && d) return `${o} → ${d}`;
		const abbr = f.routeAbbr || f.routeFromTitle || "";
		return abbr.replace("-", " → ");
	}
	function routeCodes (f) {
		const o = (f.origin && f.origin.code) || (f.routeAbbr || "").split("-")[0];
		const d = (f.destination && f.destination.code) || (f.routeAbbr || "").split("-")[1];
		return { o: o || "", d: d || "" };
	}

	function closedCard (person, f) {
		const name = esc(person ? person.name : "");
		if (!f) {
			const hint = person && person.configured === false ? "Calendar not connected" : "No flights coming up";
			return `<div class="person__head"><span class="logo-tile">${logoImg(null)}</span><span class="person__name">${name}</span></div>
				<div class="person__route">Off today</div>
				<div class="person__line">${esc(hint)}</div>`;
		}
		const b = brand(f);
		let badge = "", cls = "", line = "";
		const flight = `${b.name} ${b.number || ""}`.trim();
		if (f.arrived) {
			badge = f.arrivedEstimated ? "Arrived (est.)" : "Landed"; cls = "landed";
			line = `${flight} · ${f.arrivedEstimated ? "due" : "landed"} ${fmtTime(f.actualArrival || f.scheduledArrival || Date.now())}`;
		} else if (f.status === "No Live Data") {
			badge = "No live data"; cls = "nodata";
			line = `${flight} · due ${fmtWhen(f.scheduledArrival)}`;
		} else if (f.state === "taxiing") {
			badge = "Taxiing"; cls = "ontime";
			line = `${flight} · ${f.scheduledArrival ? `lands ${fmtTime(f.scheduledArrival)}` : ""}`;
		} else if (f.status === "Not Departed" || f.departureDelayed) {
			badge = "Not departed"; cls = "late";
			line = `${flight} · was ${fmtWhen(f.scheduledDeparture)}`;
		} else {
			badge = "On time"; cls = "ontime";
			line = sameDay(f.scheduledDeparture, Date.now())
				? `${flight} · departs ${fmtTime(f.scheduledDeparture)}`
				: `${flight} · ${fmtWhen(f.scheduledDeparture)}`;
		}
		return `<div class="person__head"><span class="logo-tile">${logoImg(b.logo)}</span><span class="person__name">${name}</span><span class="badge ${cls}">${esc(badge)}</span></div>
			<div class="person__route">${esc(routeCities(f))}</div>
			<div class="person__line">${esc(line)}</div>`;
	}

	/* Fraction of the trip flown: by distance when we have a position, else by clock. */
	function progressOf (f) {
		const oc = f.originCoords, dc = f.destinationCoords, L = f.live;
		if (oc && dc && L && L.latitude != null && !liveStale(f)) {
			const a = nm(oc.lat, oc.lon, L.latitude, L.longitude);
			const b = nm(L.latitude, L.longitude, dc.lat, dc.lon);
			if (a + b > 0) return Math.max(0, Math.min(1, a / (a + b)));
		}
		const dep = f.actualDeparture || f.scheduledDeparture;
		const arr = f.eta || f.scheduledArrival;
		if (dep && arr && arr > dep) return Math.max(0, Math.min(1, (Date.now() - dep) / (arr - dep)));
		return 0.5;
	}

	function mapSVG (f, ring, small) {
		const W = small ? 260 : 330, H = small ? 190 : 220;
		const dotR = small ? 7 : 8, planeR = small ? 14 : 16, label = small ? 16 : 18;
		const night = document.body.classList.contains("night");
		const gridC = night ? "#24304b" : "#c7d3e2";
		const ink = night ? "#dfe3ee" : "#14213d";
		const dash = night ? "#4c5a78" : "#8aa0bd";
		const plate = night ? "#0f1628" : "#ffffff";
		// Schematic: origin lower left, destination upper right (per spec).
		const x0 = W * 0.14, y0 = H * 0.74, x1 = W * 0.86, y1 = H * 0.30;
		const cx = (x0 + x1) / 2, cy = Math.min(y0, y1) - H * 0.22;
		const p = progressOf(f);
		const pt = (t) => ({
			x: (1 - t) ** 2 * x0 + 2 * (1 - t) * t * cx + t * t * x1,
			y: (1 - t) ** 2 * y0 + 2 * (1 - t) * t * cy + t * t * y1
		});
		// Flown part of a quadratic: de Casteljau split at p.
		const c1 = { x: x0 + (cx - x0) * p, y: y0 + (cy - y0) * p };
		const at = pt(p);
		// The map is schematic (origin lower left, destination upper right
		// whatever the real geography), so the plane points along the route
		// line. Its real compass track would point off the line: a southbound
		// southbound leg would nose toward the bottom of the card.
		const dx = 2 * (1 - p) * (cx - x0) + 2 * p * (x1 - cx);
		const dy = 2 * (1 - p) * (cy - y0) + 2 * p * (y1 - cy);
		const hdg = (Math.atan2(dx, -dy) * 180 / Math.PI + 360) % 360;
		const k = planeR / 16;
		const codes = routeCodes(f);
		const oLab = esc(codes.o), dLab = esc(codes.d);
		const grid = `<pattern id="g${small ? "s" : "l"}${ring.slice(1)}" width="40" height="40" patternUnits="userSpaceOnUse"><circle cx="20" cy="20" r="1.5" fill="${gridC}"/></pattern>`;
		return `<svg viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg">
			<defs>${grid}</defs>
			<rect width="${W}" height="${H}" fill="url(#g${small ? "s" : "l"}${ring.slice(1)})"/>
			<path d="M${x0},${y0} Q${cx},${cy} ${x1},${y1}" fill="none" stroke="${dash}" stroke-width="3" stroke-dasharray="6 8" stroke-linecap="round"/>
			<path d="M${x0},${y0} Q${c1.x},${c1.y} ${at.x},${at.y}" fill="none" stroke="${ring}" stroke-width="5" stroke-linecap="round"/>
			<circle cx="${x0}" cy="${y0}" r="${dotR}" fill="${ring}"/>
			<circle cx="${x1}" cy="${y1}" r="${dotR}" fill="${plate}" stroke="${ink}" stroke-width="3"/>
			<text x="${x0}" y="${y0 + dotR + label + 4}" text-anchor="middle" font-family="Inter, sans-serif" font-size="${label}" font-weight="600" fill="${ink}">${oLab}</text>
			<text x="${x1}" y="${y1 - dotR - 10}" text-anchor="middle" font-family="Inter, sans-serif" font-size="${label}" font-weight="600" fill="${ink}">${dLab}</text>
			<g transform="translate(${at.x},${at.y})"${liveStale(f) ? ' opacity=".55"' : ""}>
				<circle r="${planeR}" fill="#ffffff" stroke="rgba(20,33,61,.12)" stroke-width="1"/>
				<g transform="rotate(${hdg}) scale(${k})">
					<path fill="#14213d" d="M0,-11 C1.3,-11 1.8,-9.5 1.8,-8 L1.8,-3 L10,2 L10,4.2 L1.8,1.8 L1.8,6.5 L4.2,8.5 L4.2,10 L0,9 L-4.2,10 L-4.2,8.5 L-1.8,6.5 L-1.8,1.8 L-10,4.2 L-10,2 L-1.8,-3 L-1.8,-8 C-1.8,-9.5 -1.3,-11 0,-11 Z"/>
				</g>
			</g>
		</svg>`;
	}

	/* ---- Real mini map (OpenStreetMap tiles via Leaflet) ----
	 * One Leaflet map per card slot, made once and moved into each re-render
	 * of the card, so tiles load once per leg, not every 15 seconds. If
	 * Leaflet or the airport coordinates are missing, the schematic stays. */
	const MAPS = {};
	function gcPoints (a, b, n) {
		const r = Math.PI / 180;
		const p1 = [a.lat * r, a.lon * r], p2 = [b.lat * r, b.lon * r];
		const d = 2 * Math.asin(Math.sqrt(Math.sin((p2[0] - p1[0]) / 2) ** 2 + Math.cos(p1[0]) * Math.cos(p2[0]) * Math.sin((p2[1] - p1[1]) / 2) ** 2));
		if (!d) return [[a.lat, a.lon], [b.lat, b.lon]];
		const out = [];
		for (let i = 0; i <= n; i++) {
			const t = i / n, A = Math.sin((1 - t) * d) / Math.sin(d), B = Math.sin(t * d) / Math.sin(d);
			const x = A * Math.cos(p1[0]) * Math.cos(p1[1]) + B * Math.cos(p2[0]) * Math.cos(p2[1]);
			const y = A * Math.cos(p1[0]) * Math.sin(p1[1]) + B * Math.cos(p2[0]) * Math.sin(p2[1]);
			const z = A * Math.sin(p1[0]) + B * Math.sin(p2[0]);
			out.push([Math.atan2(z, Math.sqrt(x * x + y * y)) / r, Math.atan2(y, x) / r]);
		}
		return out;
	}
	function bearing (a, b) {
		const r = Math.PI / 180;
		const y = Math.sin((b[1] - a[1]) * r) * Math.cos(b[0] * r);
		const x = Math.cos(a[0] * r) * Math.sin(b[0] * r) - Math.sin(a[0] * r) * Math.cos(b[0] * r) * Math.cos((b[1] - a[1]) * r);
		return (Math.atan2(y, x) / r + 360) % 360;
	}
	const PLANE_PATH = "M0,-11 C1.3,-11 1.8,-9.5 1.8,-8 L1.8,-3 L10,2 L10,4.2 L1.8,1.8 L1.8,6.5 L4.2,8.5 L4.2,10 L0,9 L-4.2,10 L-4.2,8.5 L-1.8,6.5 L-1.8,1.8 L-10,4.2 L-10,2 L-1.8,-3 L-1.8,-8 C-1.8,-9.5 -1.3,-11 0,-11 Z";
	function drawMap (slot, slotEl, f, ring, small) {
		const oc = f.originCoords, dc = f.destinationCoords;
		if (!window.L || !oc || !dc || oc.lat == null || dc.lat == null) { slotEl.innerHTML = mapSVG(f, ring, small); return; }
		let m = MAPS[slot];
		if (!m) {
			const div = document.createElement("div");
			div.className = "lmap";
			m = MAPS[slot] = { div, map: null, layer: null, key: null };
		}
		slotEl.appendChild(m.div);
		if (!m.map) {
			m.map = L.map(m.div, { zoomControl: false, dragging: false, scrollWheelZoom: false, doubleClickZoom: false,
				boxZoom: false, keyboard: false, touchZoom: false, zoomSnap: 0.1, fadeAnimation: false, zoomAnimation: false });
			m.map.attributionControl.setPrefix(false);
			// OpenStreetMap's tile policy: keyless, attribution required, light use.
			// One small map per flight leg is well within it.
			L.tileLayer(V3().mapTiles || "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
				{ maxZoom: 18, attribution: "© OpenStreetMap contributors" }).addTo(m.map);
			m.layer = L.layerGroup().addTo(m.map);
		}
		m.map.invalidateSize(false);
		const key = `${f.ident}|${slotEl.clientWidth}x${slotEl.clientHeight}`;
		if (m.key !== key) {
			m.map.fitBounds([[oc.lat, oc.lon], [dc.lat, dc.lon]], { padding: [34, 34], animate: false });
			m.key = key;
		}
		const night = document.body.classList.contains("night");
		const ink = night ? "#dfe3ee" : "#14213d";
		const gc = gcPoints(oc, dc, 64);
		const p = progressOf(f);
		const k = Math.max(1, Math.min(gc.length - 1, Math.round(p * (gc.length - 1))));
		const L0 = f.live;
		const live = L0 && L0.latitude != null && !liveStale(f);
		const at = live ? [L0.latitude, L0.longitude] : gc[k];
		const hdg = live && L0.track != null ? L0.track : bearing(gc[Math.max(0, k - 1)], gc[k]);
		m.layer.clearLayers();
		L.polyline(gc, { color: night ? "#8a96b3" : "#5c6f8c", weight: 3, dashArray: "6 8", interactive: false }).addTo(m.layer);
		L.polyline([...gc.slice(0, k), at], { color: ring, weight: 5, interactive: false }).addTo(m.layer);
		L.circleMarker([oc.lat, oc.lon], { radius: small ? 7 : 8, color: ring, fillColor: ring, fillOpacity: 1, weight: 0 }).addTo(m.layer);
		L.circleMarker([dc.lat, dc.lon], { radius: small ? 7 : 8, color: ink, fillColor: "#ffffff", fillOpacity: 1, weight: 3 }).addTo(m.layer);
		const codes = routeCodes(f);
		const lab = (ll, txt, dy) => L.marker(ll, { interactive: false, icon: L.divIcon({ className: "lmap__lab",
			html: `<span style="transform:translate(-50%,${dy}px)">${esc(txt)}</span>`, iconSize: [0, 0] }) }).addTo(m.layer);
		lab([oc.lat, oc.lon], codes.o, 12);
		lab([dc.lat, dc.lon], codes.d, -38);
		const sz = small ? 28 : 32;
		L.marker(at, { interactive: false, icon: L.divIcon({ className: "lmap__plane", iconSize: [sz, sz],
			html: `<svg viewBox="-16 -16 32 32" width="${sz}" height="${sz}"${live ? "" : ' opacity=".55"'}><circle r="15" fill="#fff" stroke="rgba(20,33,61,.15)"/><g transform="rotate(${Math.round(hdg)})"><path fill="#14213d" d="${PLANE_PATH}"/></g></svg>` }) }).addTo(m.layer);
	}

	function openCard (person, f, small, slot) {
		const ring = RING[slot] || RING[0];
		const b = brand(f);
		const lands = f.eta || f.scheduledArrival;
		const stale = liveStale(f);
		const flight = `${b.name} ${b.number || ""}`.trim();
		const line = `${flight}${lands ? ` · lands ${fmtTime(lands)}` : ""}`;
		const leftMin = lands ? (lands - Date.now()) / 60000 : null;
		const bits = [];
		if (leftMin != null) bits.push(leftMin > 0 ? `${fmtLeft(leftMin)} left` : "arriving now");
		if (!stale && f.live && f.live.altitude != null) bits.push(`${num(f.live.altitude)} ft`);
		const pct = Math.round(progressOf(f) * 100);
		const badge = stale
			? `<span class="badge nodata">No live data</span>`
			: `<span class="badge air">In the air</span>`;
		return `<div class="open__left">
				<div class="person__head"><span class="logo-tile">${logoImg(b.logo)}</span><span class="person__name">${esc(person.name)}</span>${badge}</div>
				<div class="open__route">${esc(routeCities(f))}</div>
				<div class="open__line">${esc(line)}</div>
				<div class="open__spacer"></div>
				<div class="progress"><i style="width:${pct}%"></i></div>
				<div class="open__left2">${esc(bits.join(" · "))}</div>
			</div>
			<div class="map"></div>`;
	}

	/* The bottom strip: 0-2 people (config.js `people`), then clock and weather.
	 * Column widths follow the v3 spec for two people; one person gets the
	 * room both cards had; with nobody, only clock and weather remain. */
	function renderPeople () {
		const cards = V3().cards || {};
		const people = cards.people === false ? [] : ((S.cal && S.cal.people) || []).slice(0, 2);
		const strip = $("strip");
		// Keep exactly one <article> per person, ahead of the clock.
		strip.querySelectorAll(".person").forEach((el) => { if (+el.dataset.slot >= people.length) el.remove(); });
		const legs = people.map(legOf);
		const open = legs.map(isOpen);
		const nOpen = open.filter(Boolean).length;
		const body = document.body.classList;
		body.toggle("air-one", nOpen === 1);
		body.toggle("air-both", nOpen === 2);
		body.toggle("people-0", people.length === 0);
		body.toggle("people-1", people.length === 1);
		const small = nOpen === 2;
		people.forEach((person, i) => {
			let el = strip.querySelector(`.person[data-slot="${i}"]`);
			if (!el) {
				el = document.createElement("article");
				el.className = "panel person";
				el.dataset.slot = String(i);
				el.id = `card-p${i}`;
				strip.insertBefore(el, strip.querySelector(`.person[data-slot="${i + 1}"]`) || $("card-clock"));
			}
			const f = legs[i];
			el.classList.toggle("open", open[i]);
			el.innerHTML = open[i] ? openCard(person, f, small, i) : closedCard(person, f);
			if (open[i]) drawMap(i, el.querySelector(".map"), f, RING[i] || RING[0], small);
			// City names that don't fit the narrow card fall back to codes.
			const rt = el.querySelector(".person__route, .open__route");
			if (rt && f && rt.scrollWidth > rt.clientWidth) {
				const c = routeCodes(f);
				if (c.o && c.d) rt.textContent = `${c.o} → ${c.d}`;
			}
		});
		// Columns.
		const showClock = cards.clock !== false, showWx = cards.weather !== false;
		const combo = nOpen === 2 && showClock && showWx;
		$("card-clock").style.display = showClock && !combo ? "" : "none";
		$("card-wx").style.display = showWx && !combo ? "" : "none";
		$("card-combo").style.display = combo ? "flex" : "none";
		const cols = [];
		if (people.length === 1) cols.push("2.7fr");
		if (people.length === 2) {
			if (nOpen === 2) cols.push("1.55fr", "1.55fr");
			else if (nOpen === 1) cols.push(open[0] ? "2.3fr" : "1.1fr", open[1] ? "2.3fr" : "1.1fr");
			else cols.push("1.35fr", "1.35fr");
		}
		if (combo) cols.push("1fr");
		else { if (showClock) cols.push("1fr"); if (showWx) cols.push("1fr"); }
		strip.style.gridTemplateColumns = cols.join(" ");
		strip.style.display = cols.length ? "" : "none";
	}

	/* ---- Clock and weather ---- */
	function renderClock () {
		const now = new Date();
		const parts = now.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: ZONE }).split(" ");
		$("clockHM").textContent = parts[0]; $("clockAP").textContent = parts[1] || "";
		$("comboHM").textContent = parts[0]; $("comboAP").textContent = parts[1] || "";
		$("clockDate").textContent = now.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: ZONE });
	}

	const RANK = { SKC: 0, CLR: 0, CAVOK: 0, NSC: 0, FEW: 1, SCT: 2, BKN: 3, OVC: 4, OVX: 4, VV: 4 };
	function sky (m) {
		const night = document.body.classList.contains("night");
		const wx = (m && m.wx) || "";
		if (/TS/.test(wx)) return { text: "Thunderstorms", icon: "storm" };
		if (/(RA|SH|DZ)/.test(wx)) return { text: /DZ/.test(wx) ? "Drizzle" : (/SH/.test(wx) ? "Showers" : "Rain"), icon: "rain" };
		if (/(FG)/.test(wx)) return { text: "Fog", icon: "fog" };
		if (/(BR|HZ)/.test(wx)) return { text: /HZ/.test(wx) ? "Hazy" : "Mist", icon: "fog" };
		let worst = 0;
		for (const c of (m && m.clouds) || []) worst = Math.max(worst, RANK[c.cover] != null ? RANK[c.cover] : 0);
		switch (worst) {
			case 0: return { text: night ? "Clear" : "Sunny", icon: night ? "moon" : "sun" };
			case 1: return { text: night ? "Mostly clear" : "Mostly sunny", icon: night ? "moon" : "sun" };
			case 2: return { text: "Partly cloudy", icon: night ? "partmoon" : "partsun" };
			case 3: return { text: "Mostly cloudy", icon: "cloud" };
			default: return { text: "Overcast", icon: "cloud" };
		}
	}
	function wxIcon (kind) {
		const a = 'fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"';
		const cloud = "M7 18h10a4 4 0 0 0 .6-7.96A5.5 5.5 0 0 0 7.1 9.6 4.2 4.2 0 0 0 7 18z";
		const sun = (cx, cy, r) => {
			let s = `<circle cx="${cx}" cy="${cy}" r="${r}"/>`;
			for (let i = 0; i < 8; i++) {
				const t = i * Math.PI / 4, r1 = r + 2, r2 = r + 4;
				s += `<path d="M${(cx + r1 * Math.cos(t)).toFixed(2)} ${(cy + r1 * Math.sin(t)).toFixed(2)}L${(cx + r2 * Math.cos(t)).toFixed(2)} ${(cy + r2 * Math.sin(t)).toFixed(2)}"/>`;
			}
			return s;
		};
		const moon = (cx, cy, r) => `<path d="M${cx + r * 0.3} ${cy - r}a${r} ${r} 0 1 0 ${r * 0.7} ${r * 1.4} ${r * 0.8} ${r * 0.8} 0 0 1 -${r * 0.7} -${r * 1.4}z"/>`;
		let g;
		switch (kind) {
			case "sun": g = sun(12, 12, 4.5); break;
			case "moon": g = moon(11, 12, 7); break;
			case "partsun": g = sun(8.5, 8, 3) + `<path d="${cloud}" transform="translate(1.5 1)"/>`; break;
			case "partmoon": g = moon(7.5, 7.5, 4) + `<path d="${cloud}" transform="translate(1.5 1)"/>`; break;
			case "rain": g = `<path d="${cloud}" transform="translate(0 -3)"/><path d="M9 18l-1 3M13 18l-1 3M17 18l-1 3"/>`; break;
			case "storm": g = `<path d="${cloud}" transform="translate(0 -3)"/><path d="M12.5 16l-2 3.5h3l-2 3.5"/>`; break;
			case "fog": g = `<path d="M4 9h16M3 13h18M5 17h14"/>`; break;
			default: g = `<path d="${cloud}"/>`;
		}
		return `<svg viewBox="0 0 24 24" ${a}>${g}</svg>`;
	}
	function renderWeather () {
		const want = V3().metarAirport;
		const ap = (S.metar && S.metar.metar && S.metar) ||
			(S.wx && S.wx.airports && (S.wx.airports.find((a) => a.icao === want) || S.wx.airports[0]));
		const m = ap && ap.metar;
		let temp = "--°", text = "", icon = wxIcon("cloud");
		if (m) {
			if (m.temp != null) temp = `${Math.round(m.temp * 9 / 5 + 32)}°`;
			const s = sky(m);
			text = s.text; icon = wxIcon(s.icon);
		}
		let hilo = "";
		const t = S.today;
		if (t && t.highC != null && t.lowC != null) {
			const F = (c) => Math.round(c * 9 / 5 + 32);
			hilo = `High ${F(t.highC)}° · Low ${F(t.lowC)}°`;
		}
		for (const [i, tp, sk, hl] of [["wxIcon", "wxTemp", "wxSky", "wxHiLo"], ["comboIcon", "comboTemp", "comboSky", "comboHiLo"]]) {
			$(i).innerHTML = icon; $(tp).textContent = temp; $(sk).textContent = text; $(hl).textContent = hilo;
		}
	}

	/* ---- Santa tracker: Dec 24, first takeoff → last stop + 15 min ----
	 * Route: Google's Santa Tracker (via /api/santa, else the copy in
	 * public/santa/route.json), in 2019 times, shifted to this year. Outside the
	 * window none of this shows and the wall is exactly as it is the rest of the year. */
	const SANTA = { route: null, dots: null, lastTry: 0, active: false };
	const SANTA_LATE_MS = 15 * 60000;

	function nearChristmas (now) {
		const d = new Date(now).toLocaleDateString("en-US", { month: "numeric", day: "numeric", timeZone: ZONE });
		return d === "12/24" || d === "12/25";
	}
	async function loadSanta () {
		if (V3().santa === false) return;
		if (SANTA.route || !nearChristmas(Date.now()) || Date.now() - SANTA.lastTry < 10 * 60000) return;
		SANTA.lastTry = Date.now();
		let r = await getJSON("/api/santa");
		if (!r || !r.destinations || !r.destinations.length) r = await getJSON("santa/route.json");
		const dots = await getJSON("santa/land-dots.json");
		if (r && r.destinations && r.destinations.length) {
			SANTA.route = r.destinations;
			SANTA.dots = dots && dots.dots ? dots.dots : [];
			renderSanta();
		}
	}

	/* Where Santa is at `now`, or null outside the window. Exported for tests. */
	function santaState (stops, now) {
		if (!stops || !stops.length) return null;
		const y = new Date(now).getUTCFullYear();
		const shift = Date.UTC(y, 11, 24) - Date.UTC(2019, 11, 24);
		const arr = (s) => s.arrival + shift, dep = (s) => s.departure + shift;
		const last = stops[stops.length - 1];
		if (now < dep(stops[0]) || now >= arr(last) + SANTA_LATE_MS) return null;
		let i = 0;
		for (let k = 0; k < stops.length; k++) { if (arr(stops[k]) <= now) i = k; else break; }
		const cur = stops[i];
		const next = i < stops.length - 1 ? stops[i + 1] : null;
		const at = now < dep(cur) || !next;
		let frac = 0, lat = cur.location.lat, lng = cur.location.lng, presents = cur.presentsDelivered;
		if (!at) {
			const span = arr(next) - dep(cur);
			frac = span > 0 ? Math.max(0, Math.min(1, (now - dep(cur)) / span)) : 1;
			let dl = next.location.lng - lng;
			if (dl > 180) dl -= 360; else if (dl < -180) dl += 360;   // the short way round
			lat += (next.location.lat - lat) * frac;
			lng += dl * frac;
			presents += (next.presentsDelivered - cur.presentsDelivered) * frac;
		}
		const homeSt = homeStop(stops);
		return {
			index: i, cur, next, at, frac, lat, lng, presents,
			nextMin: next ? Math.max(1, Math.ceil((arr(next) - now) / 60000)) : null,
			region: at || frac < 0.5 || !next ? cur.region : next.region,
			homeAt: homeSt ? arr(homeSt) : null, homeCity: homeSt ? homeSt.city : null
		};
	}

	/* Santa's stop for your home: config.js santaStop (a stop id from
	 * public/santa/route.json), else the stop nearest your lat/lon. */
	function homeStop (stops) {
		const want = V3().santaStop;
		if (want) { const s = stops.find((x) => x.id === want); if (s) return s; }
		const lat = S.cfg && S.cfg.lat, lon = S.cfg && S.cfg.lon;
		if (lat == null || lon == null) return null;
		let best = null, bd = Infinity;
		for (const s of stops) {
			if (!s.location || /^(takeoff|landing)$/.test(s.id)) continue;
			const d = nm(lat, lon, s.location.lat, s.location.lng);
			if (d < bd) { bd = d; best = s; }
		}
		return best;
	}
	function homeText (st, now) {
		if (st.homeAt == null) return null;
		const c = st.homeCity;
		if (st.homeAt <= now) return `Santa came to ${c}`;
		const min = Math.ceil((st.homeAt - now) / 60000);
		return min < 60 ? `${c} in ${min} min` : `${c} at ${fmtTime(st.homeAt)}`;
	}

	// Equirectangular, lon -170 → 190 (wrapping), lat 78 → -56, 600/360 px per degree,
	// the latitude band centred vertically in the 330 px map.
	const SM = { W: 600, H: 330, k: 600 / 360 };
	SM.yOff = (SM.H - (78 + 56) * SM.k) / 2;
	const smX = (lng) => ((((lng + 170) % 360) + 360) % 360) * SM.k;
	const smY = (lat) => SM.yOff + (78 - lat) * SM.k;

	function santaMapSVG (st) {
		const night = document.body.classList.contains("night");
		const landC = night ? "#2c3a5c" : "#b9c8db";
		const pathC = night ? "#e0566a" : "#c8102e";
		const ink = night ? "#a7b0c6" : "#14213d";
		const f = (n) => n.toFixed(1);
		const land = (SANTA.dots || []).map(([lo, la]) => `M${f(smX(lo))} ${f(smY(la))}h0`).join("");
		const pts = SANTA.route.slice(0, st.index + 1).map((s) => [smX(s.location.lng), smY(s.location.lat)]);
		if (!st.at) pts.push([smX(st.lng), smY(st.lat)]);
		let d = "";
		pts.forEach(([x, y], j) => {
			const jump = j > 0 && Math.abs(x - pts[j - 1][0]) > SM.W / 2;
			d += `${j === 0 || jump ? "M" : "L"}${f(x)} ${f(y)}`;
		});
		const homeSt = homeStop(SANTA.route);
		const ox = homeSt ? smX(homeSt.location.lng) : 0, oy = homeSt ? smY(homeSt.location.lat) : 0;
		const sx = smX(st.lng), sy = smY(st.lat);
		return `<svg viewBox="0 0 ${SM.W} ${SM.H}" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
			<path d="${land}" fill="none" stroke="${landC}" stroke-width="2.8" stroke-linecap="round"/>
			<path d="${d}" fill="none" stroke="${pathC}" stroke-width="4" stroke-opacity=".9" stroke-linejoin="round" stroke-linecap="round"/>
			${homeSt ? `<circle cx="${f(ox)}" cy="${f(oy)}" r="6" fill="${ink}"/>
			<text x="${f(ox)}" y="${f(oy - 24)}" text-anchor="middle" font-family="Inter, sans-serif" font-size="20" font-weight="600" fill="${ink}">${esc(homeSt.city)}</text>` : ""}
			<circle cx="${f(sx)}" cy="${f(sy)}" r="28" fill="${pathC}" fill-opacity=".25"/>
			<circle cx="${f(sx)}" cy="${f(sy)}" r="16" fill="#ffffff"/>
			<circle cx="${f(sx)}" cy="${f(sy)}" r="9" fill="${pathC}"/>
		</svg>`;
	}

	function fitOneLine (el, maxPx, minPx) {
		el.style.fontSize = `${maxPx}px`;
		if (el.scrollWidth > el.clientWidth) {
			el.style.fontSize = `${Math.max(minPx, Math.floor(maxPx * el.clientWidth / el.scrollWidth))}px`;
		}
	}

	function renderSanta () {
		const now = Date.now();
		const st = SANTA.route ? santaState(SANTA.route, now) : null;
		const was = SANTA.active;
		SANTA.active = !!st;
		document.body.classList.toggle("santa", SANTA.active);
		$("santa").hidden = !SANTA.active;
		if (!st) { if (was) renderPlanes(); return; }
		const night = document.body.classList.contains("night");
		$("r1Title").textContent = `Santa is flying ${night ? "tonight" : "today"}`;
		// His landing, shifted to this year and shown in your time zone ("about 6 AM").
		const last = SANTA.route[SANTA.route.length - 1];
		const yr = new Date(now).getUTCFullYear();
		const home = last.arrival + Date.UTC(yr, 11, 24) - Date.UTC(2019, 11, 24);
		const hr = new Date(home).toLocaleTimeString("en-US", { hour: "numeric", timeZone: ZONE });
		$("r1Detail").textContent = `Santa stays up here until he's home, about ${hr}`;
		$("santaMap").innerHTML = santaMapSVG(st);
		$("santaCall").textContent = `Call sign SANTA1 · over ${st.region}`;
		$("santaCity").textContent = st.cur.city;
		fitOneLine($("santaCity"), 120, 64);
		const where = st.at ? `At ${st.cur.city} now`
			: `Next stop ${st.next.city} in ${st.nextMin < 60 ? `${st.nextMin} min` : fmtLeft(st.nextMin)}`;
		const chips = ["Sleigh · 9 reindeer", `${num(st.presents)} presents`, where, homeText(st, now)].filter(Boolean);
		$("santaChips").innerHTML = chips.map((c) => `<span class="chip">${esc(c)}</span>`).join("");
		if (!was) renderPlanes();
	}

	/* While Santa holds the top, the planes step down to the row below. */
	function renderSantaPlanes (planes) {
		$("nearbyLabel").textContent = "Planes";
		const two = planes.slice(0, 2);
		const nb = document.querySelector(".nearby");
		nb.classList.toggle("empty", two.length === 0);
		// "Over the house" only when it is (the same 5 miles as row 1 uses).
		$("nearbyPills").innerHTML = two.map((q, j) => pillHTML(q, j === 0
			? (q.distanceMi != null && q.distanceMi <= 5 ? "Over the house" : "Nearest") : null)).join("");
	}
	window.__santaState = santaState;

	/* ---- METAR strip under the weather: raw report, wind, flight category ---- */
	function renderMetar () {
		const el = $("metarStrip");
		const a = S.metar;
		const show = V3().cards && V3().cards.metar !== false && a && a.metar && a.metar.raw;
		el.hidden = !show;
		if (!show) return;
		const m = a.metar;
		const cat = (a.fltCat || "").toUpperCase();
		let wind = "";
		if (m.wspd === 0) wind = "Wind calm";
		else if (m.wspd != null) {
			const dir = m.wdir === "VRB" || m.wdir == null ? "variable" : `${String(Math.round(m.wdir)).padStart(3, "0")}°`;
			wind = `Wind ${dir} at ${m.wspd} kt${m.wgst ? `, gusts ${m.wgst}` : ""}`;
		}
		$("metarCat").className = `metar__dot ${cat.toLowerCase()}`;
		$("metarCatText").textContent = cat || "—";
		$("metarRaw").textContent = m.raw;
		$("metarWind").textContent = wind;
	}

	function renderAll () {
		applyTheme();
		renderClock();
		renderWeather();
		renderMetar();
		renderPeople();
		renderSanta();
		renderPlanes();
		renderAlerts();
		renderTally();
	}

	/* ---- Polling ---- */
	async function pollNearby () { const d = await getJSON("/api/nearby?n=3"); if (d) { S.nearby = d; renderPlanes(); renderAlerts(); renderTally(); } }
	async function pollCal () { const d = await getJSON("/api/calendar"); if (d) { S.cal = d; renderPeople(); } }
	async function pollWx () { const d = await getJSON("/api/wx"); if (d) { S.wx = d; renderWeather(); } }
	async function pollToday () { const d = await getJSON(`/api/wx/today?icao=${encodeURIComponent(V3().metarAirport || "")}`); if (d) { S.today = d; renderWeather(); } }
	async function pollMetar () {
		if (!V3().metarAirport) return;
		const d = await getJSON(`/api/metars?ids=${encodeURIComponent(V3().metarAirport)}`);
		if (d && d.airports && d.airports[0]) { S.metar = d.airports[0]; renderWeather(); renderMetar(); }
	}

	async function start () {
		fit();
		const [cfg, meta] = await Promise.all([getJSON("/api/client-config"), getJSON("/api/meta")]);
		S.cfg = cfg || {}; S.meta = meta || {};
		const v3 = V3();
		if (v3.timeZone) ZONE = v3.timeZone;
		if (v3.title) document.title = v3.title;
		// config.js background: a color or a photo replaces the sky gradient.
		const bg = v3.background || {};
		if (bg.photo) $("stage").style.background = `#000 center / cover no-repeat url("${String(bg.photo).replace(/"/g, "%22")}")`;
		else if (bg.color) $("stage").style.background = bg.color;
		renderAll();
		await Promise.all([pollNearby(), pollCal(), pollWx(), pollToday(), pollMetar(), loadSanta()]);
		renderAll();
		setInterval(pollNearby, POLL_NEARBY_MS);
		setInterval(pollCal, POLL_CAL_MS);
		setInterval(pollWx, POLL_WX_MS);
		setInterval(pollToday, POLL_TODAY_MS);
		setInterval(pollMetar, POLL_WX_MS);
		// Clock, theme, and the clock-driven parts of open cards (time left, progress).
		// Santa rides the same tick: it updates within 15 s of each minute.
		setInterval(() => { applyTheme(); renderClock(); renderPeople(); loadSanta(); renderSanta(); }, 15000);
	}
	start();
})();
