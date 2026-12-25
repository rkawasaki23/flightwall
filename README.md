# FlightWall

A wall display for a TV or monitor that shows:

- **the plane flying over your home right now**: airline logo, flight number,
  where it's going, how high and how fast, plus the next two nearest planes
- **your family's flights**: one card per person, read from their calendar.
  While someone is in the air, the card shows a live map, time left and
  altitude
- **clock, weather and the airport's METAR** (the weather report pilots read)
- **extras**: small planes ("N12345 · Cessna 172", "In the pattern"),
  cargo jets, rare planes in a gold frame, a red banner for emergency
  squawks, medical and police helicopters, a daily plane count, and a Santa
  tracker every Christmas Eve

Everything uses free data that needs no account and no key. **It can never
cost you money.** There is nothing to sign up for.

---

## 1. What you need

- **A small computer.** A Raspberry Pi 4 or 5 is ideal. Any Linux, Mac or
  Windows computer that can run Node.js 18 or newer also works.
- **A TV or monitor** for the wall, and an internet connection.
- **Optional: an ADS-B receiver** (a USB radio stick and antenna running
  tar1090, such as an ADS-B Exchange, FlightAware or adsb.im build). It
  sees planes directly. **You don't need one:** without it, FlightWall gets
  planes from the free adsb.fi and adsb.lol websites.

---

## 2. Install

These steps are for a Raspberry Pi with Raspberry Pi OS. Open **Terminal**
and type each line, pressing Enter after each one.

1. Install Node.js (the program that runs FlightWall):

   ```bash
   sudo apt update
   sudo apt install -y nodejs npm
   node -v
   ```

   The last line should print `v18` or higher.

2. Put the FlightWall folder in your home folder. If you have the zip:

   ```bash
   cd ~
   unzip flightwall-share.zip
   cd flightwall-share
   ```

3. Install FlightWall's two small libraries:

   ```bash
   npm install
   ```

4. Check that it works:

   ```bash
   npm test
   ```

   It should end with `0 failed`.

---

## 3. Fill in config.js, step by step

All your settings are in one file, `config.js`. If you downloaded
FlightWall from GitHub, make it first from the blank template:

```bash
cp config.example.js config.js
```

Open it with the simple Terminal editor:

```bash
nano config.js
```

Use the arrow keys to move. When you're done, press **Ctrl+O** then
**Enter** to save, and **Ctrl+X** to leave.
(`config.example.js` is an untouched copy, in case you want to start over.)

1. **Your home: `lat` and `lon`.** In Google Maps, right-click your house.
   The first number shown is latitude, the second is longitude. Copy them
   in, for example `lat: 40.7128,` and `lon: -74.0060,`.
   This is the only setting you **must** fill in.
2. **`timeZone`.** Your zone's name, such as `"America/Chicago"` or
   `"Europe/London"`.
3. **`metarAirport`.** The 4-letter code of your nearest big airport, such
   as `"KJFK"` or `"EGLL"`. Its weather goes on the wall.
4. **Which planes: `radiusNm`, `maxAltitudeFt`, `showGA`, `showCargo`.**
   The defaults are fine. Set `showGA: "off"` to hide small private
   planes, or `showGA: 3000` to show them only above 3,000 ft.
5. **`receiver`.** Leave it as `"auto"`. It uses your receiver if it finds
   one, and the free websites if not.
6. **`people`.** Up to two people, each with a name and a private calendar
   link (see section 4). Remove the `//` at the start of a line to switch it
   on:

   ```js
   people: [
   	{ name: "Alex", icsUrl: "https://calendar.google.com/calendar/ical/.../basic.ics" },
   	{ name: "Sam",  icsUrl: "webcal://www.tripit.com/feed/ical/private/.../tripit.ics" }
   ],
   ```

   Two people get two cards. One person gets one wide card. With an empty
   list, the wall shows planes only.
7. **The look.** Set `wallTitle`, `background` (`mode` `"auto"`, `"day"`
   or `"night"`, or a `color`, or a `photo` you put in `public/photos/`),
   and `cards` (switch the clock, weather, METAR or people cards on and off).
8. **Extras.** Each one is `true` (on) or `false` (off): `santa`, and in
   `extras` `rareBorder`, `emergencyBanner`, `medevacPolice`, `dailyTally`
   and `highlightGlow`. For the glow, list airlines in `highlightAirlines`,
   such as `["AA", "DL"]`.
9. **`remoteAccessPassword`.** Only needed if you make the wall reachable
   from the internet. Leave it empty otherwise.

Save, then start FlightWall:

```bash
npm start
```

On the Pi, open the browser and go to **http://localhost:8090**. From
another device on your WiFi, use **http://\<the Pi's IP\>:8090**. To find
the IP, type `hostname -I`. Press F11 in the browser for full screen.

The first start takes a minute: FlightWall downloads a free airport list
(OurAirports) and a free list of place names (GeoNames), once, into
`data/`.

### Airline logos

Logos live in `public/logos/`, one per airline, named by its 2-character
IATA code: `AA.png`, `DL.png`, `B6.png`. To add or replace one, drop in a
PNG with that name (a square image about 90×90 looks best) and reload the
page.

**Your own default logo.** When an airline has no logo, or a card has no
flight, the wall shows `public/logos/default_airline_logo.png`. FlightWall
doesn't ship one, so pick your own: any square PNG, such as a plane icon
or your family's initials. Save it under exactly that name. Git ignores
that file, so it stays yours and isn't overwritten when you update.
Without one, those tiles are simply left blank.

