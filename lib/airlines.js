/* lib/airlines.js — lookup tables ported from MMM-FlightWall.
 * IATA -> airline name, ICAO type code -> friendly aircraft name,
 * ICAO airline prefix <-> IATA airline code.
 */

const AIRLINE_NAMES = {
	// United States — mainline
	"AA": "American", "UA": "United", "DL": "Delta", "WN": "Southwest",
	"B6": "JetBlue", "AS": "Alaska", "NK": "Spirit", "F9": "Frontier",
	"HA": "Hawaiian", "G4": "Allegiant", "SY": "Sun Country",
	// United States — regional
	"OO": "SkyWest", "YX": "Republic", "MQ": "Envoy", "OH": "PSA",
	"PT": "Piedmont", "G7": "GoJet", "YV": "Mesa", "C5": "CommuteAir",
	"QX": "Horizon Air", "ZW": "Air Wisconsin", "9E": "Endeavor",
	// United States — cargo
	"FX": "FedEx Express", "5X": "UPS", "GB": "ABX Air", "5Y": "Atlas Air",
	"8C": "ATI", "K4": "Kalitta Air", "CV": "Cargolux",
	// United States — ULCC / commuter
	"MX": "Breeze Airways", "XP": "Avelo Airlines", "LF": "Contour Airlines",
	"KG": "Key Lime Air", "K5": "Denver Air Connection", "N8": "National Airlines",
	"M5": "Kenmore Air",
	// Canada
	"AC": "Air Canada", "WS": "WestJet", "PD": "Porter", "TS": "Air Transat",
	// UK / Ireland
	"BA": "British Airways", "VS": "Virgin Atlantic", "U2": "easyJet",
	"FR": "Ryanair", "LS": "Jet2", "BY": "TUI Airways", "RK": "Ryanair UK",
	// Lufthansa Group
	"LH": "Lufthansa", "LX": "SWISS", "OS": "Austrian",
	"SN": "Brussels Airlines", "EW": "Eurowings",
	// France / Netherlands
	"AF": "Air France", "KL": "KLM", "TO": "Transavia France",
	"HV": "Transavia", "A5": "HOP!",
	// Spain / Portugal
	"IB": "Iberia", "I2": "Iberia Express", "YW": "Air Nostrum",
	"UX": "Air Europa", "VY": "Vueling", "TP": "TAP Portugal", "NI": "Azores Airlines",
	// Scandinavia / Nordics
	"SK": "SAS", "DY": "Norwegian", "D8": "Norwegian Long Haul",
	"AY": "Finnair", "FI": "Icelandair",
	// Eastern Europe
	"PS": "Ukraine International", "LO": "LOT Polish", "OK": "Czech Airlines",
	"RO": "TAROM", "JU": "Air Serbia", "OU": "Croatia Airlines", "BT": "AirBaltic",
	// Turkey / Middle East
	"TK": "Turkish Airlines", "PC": "Pegasus", "VF": "AJet", "EK": "Emirates",
	"FZ": "flydubai", "QR": "Qatar Airways", "EY": "Etihad", "GF": "Gulf Air",
	"WY": "Oman Air", "SV": "Saudia", "XY": "flynas", "RJ": "Royal Jordanian",
	"ME": "MEA", "KU": "Kuwait Airways", "J9": "Jazeera Airways",
	// East Asia
	"SQ": "Singapore Airlines", "TR": "Scoot", "MI": "SilkAir", "NH": "ANA",
	"JL": "JAL", "GK": "Jetstar Japan", "MM": "Peach", "CX": "Cathay Pacific",
	"KA": "Cathay Dragon", "HX": "Hong Kong Airlines", "UO": "HK Express",
	"KE": "Korean Air", "OZ": "Asiana", "LJ": "Jin Air", "ZE": "Eastar Jet",
	"TW": "T'way Air", "BX": "Air Busan", "MU": "China Eastern",
	"CZ": "China Southern", "CA": "Air China", "HO": "Juneyao", "MF": "XiamenAir",
	"SC": "Shandong Airlines", "ZH": "Shenzhen Airlines", "EU": "Chengdu Airlines",
	"KN": "China United", "BR": "EVA Air", "CI": "China Airlines", "B7": "UNI Air",
	// Southeast Asia
	"VN": "Vietnam Airlines", "VJ": "VietJet Air", "QH": "Bamboo Airways",
	"AK": "AirAsia", "D7": "AirAsia X", "FD": "Thai AirAsia",
	"QZ": "Indonesia AirAsia", "Z2": "Philippines AirAsia", "TG": "Thai Airways",
	"SL": "Thai Lion Air", "DD": "Nok Air", "MH": "Malaysia Airlines",
	"OD": "Batik Air Malaysia", "PR": "Philippine Airlines",
	// South Asia
	"PK": "Pakistan International", "BG": "Biman Bangladesh", "UL": "SriLankan",
	"AI": "Air India", "IX": "Air India Express", "SG": "SpiceJet",
	"UK": "Vistara", "I5": "AirAsia India", "QP": "Akasa Air",
	// Oceania
	"QF": "Qantas", "JQ": "Jetstar", "VA": "Virgin Australia", "NZ": "Air New Zealand",
	// Latin America
	"LA": "LATAM", "JJ": "LATAM Brasil", "LP": "LATAM Peru", "XL": "LATAM Ecuador",
	"4C": "LATAM Colombia",
	"AV": "Avianca", "CM": "Copa", "P5": "Wingo", "AM": "Aeromexico",
	"Y4": "Volaris", "VB": "Viva", "VW": "Aeromar",
	"AR": "Aerolineas Argentinas", "FO": "Flybondi",
	// Africa
	"ET": "Ethiopian", "MS": "EgyptAir", "AT": "Royal Air Maroc",
	"KQ": "Kenya Airways", "SA": "South African Airways", "DT": "TAAG Angola",
	"WB": "RwandAir",
	// Caribbean
	"KX": "Cayman Airways", "BW": "Caribbean Airlines", "JY": "interCaribbean",
	// More additions
	"EI": "Aer Lingus", "Z0": "Norse Atlantic", "DE": "Condor",
	"WK": "Edelweiss", "NO": "Neos", "3M": "Silver Airways",
	"UP": "Bahamasair", "AD": "Azul", "G3": "GOL", "WG": "Sunwing",
	"RV": "Air Canada Rouge", "M6": "Amerijet", "DM": "Arajet", "MO": "Calm Air"
};

