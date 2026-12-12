/*
 * ============================================================================
 *  Cold-Chain Digital Twin – Acquisition & Actuation Node Firmware  (v2.6.0)
 *  UTHM FSKTM PSM: IoT-Enabled 3D Digital Twin & AI Predictive Maintenance
 * ============================================================================
 *  Board  : NodeMCU ESP8266 (ESP-12E)  – prototype as built, Dec 2026
 *           ESP32 DevKit also compiles (pin map below, needs the ESP32Servo library)
 *  One node = one rack (shelf). Rack A: this board. Rack B: a second board with the
 *  same sketch, NODE_ID "esp8266-02", SHELF_ID "B" and HAS_DOOR/HAS_SMOKE/HAS_LEDS = 0.
 *
 *  Sensors : 3x DS18B20 (P1 under the 1st-floor deck, P2 back, P3 front) + 1x DHT22 (box wall)
 *            MQ-2 smoke/gas (A0), magnetic reed switch on the door (D0, HIGH = shut)
 *  Outputs : garage door = 2x SG90 servos (D4 + D3, right one mirrored), traffic-light LEDs
 *            (red D5, yellow D6, green D7), Peltier MOSFET (D8, optional – see COOLER_PIN)
 *
 *  MQTT contract (broker = Raspberry Pi Mosquitto :1883)
 *    PUB  coldchain/telemetry            1 Hz JSON for this shelf
 *    PUB  coldchain/status/<NODE_ID>     {"state":"online",...} retained, LWT "offline"
 *    SUB  coldchain/command/<NODE_ID>    {"led":"green|amber|red|off","buzzer":0|1,"cooler":0|1,
 *                                         "door":"open|close","override":bool,"source":"auto|api:<role>"}
 *  Telemetry example:
 *    {"node_id":"esp8266-01","shelf_id":"A","seq":1532,"ts":1792512884000,
 *     "probes":{"rear_left":25.12,"rear_center":25.31,"rear_right":25.44},
 *     "dht":{"t":25.9,"rh":61.2},"door":0,"cooler":1,"smoke":142,
 *     "door_cmd":0,"door_angle":0,"door_fault":null,"rssi":-58,"uptime":1532}
 *    probe -127 = disconnected, 85 = power-on value; dht null = read failure;
 *    smoke null = MQ-2 still pre-heating; door_fault "jammed" | "stuck_shut" | null.
 *    (Probe keys rear_left/rear_center/rear_right are the historical IDs of P1/P2/P3.)
 *
 *  Libraries (Arduino Library Manager):
 *    OneWire (Paul Stoffregen) >= 2.3.8      DallasTemperature (Miles Burton) >= 3.11
 *    DHT sensor library (Adafruit) >= 1.4.6 (+ Adafruit Unified Sensor)
 *    PubSubClient (Nick O'Leary) >= 2.8      ArduinoJson (Benoit Blanchon) >= 7.0
 *    Servo: built into the ESP8266 core (ESP32: install "ESP32Servo")
 *
 *  Wiring (NodeMCU – D-labels = GPIO numbers in brackets):
 *    DS18B20 x3 data -> D1 (GPIO5), ONE bus, 4.7 kΩ pull-up to 3V3; red 3V3, black GND
 *    DHT22 data      -> D2 (GPIO4)
 *    MQ-2 AO         -> A0 (NodeMCU A0 has the 0-3.3 V divider on board); VCC 5 V (VIN), GND
 *    Reed switch     -> D0 (GPIO16) and 3V3 (built-in pull-down; HIGH = magnet near = door SHUT)
 *    Servo left      -> D4 (GPIO2) signal, Servo right -> D3 (GPIO0) signal, servo power from 5 V PSU,
 *                       common GND. (GPIO0/2 must be HIGH at boot – a servo input does not pull them low.)
 *    LEDs            -> red D5 (GPIO14), yellow D6 (GPIO12), green D7 (GPIO13), active HIGH
 *    Peltier MOSFET  -> D8 (GPIO15) gate (logic-level module, e.g. D4184). D8 must be LOW at boot,
 *                       which the module's gate pull-down guarantees. Until it is wired, COOLER_PIN = -1.
 *    Never use RX (GPIO3) – it breaks Serial Monitor input.
 *
 *  Serial Monitor (115200, newline):  o / c = open / close door, 0-180 = both servos to an angle,
 *                                     ro / rc / r0-r180 = right servo only (tuning)
 * ============================================================================
 */

