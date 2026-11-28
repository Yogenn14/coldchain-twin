# Acquisition node firmware (ESP32)

`firmware_esp32/firmware_esp32.ino` – one ESP32 reads **both shelves** and publishes one JSON message per shelf every second.

## 1. Bill of materials (per testbed)

| Qty | Part | Notes |
|---|---|---|
| 1 | ESP32 DevKit V1 (WROOM-32) | NodeMCU ESP8266 also supported (pin map in the sketch) |
| 6 | DS18B20 waterproof probe | 3 per shelf: rear-left, rear-centre, rear-right |
| 2 | DHT22 / AM2302 | 1 per shelf, front ambient |
| 1–2 | MC-38 magnetic reed switch | one shared door (default) or one per shelf |
| 1 | 4.7 kΩ resistor | OneWire pull-up (one for the whole bus) |
| 2 | 10 kΩ resistor | DHT22 pull-ups (skip if you have the 3-pin module board) |
| 1 | Active buzzer 3–5 V + 2N2222 + 1 kΩ | low-side switch |
| 1 | Red + green LED (or bi-colour) + 2 × 220 Ω | status: green ok, amber warning/no gateway, red critical |

## 2. Wiring (ESP32 defaults)

| Signal | ESP32 pin | Wire |
|---|---|---|
| DS18B20 DATA ×6 (yellow) | **GPIO4** | all in parallel + 4.7 kΩ to 3V3 |
| DS18B20 VDD (red) / GND (black) | 3V3 / GND | use normal power, **not** parasite mode |
| DHT22 shelf A DATA | **GPIO16** | 10 kΩ to 3V3 |
| DHT22 shelf B DATA | **GPIO17** | 10 kΩ to 3V3 |
| MC-38 reed (door) | **GPIO18** ↔ GND | internal pull-up; LOW = closed, HIGH = open |
| 2nd reed (optional) | GPIO19 ↔ GND | set `PIN_DOOR = {18, 19}` |
| Buzzer (via NPN base 1 kΩ) | **GPIO25** | |
| LED red / green | **GPIO26 / GPIO27** | 220 Ω each to GND |

Keep the OneWire cable run under ~5 m total for six probes; if readings drop to -127 °C lower the pull-up to 2.2 kΩ.

## 3. Arduino IDE setup

1. Boards Manager URL: `https://espressif.github.io/arduino-esp32/package_esp32_index.json` → install **esp32 by Espressif** (2.0.x or 3.x).
2. Library Manager: **OneWire**, **DallasTemperature**, **DHT sensor library** (Adafruit) + **Adafruit Unified Sensor**, **PubSubClient**, **ArduinoJson 7.x**.
3. Board: *ESP32 Dev Module*, upload speed 921600, Serial Monitor 115200 baud.

## 4. First boot – map probes to positions

1. Edit `WIFI_SSID`, `WIFI_PASS`, `MQTT_HOST` (the Pi's IP) and `NODE_ID`.
2. Flash with all `PROBE_ADDR` entries left as `{0}`. The serial monitor prints every ROM code, e.g. `#0 28:FF:4C:1A:61:16:04:9E`, and the order it auto-assigned them.
3. Warm one probe in your hand to identify it, then paste the codes into `PROBE_ADDR[shelf][rear_left, rear_center, rear_right]` and re-flash. Positions are now fixed even if a probe is replaced or the bus order changes.

## 5. Verify from the Pi

```bash
mosquitto_sub -h localhost -t 'coldchain/#' -v
# manual actuator test
mosquitto_pub -h localhost -t coldchain/command/esp32-01 -m '{"buzzer":1,"led":"red","override":true,"source":"api:test"}'
mosquitto_pub -h localhost -t coldchain/command/esp32-01 -m '{"override":false,"source":"api:test"}'
```

## 6. Behaviour summary

* 1 Hz publish; DS18B20 conversions are non-blocking (750 ms at 12-bit, overlapped with the 1 s cycle); DHT22 sampled every 2.1 s (sensor limit) and cached.
* Door input debounced (50 ms).
* Retained `online` status + LWT `offline` so the dashboard shows node liveness instantly.
* Commands from the edge AI drive the buzzer (400 ms pulsed) and LED; API overrides latch until released.
* No gateway for 30 s → local fallback alarm (over-temperature ≥ 32 °C or door open > 120 s).