const AIRCRAFT_TYPES = {
	// Boeing 737 family
	"B733": "Boeing 737-300", "B734": "Boeing 737-400", "B735": "Boeing 737-500",
	"B736": "Boeing 737-600", "B737": "Boeing 737-700", "B738": "Boeing 737-800",
	"B739": "Boeing 737-900",
	"B37M": "Boeing 737 MAX 7", "B38M": "Boeing 737 MAX 8",
	"B39M": "Boeing 737 MAX 9", "B3XM": "Boeing 737 MAX 10",
	// Boeing 747 / 757 / 767 / 777 / 787
	"B742": "Boeing 747-200", "B744": "Boeing 747-400", "B748": "Boeing 747-8",
	"B752": "Boeing 757-200", "B753": "Boeing 757-300",
	"B762": "Boeing 767-200", "B763": "Boeing 767-300", "B764": "Boeing 767-400",
	"B772": "Boeing 777-200", "B77L": "Boeing 777-200LR", "B773": "Boeing 777-300",
	"B77W": "Boeing 777-300ER", "B778": "Boeing 777-8", "B779": "Boeing 777-9",
	"B788": "Boeing 787-8", "B789": "Boeing 787-9", "B78X": "Boeing 787-10",
	// Airbus A220 / A320 family
	"BCS1": "Airbus A220-100", "BCS3": "Airbus A220-300",
	"A318": "Airbus A318", "A319": "Airbus A319", "A320": "Airbus A320",
	"A321": "Airbus A321", "A19N": "Airbus A319neo", "A20N": "Airbus A320neo",
	"A21N": "Airbus A321neo",
	// Airbus widebodies
	"A332": "Airbus A330-200", "A333": "Airbus A330-300",
	"A338": "Airbus A330-800neo", "A339": "Airbus A330-900neo",
	"A342": "Airbus A340-200", "A343": "Airbus A340-300",
	"A345": "Airbus A340-500", "A346": "Airbus A340-600",
	"A359": "Airbus A350-900", "A35K": "Airbus A350-1000", "A388": "Airbus A380-800",
	// Embraer
	"E170": "Embraer E170", "E75S": "Embraer E175", "E75L": "Embraer E175",
	"E190": "Embraer E190", "E195": "Embraer E195",
	"E290": "Embraer E190-E2", "E295": "Embraer E195-E2",
	"E135": "Embraer ERJ-135", "E145": "Embraer ERJ-145",
	// Bombardier / ATR / turboprops
	"CRJ2": "Bombardier CRJ-200", "CRJ7": "Bombardier CRJ-700",
	"CRJ9": "Bombardier CRJ-900", "CRJX": "Bombardier CRJ-1000",
	"DH8D": "De Havilland Dash 8 Q400",
	"AT72": "ATR 72", "AT76": "ATR 72-600", "AT45": "ATR 42-500", "AT46": "ATR 42-600",
	"SF34": "Saab 340", "C208": "Cessna 208 Caravan", "PC12": "Pilatus PC-12",
	// McDonnell Douglas / BAe
	"MD88": "McDonnell Douglas MD-88", "MD90": "McDonnell Douglas MD-90",
	"MD11": "McDonnell Douglas MD-11", "B462": "BAe 146", "B463": "BAe 146"
};