#include <Arduino.h>
#if defined(ESP8266)
  #include <ESP8266WiFi.h>
  #include <Servo.h>
#elif defined(ESP32)
  #include <WiFi.h>
  #include <ESP32Servo.h>
#else
  #error "This firmware targets ESP8266 or ESP32"
#endif
#include <time.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <DHT.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>

// ============================== CONFIG ======================================
#define FW_VERSION        "2.6.0"
// Real Wi-Fi / broker settings go in secrets.h next to this file (git-ignored, copy secrets.example.h).
// Without it the placeholders below are used – never commit real credentials.
#if defined(__has_include)
  #if __has_include("secrets.h")
    #include "secrets.h"
  #endif
#endif
#ifndef SECRET_WIFI_SSID
  #define SECRET_WIFI_SSID  "YOUR_WIFI_SSID"
  #define SECRET_WIFI_PASS  "YOUR_WIFI_PASSWORD"
#endif
#ifndef SECRET_MQTT_HOST
  #define SECRET_MQTT_HOST  "192.168.1.50"                   // Raspberry Pi (or laptop) IP address
#endif
#ifndef SECRET_MQTT_USER
  #define SECRET_MQTT_USER  ""                               // leave "" for anonymous broker
  #define SECRET_MQTT_PASS  ""
#endif
static const char* WIFI_SSID     = SECRET_WIFI_SSID;
static const char* WIFI_PASS     = SECRET_WIFI_PASS;
static const char* MQTT_HOST     = SECRET_MQTT_HOST;
static const uint16_t MQTT_PORT  = 1883;
static const char* MQTT_USER     = SECRET_MQTT_USER;
static const char* MQTT_PASS     = SECRET_MQTT_PASS;
static const char* NODE_ID       = "esp8266-01";
static const char* SHELF_ID      = "A";
static const char* TZ_INFO       = "<+08>-8";              // Malaysia (UTC+8), POSIX TZ string

// What is physically wired to THIS node (rack B's node: set all three to 0)
#define HAS_DOOR   1     // garage-door servos + reed switch
#define HAS_SMOKE  1     // MQ-2 on A0
#define HAS_LEDS   1     // traffic-light module

#define PROBES 3
static const char* PROBE_KEYS[PROBES] = {"rear_left", "rear_center", "rear_right"};   // = P1, P2, P3
static const char* PROBE_NAMES[PROBES] = {"P1 under deck", "P2 back", "P3 front"};

#if defined(ESP8266)
  #define PIN_ONEWIRE   5    // D1
  #define PIN_DHT       4    // D2
  #define PIN_SMOKE     A0
  #define PIN_LED_RED   14   // D5
  #define PIN_LED_YEL   12   // D6
  #define PIN_LED_GRN   13   // D7
  #define PIN_SERVO_L   2    // D4
  #define PIN_SERVO_R   0    // D3
  #define PIN_REED      16   // D0 (INPUT_PULLDOWN_16)
  #define COOLER_PIN    -1   // set to 15 (D8) once the Peltier MOSFET is wired
#else  // ESP32 DevKit
  #define PIN_ONEWIRE   4
  #define PIN_DHT       16
  #define PIN_SMOKE     34   // ADC1 input-only pin (use a divider: MQ-2 AO is 0-5 V)
  #define PIN_LED_RED   26
  #define PIN_LED_YEL   25
  #define PIN_LED_GRN   27
  #define PIN_SERVO_L   18
  #define PIN_SERVO_R   19
  #define PIN_REED      21
  #define COOLER_PIN    -1   // e.g. 23
