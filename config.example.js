/* ============================================================================
 * FlightWall settings
 * ============================================================================
 * Every personal setting lives in this one file. Fill in the blanks, save,
 * and restart FlightWall (see README.md). Anything you leave as it is keeps
 * a sensible default.
 *
 * Keep config.js private: your calendar links work like passwords.
 * ==========================================================================*/

module.exports = {

	// ---- 1. Your home --------------------------------------------------------
	// Where the wall looks for planes. Find your numbers by right-clicking
	// your house in Google Maps (or openstreetmap.org): the first number is
	// latitude, the second longitude. West and south are negative.
	lat: null,          // e.g. 40.7128
	lon: null,          // e.g. -74.0060

	// Your time zone, as a name from this list:
	// https://en.wikipedia.org/wiki/List_of_tz_database_time_zones
	timeZone: "America/New_York",

	// ---- 2. Which planes to show ---------------------------------------------
	radiusNm: 25,          // how far from home, in nautical miles (1 nm = 1.15 miles)
	maxAltitudeFt: 45000,  // ignore planes above this many feet

	// Small private planes (tail numbers like N12345):
	//   "all"  show them
	//   "off"  hide them
	//   3000   (a number) only show them above that many feet
	showGA: "all",
	showCargo: true,       // FedEx, UPS, Atlas, Kalitta, ATI...

	// Airlines to make glow on the wall, by their 2-letter code, e.g. ["AA", "DL"].
	highlightAirlines: [],

	// ---- 3. Where the plane data comes from ----------------------------------
	//   "auto"    your own ADS-B receiver if you have one, otherwise free
	//             online feeds (adsb.fi, then adsb.lol)
	//   "local"   your receiver only
	//   "online"  online feeds only (no receiver needed)
	receiver: "auto",
	// Only if you have a receiver running tar1090 somewhere other than this
	// computer: its aircraft.json address.
	tar1090Url: "http://localhost/tar1090/data/aircraft.json",
	tar1090Fallbacks: [
		"http://localhost:8080/data/aircraft.json",
		"http://localhost/data/aircraft.json"
	],

	// ---- 4. People and their flights -----------------------------------------
	// Up to two people. Each gets a card that follows their flights from a
	// private calendar link (see README.md, "Private calendar links").
	//   Two people  -> two cards side by side
	//   One person  -> one wide card
	//   Nobody      -> leave the list empty: the wall shows planes overhead only
	people: [
		// { name: "Alex", icsUrl: "PASTE_THE_PRIVATE_ICAL_LINK_HERE" },
		// { name: "Sam",  icsUrl: "PASTE_THE_PRIVATE_ICAL_LINK_HERE" }
	],

	// ---- 5. How the wall looks -----------------------------------------------
	wallTitle: "FlightWall",   // the browser tab's name

	background: {
		// "auto" = day colors in daylight, night colors from an hour before
		// sunset to an hour after sunrise. Or force "day" or "night".
		mode: "auto",
		// Optional: a solid color instead of the sky, e.g. "#0b1a2e"
		color: null,
		// Optional: a photo instead. Put the file in public/photos/ and write
		// its name like this: "photos/my-sky.jpg"
		photo: null
	},

	// Which cards sit along the bottom. METAR = the pilot's weather report line.
	cards: { people: true, clock: true, weather: true, metar: true },

	// The airport whose weather and METAR are shown: its 4-letter ICAO code,
	// e.g. "KJFK" (US airports are K + the usual 3 letters).
	metarAirport: "",

	// ---- 6. Fun extras (true = on, false = off) -------------------------------
	santa: true,               // Santa tracker on Dec 24, every year by itself
	// santaStop: "new_york",  // optional: Santa's stop to count down to
	                           // (an id from public/santa/route.json);
	                           // left out = the stop nearest your home
	extras: {
		rareBorder: true,        // gold frame around rare planes (747s, military...)
		emergencyBanner: true,   // red banner for squawk 7500 / 7600 / 7700
		medevacPolice: true,     // medical and police icons
		dailyTally: true,        // "214 planes today"
		highlightGlow: true      // glow for highlightAirlines
	},

	// ---- 7. Viewing the wall away from home (optional) -----------------------
	// If you make the wall reachable from the internet, set a passcode here.
	// Visitors from outside your home network must type it; your own WiFi and
	// the TV plugged into this computer are never asked. Empty = no passcode.
	remoteAccessPassword: "",

	// The wall's address will be http://<this computer's IP>:8090
	port: 8090,

	// ---- Advanced: leave these alone unless you know you need them -----------
	// Count a plane as "In the pattern" when it circles below this height
	// within this distance of home.
	patternMaxFt: 3000,
	patternRadiusNm: 8,
	// Extra tail numbers or ICAO type codes for the icons and gold frame.
	medevacTails: [],
	policeTails: [],
	rareTypes: [],
	// How often the online feeds are asked when there's no receiver (seconds).
	onlineRefreshSeconds: 15,
	// Polite name the server sends to the free data services.
	userAgent: "FlightWall (personal, non-commercial)"
};
