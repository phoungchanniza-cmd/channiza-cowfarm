# Smart Cow Farm Monitoring and Tracking — IoT demo

An end-to-end, laptop-only simulation of the system in the report:

```
 30 collar nodes  ┐                ┌──────────── EDGE GATEWAY (gateway/) ─────────────┐                ┌──── CLOUD (cloud/) ────┐
 3 shelter nodes  ┤ binary frames  │ 1 protocol translation   (binary → JSON)         │  JSON, MQTT    │ MQTT broker :1884       │   REST + WebSocket
 (simulator/)     ├───────────────►│ 2 filtering  (HMAC, replay, ranges, GPS jumps)   ├───────────────►│ ingest + de-dup         ├──────────────────► Web dashboard
                  │ MQTT :1885     │ 3 store-and-forward (SQLite buffer)              │  QoS 1         │ SQLite time-series      │   http://localhost:3000
                  │ "LoRa radio"   │ 4 local rules (geofence, missing, heat, NH3, bat)│  "internet"    │ auth + roles            │
                  ◄────────────────┤   fan commands (signed downlinks)                │◄───────────────┤ fan override commands   │
                                   └── local console http://localhost:3001 ──────────┘                └─────────────────────────┘
```

No hardware needed. Everything is Node.js. Time is simulated and runs **60× faster** by default, so 1 real second = 1 simulated minute.

---

## 1. Setup

Requirements: **Node.js 20 or newer** (tested on Node 26). Nothing else. The MQTT brokers are embedded (`aedes`) and the database is a file (`better-sqlite3`).

```bash
npm install
npm start          # normal run, simulated time starts "now"
npm run demo       # scripted classroom scenario (≈5 min), simulated time starts at 08:00 today
npm test           # automated tests (node:test)
```

Then open:

| URL | What |
|---|---|
| http://localhost:3000 | Web dashboard (cloud) |
| http://localhost:3001 | Gateway local console. It is served by the gateway and keeps working when the "internet" is down |

### Demo accounts (passwords stored as bcrypt hashes)

| Username | Password | Role | Can do |
|---|---|---|---|
| `owner` | `owner123` | owner | everything, including manual fan override and the "internet down" switch |
| `worker` | `worker123` | worker | view, acknowledge alerts |
| `vet` | `vet123` | vet | read-only |