#endif
// Peltier wired straight to the 12 V PSU (no MOSFET yet) -> report it as always running.
// Ignored once COOLER_PIN >= 0: then the node thermostat below switches it.
#define COOLER_ALWAYS_ON true

// Map physical probes to P1/P2/P3. Leave all-zero to use bus discovery order (index 0 = P1, ...);
// the serial monitor prints every ROM code at boot – paste them here to lock the mapping.
static DeviceAddress PROBE_ADDR[PROBES] = { {0}, {0}, {0} };

// --- Door (tune to your door, same meaning as the bench-test sketch) --------
const bool SWITCH_HIGH_WHEN_SHUT = true;   // reed reads HIGH when the magnet is near (door shut)
const int  DOOR_CLOSED_ANGLE = 0;          // angle where the door just touches shut
const int  DOOR_CLOSE_EXTRA  = 5;          // extra degrees past shut to press the door down
const int  DOOR_OPEN_ANGLE   = 90;         // door lifted up (garage style)
const bool SERVO2_MIRRORED   = true;       // right servo faces the left one -> turns the opposite way
const int  SERVO2_TRIM       = 0;          // +/- degrees so both sides lift evenly
const uint32_t SERVO_STEP_MS = 4;          // ms per degree (4 = ~0.4 s for 90 deg)
const uint32_t JAM_CHECK_MS  = 2000;       // after the servo stops, compare command with the reed
const int DOOR_CLOSED_TARGET = constrain(
  DOOR_CLOSED_ANGLE + ((DOOR_CLOSED_ANGLE < DOOR_OPEN_ANGLE) ? -DOOR_CLOSE_EXTRA : DOOR_CLOSE_EXTRA), 0, 180);

// --- Timing / local rules ---------------------------------------------------
static const uint32_t PUBLISH_MS          = 1000;    // 1 Hz telemetry
static const uint32_t DHT_PERIOD_MS       = 2100;    // DHT22 needs >= 2 s between reads
static const uint32_t DEBOUNCE_MS         = 50;
static const uint32_t SMOKE_PREHEAT_MS    = 60000;   // MQ-2 heater warm-up: readings are meaningless before
static const uint32_t OFFLINE_FALLBACK_MS = 30000;   // local status-light logic after 30 s without broker
static const float    LOCAL_WARN_TEMP     = 29.0;    // = profile "prototype" warn / crit (settings.py)
static const float    LOCAL_CRIT_TEMP     = 32.0;
static const int      LOCAL_SMOKE_WARN    = 300;     // = SMOKE_WARN / SMOKE_CRIT on the edge
static const int      LOCAL_SMOKE_CRIT    = 350;
static const uint32_t LOCAL_DOOR_WARN_MS  = 60000;   // door open > 60 s
// Thermostat (only with COOLER_PIN >= 0) – matches the "prototype" setpoints in settings.py
static const float    COOLER_ON_C         = 26.5;
static const float    COOLER_OFF_C        = 24.5;
static const uint32_t COOLER_MIN_SWITCH_MS = 30000;  // limits Peltier thermal cycling
// ============================================================================

OneWire oneWire(PIN_ONEWIRE);
DallasTemperature probes(&oneWire);
DHT dht(PIN_DHT, DHT22);
WiFiClient wifiClient;
PubSubClient mqtt(wifiClient);
Servo servoL, servoR;

const char* topicTelemetry = "coldchain/telemetry";
char topicStatus[64];
char topicCommand[64];

// sensors
float probeC[PROBES];
bool  addrValid[PROBES];
float dhtT = NAN, dhtRH = NAN;
int   smokeRaw = -1;                 // -1 = not available (pre-heat / no sensor)

// door: servo command vs reed switch
int      currentAngle = DOOR_CLOSED_TARGET, targetAngle = DOOR_CLOSED_TARGET;
bool     doorCmdOpen = false;
uint32_t lastServoStep = 0, servoSettledAt = 0;
bool     reedShut = true, reedRawShut = true;
uint32_t reedChangedMs = 0, doorOpenedAt = 0;
const char* doorFault = "";          // "", "jammed", "stuck_shut"

