# Acquisition & actuation node firmware (NodeMCU ESP8266)

`coldchain_node/coldchain_node.ino` (v2.6.0) – **one node per rack**. Rack A = the NodeMCU in the prototype box
(sensors + door + smoke + status light). Rack B = a second board running the same sketch with
`NODE_ID "esp8266-02"`, `SHELF_ID "B"` and `HAS_DOOR / HAS_SMOKE / HAS_LEDS = 0`. Until that board exists the
dashboard shows rack B as *awaiting node* (`PLANNED_SHELVES=B`), not as offline.
An ESP32 DevKit also compiles (ESP32 pin map in the sketch, needs the *ESP32Servo* library).

## 1. Bill of materials (rack A node)

| Qty | Part | Notes |
|---|---|---|
| 1 | NodeMCU ESP8266 (ESP-12E) | |
| 3 | DS18B20 waterproof probe | P1 under the 1st-floor deck (centre), P2 back of the deck, P3 front of the deck |
| 1 | DHT22 / AM2302 | on the left inner wall of the box |
| 1 | MQ-2 smoke/gas module | under the lid, facing down; analogue output |
| 1 | Magnetic reed switch + magnet | door frame / door edge |
| 2 | SG90 micro servo | lift the garage-style door to 90°; the right one is mounted mirrored |
| 1 | Traffic-light LED module (R/Y/G, with resistors) | status light |
| 1 | 4.7 kΩ resistor | OneWire pull-up (one for the bus) |
| 1 | 5 V supply for the servos | common GND with the NodeMCU |
| 1 | TEC1-12706 Peltier + heatsink/fan, 12 V PSU | rear wall behind rack A; **always on** for now |
| (1) | Logic-level MOSFET module (e.g. D4184) | planned – lets the node thermostat switch the Peltier |

## 2. Wiring

| Signal | NodeMCU pin | Notes |
|---|---|---|
| DS18B20 DATA ×3 (yellow) | **D1 (GPIO5)** | one bus, 4.7 kΩ to 3V3; red 3V3, black GND (not parasite mode) |
| DHT22 DATA | **D2 (GPIO4)** | module boards have the pull-up on board |
| MQ-2 AO | **A0** | NodeMCU A0 has the 0–3.3 V divider; module VCC = 5 V (VIN) |
| Reed switch | **D0 (GPIO16)** ↔ 3V3 | built-in pull-down: **HIGH = magnet near = door shut** |
| Servo left signal | **D4 (GPIO2)** | servo power from the 5 V supply, common GND |
| Servo right signal (mirrored) | **D3 (GPIO0)** | GPIO0/2 must be HIGH at boot – a servo input does not pull them low |
| LED red / yellow / green | **D5 / D6 / D7 (GPIO14 / 12 / 13)** | active HIGH |
| Peltier MOSFET gate (planned) | **D8 (GPIO15)** | set `COOLER_PIN 15` once wired; D8 must be LOW at boot |

Do not use RX (GPIO3) – it breaks Serial Monitor input.

## 3. Arduino IDE setup

1. Boards Manager URL `http://arduino.esp8266.com/stable/package_esp8266com_index.json` → install **esp8266**. Board: *NodeMCU 1.0 (ESP-12E Module)*, Serial Monitor 115200 baud.
2. Library Manager: **OneWire**, **DallasTemperature**, **DHT sensor library** (Adafruit) + **Adafruit Unified Sensor**, **PubSubClient**, **ArduinoJson 7.x**. `Servo` is part of the ESP8266 core.
3. Edit `WIFI_SSID`, `WIFI_PASS` and `MQTT_HOST` (the Pi's or laptop's IP) **locally only** – the placeholders
   `YOUR_WIFI_SSID` / `YOUR_WIFI_PASSWORD` must stay in the committed file.

Verified build (arduino-cli, esp8266:esp8266:nodemcuv2): RAM 38 %, flash 26 %, no warnings.

## 4. First boot – map probes to P1/P2/P3

1. Flash with all `PROBE_ADDR` entries left as `{0}`. The serial monitor prints every ROM code and the order it auto-assigned them (index 0 = P1).
2. Warm one probe in your hand to identify it, paste the codes into `PROBE_ADDR` in the order P1, P2, P3 and re-flash.
   The positions are then fixed even if the bus order changes.
3. The JSON keys stay `rear_left / rear_center / rear_right` (= P1 / P2 / P3) – they are stable IDs shared with the edge, the DB and the frontend.

## 5. Door tuning (Serial Monitor, newline)

`o` / `c` open / close, `0`–`180` both servos to an angle, `ro` / `rc` / `r0`–`r180` right servo only.
Then set `DOOR_CLOSED_ANGLE`, `DOOR_OPEN_ANGLE`, `SERVO2_TRIM` and `SWITCH_HIGH_WHEN_SHUT` in the sketch.

## 6. Verify from the Pi / laptop

```bash
mosquitto_sub -h localhost -t 'coldchain/#' -v
# manual tests (the dashboard does the same through POST /api/door and /api/actuators)
mosquitto_pub -h localhost -t coldchain/command/esp8266-01 -m '{"door":"open","source":"api:test"}'
mosquitto_pub -h localhost -t coldchain/command/esp8266-01 -m '{"led":"red","override":true,"source":"api:test"}'
mosquitto_pub -h localhost -t coldchain/command/esp8266-01 -m '{"override":false,"source":"api:test"}'
```

## 7. Behaviour summary

* 1 Hz telemetry; DS18B20 conversions non-blocking (12-bit); DHT22 every 2.1 s; reed debounced 50 ms.
* Extra telemetry fields: `smoke` (MQ-2 raw ADC 0–1023, `null` during the 60 s heater pre-heat),
  `door_cmd` (servo target 0/1), `door_angle`, `door_fault` (`"jammed"` = commanded shut but reed open,
  `"stuck_shut"` = commanded open but reed still shut; checked 2 s after the servo stops), `cooler`.
* Door commands are accepted only from `api:*` sources (a signed-in dashboard user); the edge AI never moves the door.
* Status light: commands from the edge (`green` / `amber` = yellow / `red`); API overrides latch until `override:false`.
  `buzzer` is accepted for contract compatibility – this prototype has no buzzer.
* Retained `online` status (with `shelf`, `board`, `cooler_ctl`) + LWT `offline`.
  `cooler_ctl` = `"fixed"` while the Peltier is wired straight to 12 V (the edge then skips the duty-cycle rule),
  `"thermostat"` once `COOLER_PIN` is set (node-side 26.5 / 24.5 °C thermostat, 30 s minimum switch time).
* No broker for 30 s → **local fallback**, blinking light: red on smoke ≥ 350, temperature ≥ 32 °C or a jammed door;
  yellow on smoke ≥ 300, temperature ≥ 29 °C, door open > 60 s or any door fault; otherwise green.