### Settings (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `TIME_SPEED` | `60` | time acceleration (60 → 5 sim-minutes = 5 real seconds) |
| `CLOUD_HTTP_PORT` | `3000` | dashboard |
| `GATEWAY_HTTP_PORT` | `3001` | gateway console |
| `RADIO_MQTT_PORT` | `1885` | "radio" broker inside the gateway (not 1883, so it doesn't clash with a local Mosquitto) |
| `CLOUD_MQTT_PORT` | `1884` | cloud broker |
| `FAULT_RATE` | `0.002` | probability of a random injected fault per message (0 in demo mode) |
| `PACKET_LOSS` | `0.003` | probability that a radio packet is lost |

PowerShell example: `$env:TIME_SPEED=120; npm start`

Each start **wipes `./data`** and re-seeds 7 days of history, so every demo starts clean.

---

## 2. Folder structure

```
smart-cow-farm/
├─ start.js                  one command: seed DB, start cloud + gateway + simulator as 3 processes
├─ config/
│  ├─ farm.json              fence polygon, 3 shelter polygons, farm centre, timezone
│  └─ devices.json           30 collars (DevEUI ↔ COW-xxx, home shelter) + 3 shelter nodes, per-device secret keys
├─ shared/                   code used by every component
│  ├─ codec.js               binary frame + payload encoding, HMAC "MIC"
│  ├─ geo.js                 point-in-polygon, distances, local projection
│  ├─ thi.js                 Temperature-Humidity Index
│  ├─ clock.js               simulated clock (time acceleration)
│  └─ config.js, log.js
├─ simulator/                SENSOR NODES (perception layer)
│  ├─ cow-model.js           cow behaviour: graze / walk / lie / go to shelter, daily schedule
│  ├─ shelter-model.js       shelter climate: daily cycle, cows, fan, heat events
│  └─ index.js               30 collars + 3 shelter nodes, timing, fast mode, fault injection
├─ gateway/                  EDGE GATEWAY (network layer)
│  ├─ pipeline.js            roles 1 + 2: decode, verify, filter, enrich
│  ├─ rules.js               role 4: geofence, stale/missing, heat hysteresis, NH3, battery
│  ├─ store-forward.js       role 3: SQLite buffer, ordered upload, at-least-once
│  ├─ db.js                  gateway SQLite schema
│  ├─ index.js               wiring, radio broker, cloud link, downlinks, local API
│  └─ public/index.html      local console
├─ cloud/                    CLOUD (application layer)
│  ├─ db.js                  schema (all tables + indexes), seed users
│  ├─ ingest.js              store + de-duplicate incoming messages
│  ├─ api.js                 REST API
│  ├─ auth.js                bcrypt login, session cookie, roles
│  ├─ seed-history.js        7 days of back-history from the same models
│  ├─ index.js               cloud broker, HTTP server, WebSocket push
│  └─ public/                dashboard (index.html, app.js, style.css, login.html)
├─ demo/scenario.js          scripted demo (npm run demo)
├─ test/                     automated tests
└─ docs/screenshots/
```

---

## 3. Architecture

### 3.1 The three tiers as three processes

`start.js` starts **three separate Node.js processes**, just like three separate machines:

1. **Simulator** = the devices in the field. It knows nothing about the cloud. It only "transmits on the radio", which means publishing binary frames to the gateway's MQTT broker on topic `farm/lora/up/<devEUI>`.
2. **Gateway** = the edge server on the farm. It hosts the radio broker (port 1885), so it is the only thing that can hear the devices. It connects to the cloud as an MQTT client over the "internet".
3. **Cloud** = the server on the internet. It runs its own MQTT broker (port 1884) that accepts only the authenticated gateway, plus the web server.

All three share a **simulated clock**. The launcher fixes the start time once and passes it to each process.

### 3.2 Topics

| Topic | Direction | Content |
|---|---|---|
| `farm/lora/up/<devEUI>` | node → gateway | base64 binary frame (35 B collar, 41 B shelter) |
| `farm/lora/down/<devEUI>` | gateway → shelter node | signed fan command (21 B) |
| `farm/cloud/telemetry` | gateway → cloud | JSON telemetry (collar / shelter / reject) |
| `farm/cloud/alerts` | gateway → cloud | JSON alert raise / clear events |
| `farm/cloud/gateway/GW-01/status` | gateway → cloud | heartbeat; **Last Will** = `{"online":false}` |
| `farm/cloud/commands/GW-01` | cloud → gateway | manual fan override |
| `farm/sim/control` | demo script → simulator | *simulation knob only* (make a cow escape, etc.) |

### 3.3 Radio frame (imitates a LoRaWAN uplink)

| Bytes | Field | Meaning |
|---|---|---|
| 0–7 | DevEUI | device id |
| 8–11 | FCnt | uint32 frame counter = **sequence number** |
| 12 | FPort | 1 collar, 2 shelter, 10 downlink |
| 13…n−5 | payload | 18 B / 24 B / 4 B |
| last 4 | MIC | first 4 bytes of HMAC-SHA256(device key, bytes 0…n−5) |

Because the frame counter is inside the signed part, an attacker can neither change data nor replay an old frame with a new counter.

### 3.4 Collar payload — 18 bytes, big-endian

| Bytes | Field | Encoding |
|---|---|---|
| 0–3 | measured_at | uint32 Unix seconds |
| 4–7 | latitude | int32, degrees × 10⁷ (0 if no fix) |
| 8–11 | longitude | int32, degrees × 10⁷ |
| 12 | shelter_id | 0 = outdoors, 1–3 = shelter (from BLE beacon) |
| 13 | hdop | uint8, HDOP × 10 |
| 14 | activity | bits 0–2 walking min, bits 3–5 lying min |
| 15 | motion index | uint8 |
| 16 | battery | uint8, (mV − 2500) / 10 |
| 17 | flags | bit0 fix OK, bit1 outside fence, bit2 fast mode, bit3 buffered, bit4 low battery |

### 3.5 Shelter node payload — 24 bytes, big-endian (our design)

| Bytes | Field | Encoding |
|---|---|---|
| 0–3 | measured_at | uint32 Unix seconds |
| 4–5 | temp_c | int16, °C × 100 (supports negative values) |
| 6–7 | rh_pct | uint16, % × 100 |
| 8–9 | co2_ppm | uint16, ppm |
| 10–11 | nh3_ppm | uint16, ppm × 100 |
| 12 | shelter_id | uint8 |
| 13 | flags | bit0 fan on, bit1 manual override, bit2 sensor fault, bit3 buffered |
| 14 | ble_count | uint8, collars heard by the shelter beacon |
| 15 | fw_version | uint8 |
| 16–17 | supply_mv | uint16, supply voltage mV |
| 18–21 | uptime_s | uint32, seconds since boot |
| 22–23 | reserved | 0 |

Downlink (fan) payload, 4 bytes: `cmd (0x01) | value (0/1) | minutes uint16 (0 = automatic)`.

### 3.6 Device behaviour (simulator)

- **Collars**: send every 5 min. Within 20 m of the fence, or outside it, they switch to **fast mode** (every 1 min). Outdoors they report GPS with ±3 m noise and an HDOP value (`source: "gnss"`). Inside a shelter they report the shelter id from the BLE beacon and no GPS (`source: "ble"`). Battery drains slowly. COW-009 has an old battery and raises a low-battery alert early.
- **Cows**: graze (0.05–0.25 m/s), walk (0.5–1.0 m/s), lie down. They go to their home shelter at night and some go at midday. Maximum speed is 1.5 m/s.
- **Shelters**: temperature follows a daily cycle (Thai cool season, ~15–24 °C). Cows inside add heat, NH3 and CO2, and the fan cools and ventilates.
- **Fault injection**: random or scripted bad MIC, replayed frame, GPS jump (~3 km) and sensor spike (85 °C, 250 ppm NH3), plus a little radio packet loss.

### 3.7 Gateway — the four roles

| Role | Where | What it does |
|---|---|---|
| 1. Protocol translation | `gateway/pipeline.js` | binary frame → JSON (format below), adds `cow_id`, `gateway_rx_at` |
| 2. Filtering / pre-processing | `gateway/pipeline.js` | rejects frames with a bad MIC or a non-increasing frame counter (replay). Range-checks temp −10…60 °C, RH 0…100 %, NH3 0…100 ppm, CO2. Rejects GPS fixes that imply more than 5 m/s. Computes **THI** and `outside_fence`. Nothing is dropped silently: untrusted frames become `msg_type: "reject"`, bad values get `quality: "rejected"` + `reject_reason` |
| 3. Store-and-forward | `gateway/store-forward.js` | QoS 1 upload. While offline, messages go into the SQLite table `buffer`. On reconnect they upload **oldest measured_at first**, and a row is deleted only after the PUBACK. New messages queue behind the backlog. The last 3 sends are re-queued on link loss (at-least-once), and the cloud de-duplicates. `measured_at` is never changed; buffered data gets `flags.buffered = true` |
| 4. Local rules | `gateway/rules.js` | **geofence**: alert after 2 consecutive fixes outside. **stale/missing**: a timer every 60 s marks a cow stale after 15 min and missing after 30 min. **heat**: THI > 72 for 5 min → fan ON + alert; THI < 70 for 10 min → fan OFF (hysteresis). **NH3** > 25 ppm. **low battery**. All of these work without internet |

Example JSON sent to the cloud:

```json
{
  "msg_type": "collar",
  "device_id": "70B3D57ED0051A11", "cow_id": "COW-017", "seq": 5521,
  "measured_at": "2026-12-03T08:05:00Z", "gateway_rx_at": "2026-12-03T08:05:02.314Z",
  "location": {"source": "gnss", "lat": 14.0234561, "lon": 100.6123987, "hdop": 1.2, "shelter_id": null},
  "activity": {"walk_min": 3, "lie_min": 0, "motion_index": 142},
  "battery_mv": 3810,
  "flags": {"outside_fence": false, "fast_mode": false, "buffered": false, "low_battery": false},
  "quality": "ok", "reject_reason": null
}
```

(Collars are numbered sequentially: COW-001 = `…1A01`, COW-017 = `…1A11`, COW-030 = `…1A1E`.)

### 3.8 Cloud

- **Ingest** (`cloud/ingest.js`): sets `received_at` (server time), separate from `measured_at`. De-duplicates on `(device_id, seq)` using the `uplinks` ledger (`INSERT OR IGNORE`). Resolves the cow through `device_assignments` valid at `measured_at`. Alerts are idempotent on their gateway-generated UUID.
- **Tables**: `shelters, cows, devices, device_assignments (valid_from/valid_to), geofences, cow_positions, cow_activity, shelter_readings, alerts (acknowledged_by/at, cleared_at), users, sessions`, plus `uplinks` (de-dup ledger), `rejected_messages`, `fan_commands` (audit). Indexes: `cow_positions(cow_id, measured_at)`, `cow_activity(cow_id, measured_at)`, `shelter_readings(shelter_id, measured_at)`.
- **REST API**

| Method | Path | Role |
|---|---|---|
| GET | `/api/cows` | any — latest position, age, status live / ageing / stale / missing |
| GET | `/api/cows/:id`, `/api/cows/:id/history?from=&to=`, `/api/cows/:id/activity?days=7` | any |
| GET | `/api/shelters`, `/api/shelters/:id/history?from=&to=` | any |
| POST | `/api/shelters/:id/fan` body `{"on":true,"minutes":60}` (1–240) or `{"mode":"auto"}` | **owner** |
| GET | `/api/alerts?status=open\|all` | any |
| POST | `/api/alerts/:id/ack` | owner, worker |
| POST | `/api/sim/internet` body `{"up":false}` | **owner** |
| GET | `/api/gateway`, `/api/stats`, `/api/clock`, `/api/config`, `/api/me` | any |
| POST | `/api/login`, `/api/logout` | — |

- **WebSocket** `/ws` (logged-in users only) pushes events. The page then re-fetches what changed, throttled so that a backlog upload of hundreds of messages causes only a few refreshes.

### 3.9 Dashboard

- Top bar: farm name, **Updated hh:mm** (latest measured_at), cow counts by status, open alerts, gateway Online/Offline with the buffered count.
- Map: dashed fence, shelters with cow counts, one marker per outdoor cow. Green = live, light green = ageing, grey hollow with "last seen" = stale, red = outside fence or missing. The default background is a plain pasture colour (works offline, no text labels); the "Satellite" button switches to satellite imagery (also without labels).
- Cow panel: position and age, GNSS or shelter, battery, **measured_at, gateway_rx_at and received_at**, 7-day walking/lying chart, and **Play movement history** for a chosen day. Back-filled points are drawn in orange.
- Shelters: temp, RH, THI (with comfort level), CO2, NH3, fan state and mode, and owner-only override buttons. There are three 24-hour charts (one measure per chart). Lines **break across gaps longer than two intervals**, and back-filled points are orange dots.
- Alerts: Acknowledge button (owner/worker). New critical alerts show a browser notification and play a sound; click **🔔 Enable alerts** once to allow it.
- Gateway card: link status, buffer, back-fill order check, duplicates dropped, recently rejected frames, and the internet switch.

---

## 4. Demo script (`npm run demo`)

Times are simulated minutes after the start (= real seconds at 60×):

| t | Step | What you should see |
|---|---|---|
| 0 | 1 Normal operation | green markers, live charts |
| 20–50 | 1b–e Injected faults | gateway log + "Recently rejected": `bad_mic`, `replay`, `gps_jump`, `temp_c_out_of_range` |
| 60 | 2 COW-017 walks out | collar goes to 1-min fast mode → **geofence alert** (critical, sound), red marker |
| 95 | 3 COW-022's collar stops | grey hollow marker with "last seen" → **stale** alert at 15 min → **missing** alert at 30 min |
| 140 | 4 Shelter A heats up | THI > 72 for 5 min → **fan ON** downlink + heat alert |
| 175 | 5 Internet DOWN | dashboard: gateway Offline, cows age to stale. Gateway console (`:3001`): buffer count grows |
| 190 | 5b NH3 spike in Shelter B | alert raised **at the edge while offline** (see the gateway console) |
| 235 | 5c Internet UP | backlog uploads oldest first; the NH3 alert appears tagged "sent late from gateway buffer"; orange back-filled points in the charts |
| 250 | 5d Check | terminal prints: number back-filled, **0 out of order**, **duplicates dropped** |
| 270 | Wrap-up | COW-017 returns, COW-022 is back, Shelter A cools → alerts clear, fan OFF after 10 min below THI 70 |

You can also switch the internet off or on yourself, with the button on the dashboard (owner) or on the gateway console.

---

## 5. Tests

`npm test` runs 36 tests with `node:test`:

| File | Covers |
|---|---|
| `test/codec.test.js` | payload encode/decode round-trip, byte layout, MIC verify / wrong key / tampering |
| `test/gateway-pipeline.test.js` | JSON format, **HMAC rejection**, **replay rejection**, range checks, **GPS jump filter**, outside-fence flag |
| `test/geo-thi.test.js` | **geofence point-in-polygon**, distance to the fence, **THI calculation** |
| `test/rules.test.js` | geofence (2 consecutive fixes), **stale/missing timer**, **fan hysteresis** (5 min > 72 on, 10 min < 70 off, dead band), manual override limit, NH3, battery |
| `test/store-forward.test.js` | **store-and-forward ordering**, no overtaking during flush, at-least-once + **cloud de-duplication** |

---

## 6. Security notes (what is and isn't done)

Done:
- Per-device keys and an HMAC MIC on every uplink and downlink.
- Replay protection with frame counters, on both the gateway and the node.
- The cloud broker accepts only the gateway's username and password, and restricts which topics it may publish or subscribe to.
- Passwords stored as bcrypt hashes.
- Random session tokens in HttpOnly, SameSite=Strict cookies.
- Role checks on every API route, and WebSocket access only for logged-in users.
- HTML output escaped on the dashboard.

Simplified for the demo:
- No payload encryption (real LoRaWAN also AES-encrypts).
- No TLS (use `mqtts://` and HTTPS in production).
- Keys sit in a plain config file (use a secure element or vault).
- No login rate limiting.
- The cloud reads the gateway's buffered count over the local HTTP API, which would not be possible across a real outage.

---

## 7. Screenshots

Screenshots from a demo run are in `docs/screenshots/`:

| | |
|---|---|
| ![Dashboard with cow detail and movement history](docs/screenshots/dashboard-cow-detail.png) | ![Internet down: gateway offline, cows stale](docs/screenshots/internet-down.png) |
| *Cow detail, 7-day activity, movement replay* | *Internet down: gateway offline, buffer growing, cows ageing* |
| ![Back-filled points and gateway statistics](docs/screenshots/backfill-charts-gateway.png) | ![Mobile layout](docs/screenshots/mobile.png) |
| *Back-filled (orange) points, gateway statistics, rejected frames* | *Phone layout* |

Placeholders for your own report screenshots:

- `docs/screenshots/login.png` — *[placeholder: login page]*
- `docs/screenshots/gateway-console.png` — *[placeholder: gateway console at http://localhost:3001 during the outage]*
- `docs/screenshots/terminal-demo.png` — *[placeholder: terminal output of `npm run demo`, step 5d]*
- `docs/screenshots/geofence-alert.png` — *[placeholder: COW-017 outside the fence with the alert notification]*

---

## 8. Troubleshooting

- **`port in use`**: another program uses 3000/3001/1884/1885. Stop it, or set e.g. `CLOUD_HTTP_PORT=3100`.
- **Satellite view is grey**: satellite tiles need internet. Everything else works offline (Leaflet and Chart.js are served from `node_modules`). Switch back with "Plain background".
- **No sound or notification**: click "🔔 Enable alerts" once (browsers require a user click).
- The coordinates in `config/farm.json` lie on an industrial area in the satellite image. That is only the background; edit `config/farm.json` (and restart) to move the farm.