// actuators / state
String   cmdLed = "off";
bool     manualOverride = false;
bool     coolerOn = COOLER_ALWAYS_ON;
bool     coolerForced = false, coolerForcedState = false;
uint32_t coolerChangedMs = 0;
uint32_t seq = 0, lastPublish = 0, lastDht = 0, lastMqttTry = 0, lastWifiTry = 0, mqttLostSince = 0;
bool     conversionPending = false;

// ------------------------------------------------------------ utilities -----
static bool addrIsZero(const DeviceAddress a) {
  for (uint8_t i = 0; i < 8; i++) if (a[i]) return false;
  return true;
}

static void printAddr(const DeviceAddress a) {
  for (uint8_t i = 0; i < 8; i++) { if (a[i] < 16) Serial.print('0'); Serial.print(a[i], HEX); if (i < 7) Serial.print(':'); }
}

static void setLed(const String& c) {
#if HAS_LEDS
  digitalWrite(PIN_LED_RED, c == "red"   ? HIGH : LOW);
  digitalWrite(PIN_LED_YEL, c == "amber" ? HIGH : LOW);
  digitalWrite(PIN_LED_GRN, c == "green" ? HIGH : LOW);
#endif
}

static uint64_t epochMs() {
  time_t now = time(nullptr);
  if (now < 1700000000) return 0;            // NTP not synced yet (edge then uses its own clock)
  return (uint64_t)now * 1000ULL + (millis() % 1000);
}

static bool probeOk(float t) { return t != DEVICE_DISCONNECTED_C && t != 85.0f && t > -50.0f; }
static float round2(float v) { return roundf(v * 100.0f) / 100.0f; }

// ------------------------------------------------------------------ door ----
static void writeRight(int angle) {
  int a2 = SERVO2_MIRRORED ? (180 - angle) : angle;
  servoR.write(constrain(a2 + SERVO2_TRIM, 0, 180));
}

static void writeDoor(int angle) {         // both servos together, right one mirrored
  servoL.write(angle);
  writeRight(angle);
}

static void openDoor(const char* why)  { targetAngle = DOOR_OPEN_ANGLE;    doorCmdOpen = true;  Serial.printf("[door] OPEN (%s)\n", why); }
static void closeDoor(const char* why) { targetAngle = DOOR_CLOSED_TARGET; doorCmdOpen = false; Serial.printf("[door] CLOSE (%s)\n", why); }

static bool readReedShut() {
  bool high = digitalRead(PIN_REED) == HIGH;
  return SWITCH_HIGH_WHEN_SHUT ? high : !high;
}

static void updateServo() {                // 1 degree per SERVO_STEP_MS, never blocks
  if (currentAngle == targetAngle || millis() - lastServoStep < SERVO_STEP_MS) return;
  lastServoStep = millis();
  currentAngle += (targetAngle > currentAngle) ? 1 : -1;
  writeDoor(currentAngle);
  if (currentAngle == targetAngle) servoSettledAt = millis();
}

static void updateReed() {
  bool raw = readReedShut();
  if (raw != reedRawShut) { reedRawShut = raw; reedChangedMs = millis(); }
  if (millis() - reedChangedMs >= DEBOUNCE_MS && raw != reedShut) {
    reedShut = raw;
    if (!reedShut) doorOpenedAt = millis();
    Serial.println(reedShut ? "[reed] door physically CLOSED" : "[reed] door physically OPENED");
  }
}

// Compare the servo command with the reed once the servo has stopped moving.
static void updateDoorFault() {
  doorFault = "";
  bool settled = currentAngle == targetAngle && millis() - servoSettledAt > JAM_CHECK_MS;
  if (!settled) return;
  if (!doorCmdOpen && !reedShut) doorFault = "jammed";      // forced open / obstructed while commanded shut
  if (doorCmdOpen && reedShut)   doorFault = "stuck_shut";  // servo ran but the door did not lift
}

