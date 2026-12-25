/* lib/aeroapi.js — intentionally empty.
 *
 * FlightWall uses only free, keyless data. A paid flight-data API was once
 * wired in here; this shareable copy keeps the same function names so the
 * rest of the code runs unchanged, but every call returns "nothing known".
 * Nothing in this project can ever produce a bill. */
async function nothing () { return null; }
module.exports = {
	getAeroStatus: nothing, getAeroRoute: nothing, getRoutePath: nothing,
	getAirportCoords: nothing, getAeroPosition: nothing,
	greatCirclePoints: () => [],
	hasKey: () => false,
	budgetStatus: () => ({ enabled: false })
};