const ICAO_IATA_AIRLINE = {
	// United States
	AAL: "AA", UAL: "UA", DAL: "DL", SWA: "WN", JBU: "B6", ASA: "AS",
	NKS: "NK", FFT: "F9", HAL: "HA", AAY: "G4", SCX: "SY",
	MXY: "MX", VXP: "XP", SKW: "OO", RPA: "YX", ENY: "MQ", JIA: "OH",
	PDT: "PT", EDV: "9E", ASH: "YV", GJS: "G7", UCA: "C5", WIS: "ZW",
	QXE: "QX", FDX: "FX", UPS: "5X", ABX: "GB", GTI: "5Y", CJT: "W8",
	ATN: "8C", CKS: "K4",   // cargo: Air Transport International, Kalitta
	FDY: "LF", FDU: "9X", KAP: "9K",
	// Canada
	ACA: "AC", WJA: "WS", POE: "PD", TSC: "TS",
	// UK / Ireland
	BAW: "BA", VIR: "VS", EZY: "U2", RYR: "FR", EXS: "LS", TOM: "BY",
	// Lufthansa Group
	DLH: "LH", SWR: "LX", AUA: "OS", BEL: "SN", EWG: "EW", OCN: "4Y",
	// France / Netherlands
	AFR: "AF", KLM: "KL", TVF: "TO", TRA: "HV",
	// Spain / Portugal
	IBE: "IB", IBS: "I2", ANE: "YW", AEA: "UX", VLG: "VY", TAP: "TP", RZO: "S4",
	// Scandinavia
	SAS: "SK", NAX: "DY", NOR: "D8", FIN: "AY", ICE: "FI",
	// Eastern Europe
	LOT: "LO", CSA: "OK", TAR: "RO", ASL: "JU", CTN: "OU", BTI: "BT",
	// Turkey / Middle East
	THY: "TK", PGT: "PC", ETD: "EY", UAE: "EK", QTR: "QR", FDB: "FZ",
	GFA: "GF", OMA: "WY", SVA: "SV", KAC: "KU", RJA: "RJ", MEA: "ME",
	JZR: "J9", KNE: "XY",
	// Asia
	SIA: "SQ", SCO: "TR", ANA: "NH", JAL: "JL", JJP: "GK", APJ: "MM",
	CPA: "CX", HDA: "HX", HKE: "UO",
	KAL: "KE", AAR: "OZ", JNA: "LJ", TWB: "TW", ABL: "BX",
	CCA: "CA", CES: "MU", CSN: "CZ", CSH: "FM", CSZ: "ZH", CDG: "EU",
	CXA: "MF", CGN: "SC", DKH: "HO",
	EVA: "BR", CAL: "CI", UIA: "B7",
	// Southeast Asia
	THA: "TG", AIQ: "FD", TLM: "SL", NOK: "DD", MAS: "MH", MXD: "OD",
	PAL: "PR", CEB: "5J", AXM: "AK", XAX: "D7", BTK: "ID",
	VTN: "VN", VJC: "VJ", BAV: "QH",
	// India
	AIC: "AI", AXB: "IX", IGO: "6E", SEJ: "SG", VTI: "UK", AKJ: "QP", IAD: "I5",
	// Oceania
	QFA: "QF", JST: "JQ", VOZ: "VA", ANZ: "NZ",
	// Latin America
	LAN: "LA", TAM: "JJ", AVA: "AV", CMP: "CM", AMX: "AM", VOI: "Y4",
	VIV: "VB", ARG: "AR", FBZ: "FO", ARE: "4C",
	// Africa
	ETH: "ET", MSR: "MS", RAM: "AT", KQA: "KQ", SAA: "SA", DTA: "DT", RWD: "WB",
	// South Asia
	PIA: "PK", BBC: "BG", ALK: "UL",
	// More additions
	EIN: "EI", NBT: "Z0", CFG: "DE", EDW: "WK", NOS: "NO", SIL: "3M",
	BHS: "UP", AZU: "AD", GLO: "G3", SWG: "WG", ROU: "RV", AJT: "M6",
	DWI: "DM", CMV: "MO"
};