static void handleSerial() {
  if (!Serial.available()) return;
  String cmd = Serial.readStringUntil('\n');
  cmd.trim();
  if (!cmd.length()) return;
  if (cmd[0] == 'r' || cmd[0] == 'R') {                     // right servo only (tuning)
    String arg = cmd.substring(1); arg.trim();
    int a;
    if (arg == "o" || arg == "O") a = DOOR_OPEN_ANGLE;
    else if (arg == "c" || arg == "C") a = DOOR_CLOSED_TARGET;
    else if ((arg.toInt() > 0 || arg == "0") && arg.toInt() <= 180) a = arg.toInt();
    else { Serial.println("[right] ro = open, rc = close, r0-r180 = angle"); return; }
    writeRight(a);
    Serial.printf("[right] right servo only -> %d\n", a);
    return;
  }
  if (cmd == "o" || cmd == "O") { openDoor("serial"); return; }
  if (cmd == "c" || cmd == "C") { closeDoor("serial"); return; }
  int angle = cmd.toInt();
  if ((angle > 0 || cmd == "0") && angle <= 180) {
    targetAngle = angle;
    doorCmdOpen = angle != DOOR_CLOSED_ANGLE && angle != DOOR_CLOSED_TARGET;
    Serial.printf("[door] test angle -> %d\n", angle);
  } else {
    Serial.println("[door] o / c / 0-180 = both servos | ro / rc / r0-r180 = right servo only");
  }
}

// ---------------------------------------------------------- probe setup -----
static void setupProbes() {
  probes.begin();
  probes.setWaitForConversion(false);        // non-blocking conversions
  uint8_t found = probes.getDeviceCount();
  Serial.printf("[ds18b20] %u probe(s) on GPIO%d%s\n", found, PIN_ONEWIRE,
                found == PROBES ? "" : "  <- expected 3: check the terminal-block crimps");
  DeviceAddress discovered[PROBES];
  uint8_t n = 0;
  for (uint8_t i = 0; i < found && n < PROBES; i++) {
    if (probes.getAddress(discovered[n], i)) {
      Serial.printf("  bus #%u  ", n); printAddr(discovered[n]); Serial.println();
      n++;
    }
  }
  uint8_t next = 0;
  for (uint8_t p = 0; p < PROBES; p++) {
    if (addrIsZero(PROBE_ADDR[p]) && next < n) memcpy(PROBE_ADDR[p], discovered[next++], 8);
    addrValid[p] = !addrIsZero(PROBE_ADDR[p]);
    if (addrValid[p]) probes.setResolution(PROBE_ADDR[p], 12);   // 0.0625 °C, 750 ms (async)
    Serial.printf("  %-14s (%s) -> ", PROBE_NAMES[p], PROBE_KEYS[p]);
    if (addrValid[p]) printAddr(PROBE_ADDR[p]); else Serial.print("MISSING");
    Serial.println();
    probeC[p] = DEVICE_DISCONNECTED_C;
  }
}