---

## 4. Private calendar links

FlightWall reads a calendar through its **private iCal link** (the address
ends in `.ics` or starts with `webcal://`). Treat that link like a password:
anyone who has it can read the calendar.

- **Google Calendar** (on a computer): open Settings (gear icon), click the
  calendar's name on the left under *Settings for my calendars*, scroll to
  *Integrate calendar* and copy **Secret address in iCal format**.
- **TripIt**: on tripit.com, go to *Settings*, then *Calendar Feeds*. Turn
  on the calendar feed and copy its link.
- **Flighty**: in the app's settings, look for the calendar feed or calendar
  subscription option and copy its link. Flighty moves this menu around
  between versions, so the names may differ.
- **Airline crew apps and others**: most can publish an iCal (`.ics`)
  subscription link.

`webcal://` links work as they are.

### Calendar titles it reads

Each event is one flight: its **start time is departure**, its **end time
is arrival**. FlightWall looks for the flight number in the title (or the
location), and for the route as two 3-letter airport codes. These all work:

| Event title | What it finds |
|---|---|
| `AA 1234 JFK-LAX` | American 1234, JFK to LAX |
| `DL567 ATL–BOS` | Delta 567, ATL to BOS |
| `B6 1001 BOS to SFO` | JetBlue 1001, BOS to SFO |
| `Flight UA 300` | United 300 (a "Flight ..." tag is trusted anywhere, even in the notes) |
| `SWA1234` | Southwest 1234 (the 3-letter radio code works too) |
| `SFO-EWR UA300` | United 300, SFO to EWR |

Rules:

- The flight number is an airline code plus 1 to 4 digits, with or without a
  space. In the notes (description), write it joined and in capitals, like
  `AA1234`.
- The route is two airport codes joined by `-`, `–` or `to`.
- Events with no flight number (hotel stays, meetings) are skipped.
- Short day codes at the start of a title (`FR04`, `MO01`) can be mistaken
  for flight numbers. Put the real flight number first if that happens.

---

## 5. Start on boot

To make FlightWall start by itself whenever the Pi turns on:

```bash
sudo nano /etc/systemd/system/flightwall.service
```

Paste this in. Change `pi` to your username (type `whoami` if unsure) in
both places:

```ini
[Unit]
Description=FlightWall
After=network-online.target
Wants=network-online.target

[Service]
User=pi
WorkingDirectory=/home/pi/flightwall-share
ExecStart=/usr/bin/npm start
Restart=always

[Install]
WantedBy=multi-user.target
```

Save, then:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now flightwall
```

To open the wall full screen on the Pi's own screen at login:

```bash
mkdir -p ~/.config/autostart
nano ~/.config/autostart/flightwall.desktop
```

```ini
[Desktop Entry]
Type=Application
Name=FlightWall screen
Exec=sh -c "sleep 20; chromium --kiosk --noerrdialogs --disable-infobars http://localhost:8090"
```

(On older Raspberry Pi OS the browser is called `chromium-browser`.)

After changing `config.js`, restart FlightWall:
`sudo systemctl restart flightwall`.

---

## 6. Troubleshooting

| Problem | What to check |
|---|---|
| **"Quiet skies" all the time** | `lat` and `lon` are filled in, with a minus sign for west or south. Open `http://localhost:8090/api/health`: `planes.source` says `receiver` or `online`, and `lastError` says what failed. |
| **No planes and no receiver** | Set `receiver: "online"` and check the internet connection. adsb.fi asks for at most 1 request a second, and FlightWall stays well under that. |
| **A card says "Calendar not connected"** | The `icsUrl` is still a placeholder or has a typo. Paste the link into a browser: it should download a file. |
| **A card says "No flights coming up"** | The calendar has no event with a flight number in the next few days, or the title isn't in a form from the table above. `http://localhost:8090/api/calendar-debug` lists every event and whether it was used. |
| **Times are an hour or more off** | `timeZone` is wrong. |
| **No weather or METAR line** | `metarAirport` is empty or isn't a 4-letter ICAO code. |
| **The map in a flight card is blank** | The map tiles come from OpenStreetMap over the internet. Check the connection. |
| **"address already in use"** | Something else uses port 8090. Change `port` in `config.js`. |
| **It stopped after a reboot** | `sudo systemctl status flightwall` shows whether it's running. `journalctl -u flightwall -n 50` shows the last messages. |
| **I changed config.js and nothing happened** | Restart FlightWall: config is read once at start. |

---

## Data and credits

All free and keyless. Please keep the small credit line on the wall.

- Live planes: your own receiver, or [adsb.fi](https://adsb.fi) open data
  (personal, non-commercial use) and [adsb.lol](https://adsb.lol)
- Routes: adsb.im and [adsbdb](https://www.adsbdb.com)
- Weather and METAR: NOAA [aviationweather.gov](https://aviationweather.gov)
- Map tiles: © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors
- Airports: OurAirports. Place names: GeoNames
- Santa's route: Google Santa Tracker. World map dots: Natural Earth (public domain)

Some of these sources, such as adsb.fi, allow personal, non-commercial use
only. Check their terms before using FlightWall for anything else.

**Trademarks.** Airline names and logos are trademarks of their owners.
They're included only to show which airline a plane belongs to. FlightWall
isn't affiliated with or endorsed by any airline.

## License

The FlightWall code is under the [MIT License](LICENSE). The license
covers the code only. It doesn't cover the airline logos, the map and
weather data, or Santa's route data, which belong to their owners and
come under their own terms.