const IATA_ICAO_AIRLINE = Object.entries(ICAO_IATA_AIRLINE).reduce(
	(acc, [icao, iata]) => { acc[iata] = icao; return acc; }, {}
);

function icaoToIataAirline (code) { return ICAO_IATA_AIRLINE[code] || code; }
function iataToIcaoAirline (code) { return IATA_ICAO_AIRLINE[code] || null; }

/* Every airline code we recognize — 3-letter ICAO + 2-char IATA (incl.
 * digit ones like B6, 9E, 4C). Used to validate calendar idents so we don't
 * mistake a confirmation code or gate for a flight number. */
const KNOWN_AIRLINE_CODES = new Set([
	...Object.keys(ICAO_IATA_AIRLINE),
	...Object.values(ICAO_IATA_AIRLINE),
	...Object.keys(AIRLINE_NAMES)
]);
function isKnownAirlineCode (code) { return KNOWN_AIRLINE_CODES.has((code || "").toUpperCase()); }

/* Split a flight ident into { code, number } handling all three code shapes:
 *   "SWA1140" -> {SWA,1140}  (3-letter ICAO)
 *   "AA123"   -> {AA,123}    (2-letter IATA)
 *   "9E3300"  -> {9E,3300}   (letter+digit IATA, such as Endeavor 9E)
 * A 3-letter code is only taken as ICAO when all three are letters; anything
 * with a digit in the code is a 2-char IATA. */
function splitIdent (ident) {
	if (!ident) return null;
	const s = String(ident).toUpperCase().replace(/\s+/g, "");
	const m = s.match(/^([A-Z]{3}|[A-Z0-9]{2})(\d{1,4}[A-Z]?)$/);
	if (!m) return null;
	return { code: m[1], number: m[2] };
}

/* From a calendar ident ("WN1140" / "SWA1140" / "B6595") to pieces. */
function identToIata (ident) {
	const p = splitIdent(ident);
	if (!p) return null;
	return p.code.length === 3 ? icaoToIataAirline(p.code) : p.code;
}
function identToNumber (ident) {
	const p = splitIdent(ident);
	return p ? p.number : null;
}
/* From an ADS-B callsign ("SWA1140") to IATA/number. */
function callsignToIata (callsign) {
	if (!callsign) return null;
	const m = callsign.match(/^([A-Z]{3})\d/);
	return m ? icaoToIataAirline(m[1]) : null;
}
function callsignToNumber (callsign) {
	if (!callsign) return null;
	const m = callsign.match(/\d+[A-Z]?$/);
	return m ? m[0] : null;
}
/* "WN1140"/"B6595" (IATA) -> "SWA1140"/"JBU595" (ICAO callsign ADS-B sends). */
function identToIcaoCallsign (ident) {
	const p = splitIdent(ident);
	if (!p) return ident;
	if (p.code.length === 3) return `${p.code}${p.number}`;
	const icao = iataToIcaoAirline(p.code);
	return icao ? `${icao}${p.number}` : ident;
}

/* Cargo carriers (IATA), so the wall can tell freighters apart (and hide
 * them, if config.js says so). Callsigns: FDX, UPS, GTI, ATN, CKS, ABX, CLX. */
const CARGO_IATA = new Set(["FX", "5X", "5Y", "8C", "K4", "GB", "CV"]);

module.exports = {
	CARGO_IATA,
	AIRLINE_NAMES, AIRCRAFT_TYPES, ICAO_IATA_AIRLINE,
	icaoToIataAirline, iataToIcaoAirline,
	identToIata, identToNumber, callsignToIata, callsignToNumber,
	identToIcaoCallsign, splitIdent, isKnownAirlineCode
};