// ---------------------------------------------------------------- Wi-Fi -----
static void ensureWifi() {
  if (WiFi.status() == WL_CONNECTED) return;
  if (lastWifiTry != 0 && millis() - lastWifiTry < 10000) return;
  lastWifiTry = millis();
  Serial.printf("[wifi] connecting to %s ...\n", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
}

// ----------------------------------------------------------------- MQTT -----
static void onCommand(char* topic, byte* payload, unsigned int len) {
  JsonDocument doc;
  if (deserializeJson(doc, payload, len)) { Serial.println("[mqtt] bad command JSON"); return; }
  const char* source = doc["source"] | "unknown";
  bool fromApi = strncmp(source, "api", 3) == 0;

#if HAS_DOOR
  if (fromApi && doc["door"].is<const char*>()) {           // door is never driven by the AI
    String d = doc["door"].as<const char*>();
    if (d == "open") openDoor(source); else if (d == "close") closeDoor(source);
  }
#endif
  if (fromApi && doc["override"].is<bool>()) manualOverride = doc["override"].as<bool>();
  if (!fromApi && manualOverride) return;                   // auto commands ignored while latched

  if (doc["led"].is<const char*>()) { cmdLed = doc["led"].as<const char*>(); setLed(cmdLed); }
  if (fromApi && doc["cooler"].is<int>()) { coolerForced = true; coolerForcedState = doc["cooler"].as<int>() != 0; }
  if (fromApi && doc["override"].is<bool>() && !doc["override"].as<bool>()) coolerForced = false;
  // "buzzer" is accepted for contract compatibility; this prototype has no buzzer.
  Serial.printf("[cmd] led=%s override=%d source=%s\n", cmdLed.c_str(), manualOverride, source);
}

static void ensureMqtt() {
  if (WiFi.status() != WL_CONNECTED || mqtt.connected()) return;
  if (millis() - lastMqttTry < 3000) return;
  lastMqttTry = millis();
  String clientId = String(NODE_ID) + "-" + String((uint32_t)random(0xFFFF), HEX);
  const char* willMsg = "{\"state\":\"offline\"}";
  bool ok = strlen(MQTT_USER)
      ? mqtt.connect(clientId.c_str(), MQTT_USER, MQTT_PASS, topicStatus, 1, true, willMsg)
      : mqtt.connect(clientId.c_str(), topicStatus, 1, true, willMsg);
  if (!ok) { Serial.printf("[mqtt] connect to %s:%u failed rc=%d\n", MQTT_HOST, MQTT_PORT, mqtt.state()); return; }
  char buf[224];
  // cooler_ctl tells the edge how the cooling unit is switched: "thermostat" (MOSFET + node thermostat),
  // "fixed" (wired straight to 12 V -> 100 % duty is normal, not "overworked") or "none".
  const char* coolerCtl = COOLER_PIN >= 0 ? "thermostat" : COOLER_ALWAYS_ON ? "fixed" : "none";
  snprintf(buf, sizeof(buf), "{\"state\":\"online\",\"ip\":\"%s\",\"fw\":\"%s\",\"shelf\":\"%s\",\"cooler_ctl\":\"%s\",\"board\":\"%s\"}",
           WiFi.localIP().toString().c_str(), FW_VERSION, SHELF_ID, coolerCtl,
#if defined(ESP8266)
           "ESP8266"
#else
           "ESP32"
#endif
  );
  mqtt.publish(topicStatus, buf, true);
  mqtt.subscribe(topicCommand, 1);
  mqttLostSince = 0;
  Serial.printf("[mqtt] connected to %s:%u as %s (IP %s)\n", MQTT_HOST, MQTT_PORT, clientId.c_str(),
                WiFi.localIP().toString().c_str());
}

// -------------------------------------------------------------- sensors -----
static void collectProbes() {
  for (uint8_t p = 0; p < PROBES; p++)
    probeC[p] = addrValid[p] ? probes.getTempC(PROBE_ADDR[p]) : DEVICE_DISCONNECTED_C;
}

static void readSmoke() {
#if HAS_SMOKE
  if (millis() < SMOKE_PREHEAT_MS) { smokeRaw = -1; return; }
  uint32_t sum = 0;
  for (uint8_t i = 0; i < 4; i++) sum += analogRead(PIN_SMOKE);   // short average, ~0.4 ms total
  smokeRaw = sum / 4;
#endif
}

static float maxValidTemp() {
  float m = isnan(dhtT) ? -100.0f : dhtT;
  for (uint8_t p = 0; p < PROBES; p++) if (probeOk(probeC[p])) m = max(m, probeC[p]);
  return m;
}

// ------------------------------------------------------------- thermostat ---
// Runs on the node so cooling survives a Wi-Fi or gateway outage. Only with a MOSFET on COOLER_PIN.
static void updateCooler() {
  if (COOLER_PIN < 0) { coolerOn = COOLER_ALWAYS_ON; return; }
  bool want = coolerOn;
  if (coolerForced) {
    want = coolerForcedState;
  } else {
    float sum = 0; uint8_t n = 0;
    for (uint8_t p = 0; p < PROBES; p++) if (probeOk(probeC[p])) { sum += probeC[p]; n++; }
    if (n == 0) return;                                   // no valid probe: keep the last state
    float mean = sum / n;
    if (mean >= COOLER_ON_C) want = true;
    else if (mean <= COOLER_OFF_C) want = false;
    if (want != coolerOn && millis() - coolerChangedMs < COOLER_MIN_SWITCH_MS) return;
  }
  if (want != coolerOn) {
    coolerOn = want;
    coolerChangedMs = millis();
    digitalWrite(COOLER_PIN, coolerOn ? HIGH : LOW);
    Serial.printf("[cooler] %s%s\n", coolerOn ? "ON" : "off", coolerForced ? " (manual)" : "");
  }
}

static void publishTelemetry() {
  JsonDocument doc;
  doc["node_id"]  = NODE_ID;
  doc["shelf_id"] = SHELF_ID;
  doc["seq"]      = ++seq;
  doc["ts"]       = epochMs();
  JsonObject pr = doc["probes"].to<JsonObject>();
  for (uint8_t p = 0; p < PROBES; p++) pr[PROBE_KEYS[p]] = round2(probeC[p]);   // -127 = fault
  JsonObject d = doc["dht"].to<JsonObject>();
  if (isnan(dhtT))  d["t"]  = nullptr; else d["t"]  = round2(dhtT);
  if (isnan(dhtRH)) d["rh"] = nullptr; else d["rh"] = round2(dhtRH);
#if HAS_DOOR
  doc["door"]       = reedShut ? 0 : 1;
  doc["door_cmd"]   = doorCmdOpen ? 1 : 0;
  doc["door_angle"] = currentAngle;
  if (doorFault[0]) doc["door_fault"] = doorFault; else doc["door_fault"] = nullptr;
#endif
  if (COOLER_PIN >= 0 || COOLER_ALWAYS_ON) doc["cooler"] = coolerOn ? 1 : 0;
#if HAS_SMOKE
  if (smokeRaw < 0) doc["smoke"] = nullptr; else doc["smoke"] = smokeRaw;
#endif
  doc["rssi"]   = WiFi.RSSI();
  doc["uptime"] = millis() / 1000;

  char buf[448];
  size_t n = serializeJson(doc, buf, sizeof(buf));
  if (!mqtt.publish(topicTelemetry, (const uint8_t*)buf, n, false)) Serial.println("[mqtt] publish failed");
}

// ------------------------------------------------------ local fallback ------
// Without the edge gateway for 30 s the node drives the status light itself (same rules as the
// bench-test sketch); the colour blinks to show that the edge AI is not in charge.
static void evaluateLocal() {
  if (mqtt.connected()) { mqttLostSince = 0; return; }
  if (mqttLostSince == 0) mqttLostSince = millis();
  if (millis() - mqttLostSince < OFFLINE_FALLBACK_MS) return;
  float t = maxValidTemp();
  bool doorLong = !reedShut && millis() - doorOpenedAt > LOCAL_DOOR_WARN_MS;
  String colour = "green";
  if (smokeRaw >= LOCAL_SMOKE_CRIT || t >= LOCAL_CRIT_TEMP || strcmp(doorFault, "jammed") == 0) colour = "red";
  else if (smokeRaw >= LOCAL_SMOKE_WARN || t >= LOCAL_WARN_TEMP || doorLong || doorFault[0]) colour = "amber";
  setLed((millis() / 500) % 2 ? colour : String("off"));
}

// ---------------------------------------------------------------- setup -----
void setup() {
  Serial.begin(115200);
  Serial.setTimeout(50);
  delay(200);
  Serial.printf("\n=== Cold-Chain Twin node %s (shelf %s) fw %s ===\n", NODE_ID, SHELF_ID, FW_VERSION);

#if HAS_DOOR
  servoL.attach(PIN_SERVO_L, 500, 2400);      // attach first: hold the door shut during boot
  servoR.attach(PIN_SERVO_R, 500, 2400);
  writeDoor(DOOR_CLOSED_TARGET);
  servoSettledAt = millis();
  #if defined(ESP8266)
    pinMode(PIN_REED, INPUT_PULLDOWN_16);
  #else
    pinMode(PIN_REED, INPUT_PULLDOWN);
  #endif
  reedShut = reedRawShut = readReedShut();
  if (!reedShut) doorOpenedAt = millis();
  Serial.printf("[reed] D0 reads %s -> door %s\n", digitalRead(PIN_REED) ? "HIGH" : "LOW", reedShut ? "SHUT" : "OPEN");
#endif
#if HAS_LEDS
  pinMode(PIN_LED_RED, OUTPUT); pinMode(PIN_LED_YEL, OUTPUT); pinMode(PIN_LED_GRN, OUTPUT);
  digitalWrite(PIN_LED_RED, HIGH); digitalWrite(PIN_LED_YEL, HIGH); digitalWrite(PIN_LED_GRN, HIGH);
  delay(400);                                 // lamp test (setup only)
  setLed("amber");                            // amber until the edge takes over
#endif
  if (COOLER_PIN >= 0) { pinMode(COOLER_PIN, OUTPUT); digitalWrite(COOLER_PIN, LOW); coolerOn = false; }

  dht.begin();
  setupProbes();

  snprintf(topicStatus,  sizeof(topicStatus),  "coldchain/status/%s",  NODE_ID);
  snprintf(topicCommand, sizeof(topicCommand), "coldchain/command/%s", NODE_ID);
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setCallback(onCommand);
  mqtt.setBufferSize(512);                    // default 256 B is too small for the telemetry JSON
  mqtt.setKeepAlive(15);
  mqtt.setSocketTimeout(2);                   // keep a failed connect from stalling the servo loop

#if defined(ESP32)
  WiFi.setSleep(false);
  configTzTime(TZ_INFO, "pool.ntp.org", "time.google.com");
#else
  configTime(TZ_INFO, "pool.ntp.org", "time.google.com");
#endif
  randomSeed(micros());
  ensureWifi();
  Serial.println("[door] serial: o / c / 0-180 | ro / rc / r0-r180 (right servo only)");

  probes.requestTemperatures();               // first conversion (750 ms at 12-bit)
  conversionPending = true;
  lastPublish = millis();
}

// ----------------------------------------------------------------- loop -----
void loop() {
  ensureWifi();
  ensureMqtt();
  mqtt.loop();
#if HAS_DOOR
  handleSerial();
  updateServo();
  updateReed();
  updateDoorFault();
#endif

  uint32_t now = millis();
  if (now - lastDht >= DHT_PERIOD_MS) {
    lastDht = now;
    dhtT = dht.readTemperature();             // NaN on failure -> published as null
    dhtRH = dht.readHumidity();
  }

  if (now - lastPublish >= PUBLISH_MS) {
    lastPublish += PUBLISH_MS;
    if (now - lastPublish > PUBLISH_MS) lastPublish = now;   // resync after a stall
    if (conversionPending) collectProbes();                 // conversion started ~1 s ago (> 750 ms)
    probes.requestTemperatures();                           // next conversion, non-blocking
    conversionPending = true;
    readSmoke();
    updateCooler();

    if (mqtt.connected()) {
      publishTelemetry();
    } else {
      Serial.printf("[offline] P1 %.2f P2 %.2f P3 %.2f | DHT %.1f°C %.0f%% | smoke %d | door %s%s%s\n",
                    probeC[0], probeC[1], probeC[2], dhtT, dhtRH, smokeRaw, reedShut ? "shut" : "OPEN",
                    doorFault[0] ? " FAULT " : "", doorFault);
    }
    evaluateLocal();
  }
  delay(1);
}
