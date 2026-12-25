/* Offline tests for lib/sightings.js and the cargo codes. Run: npm test */
const ROOT = process.argv[2] || require("path").join(__dirname, "..");
const s = require(ROOT + "/lib/sightings.js");
const al = require(ROOT + "/lib/airlines.js");
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "  ok " : "FAIL "} ${m}`); };
const cfg = { lat: 40.0, lon: -100.0, dataDir: require("os").tmpdir() + "/flightwall-test-" + process.pid };
ok(s.kindOf({ callsign: "AAL123" }) === "airline", "AAL123 is airline");
for (const cs of ["UPS2911", "FDX1407", "GTI8521", "ATN3412", "CKS231"]) ok(s.kindOf({ callsign: cs }) === "cargo", `${cs} is cargo`);
ok(al.callsignToIata("ATN1") === "8C" && al.callsignToIata("CKS1") === "K4", "ATN->8C, CKS->K4 logos");
ok(s.kindOf({ callsign: "N4471K" }) === "ga", "N-number callsign is GA");
ok(s.kindOf({ callsign: null, registration: "N123AB" }) === "ga", "no callsign + tail is GA");
ok(s.kindOf({ callsign: "CGKXK", registration: "C-GKXK" }) === "ga", "foreign tail as callsign is GA");
ok(s.kindOf({ callsign: "N123" }) === "ga", "short N-number is GA, not airline");
const g = s.gaInfo(cfg, { hex: "zz1", callsign: "N4471K", type: "C172", category: "A1" });
ok(g.label === "N4471K · Cessna 172" && g.icon === "prop", `GA label: ${g.label} (${g.icon})`);
ok(s.gaInfo(cfg, { hex: "zz2", callsign: "N44HX", type: "R44", category: "A7" }).icon === "heli", "R44 gets helicopter icon");
ok(s.special(cfg, { callsign: "LIFE12" }) === "medevac", "LIFE12 medevac");
ok(s.special({ policeTails: ["N911OC"] }, { callsign: "N911OC" }) === "police", "configured police tail");
ok(s.special(cfg, { callsign: "AAL12" }) === null, "airline not special");
ok(s.isRare(cfg, { type: "B744" }) && !s.isRare(cfg, { type: "A320" }), "747 rare, A320 not");
ok(s.isRare({ rareTypes: ["E190"] }, { type: "E190" }), "config rareTypes");
ok(s.emergency({ squawk: "7700" }).meaning === "Emergency" && s.emergency({ squawk: "1200" }) === null, "squawk 7700 / 1200");
// Pattern: feed a plane turning 30° every 5 s near home.
const real = Date.now; let t = real();
Date.now = () => t;
const pl = { hex: "pat1", lat: 40.01, lon: -100.01, altitude: 1100, track: 0 };
for (let i = 0; i < 14; i++) { pl.track = (i * 30) % 360; s.remember([{ ...pl }]); t += 5000; }
ok(s.inPattern(cfg, pl), "circling 390° near home -> in the pattern");
const st = { hex: "str1", lat: 40.01, lon: -100.01, altitude: 1100, track: 90 };
for (let i = 0; i < 14; i++) { s.remember([{ ...st }]); t += 5000; }
ok(!s.inPattern(cfg, st), "straight line -> not in the pattern");
ok(!s.inPattern(cfg, { ...pl, altitude: 8000 }), "circling at 8,000 ft -> not the pattern");
ok(!s.inPattern(cfg, { ...pl, lat: 41.1 }), "circling 60 nm away -> not the pattern");
Date.now = real;
ok(s.tally(cfg, [{ hex: "a" }, { hex: "b" }, { hex: "a" }]) === 2, "tally counts unique planes");
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
