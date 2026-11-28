/*
 * ============================================================================
 *  Cold-Chain Digital Twin – Acquisition Node Firmware  (v2.5.0)
 *  UTHM FSKTM PSM: IoT-Enabled 3D Digital Twin & AI Predictive Maintenance
 * ============================================================================
 *  Board  : ESP32 DevKit V1 (recommended)  |  NodeMCU ESP8266 (supported)
 *  Shelves: 2 – each with 3x DS18B20 (rear L/C/R) + 1x DHT22 (front ambient)
 *  Door   : MC-38 reed switch (GPIO LOW = closed, INPUT_PULLUP)
 *  Output : buzzer + bi-colour/RGB status LED (driven by edge AI commands)
 *  Cooling: Peltier #1 via MOSFET on GPIO23, local hysteresis thermostat (26.5 / 24.5 °C)
 *
 *  MQTT contract (broker = Raspberry Pi Mosquitto :1883)
 *    PUB  coldchain/telemetry            1 Hz, one JSON per shelf
 *    PUB  coldchain/status/<NODE_ID>     {"state":"online",...} retained, LWT "offline"
 *    SUB  coldchain/command/<NODE_ID>    {"buzzer":0|1,"led":"green|amber|red|off","cooler":0|1,"override":bool}
 *
 *  Telemetry payload example:
 *    {"node_id":"esp32-01","shelf_id":"A","seq":1532,"ts":1792512884000,
 *     "probes":{"rear_left":25.12,"rear_center":25.31,"rear_right":25.44},
 *     "dht":{"t":25.9,"rh":61.2},"door":0,"cooler":1,"rssi":-58,"uptime":1532}
 *
 *  Libraries (Arduino Library Manager):
 *    OneWire (Paul Stoffregen)            >= 2.3.8
 *    DallasTemperature (Miles Burton)     >= 3.11
 *    DHT sensor library (Adafruit)        >= 1.4.6   (+ Adafruit Unified Sensor)
 *    PubSubClient (Nick O'Leary)          >= 2.8
 *    ArduinoJson (Benoit Blanchon)        >= 7.0
 *
 *  Wiring (ESP32 defaults – change in CONFIG below):
 *    DS18B20 x6 data (yellow) -> GPIO4, ONE shared bus, 4.7 kΩ pull-up to 3V3
 *    DS18B20 red -> 3V3, black -> GND   (do NOT use parasite power with 6 probes)
 *    DHT22 shelf A data -> GPIO16, shelf B data -> GPIO17 (10 kΩ pull-up if bare sensor)
 *    MC-38 reed: one lead -> GPIO18, other lead -> GND  (shelf B door: GPIO19 or share GPIO18)
 *    Buzzer (active, via NPN/2N2222) -> GPIO25
 *    Status LED: RED -> GPIO26, GREEN -> GPIO27 (220 Ω each). Amber = red + green.
 *    Peltier #1: GPIO23 -> logic-level MOSFET gate (AOD4184 / D4184 module), 12 V PSU, common GND.
 *      Hot-side fan wired straight to 12 V (always on) – never run the Peltier without it.
 * ============================================================================
 */

#include <Arduino.h>
#if defined(ESP32)
  #include <WiFi.h>
#elif defined(ESP8266)
  #include <ESP8266WiFi.h>
#else
  #error "This firmware targets ESP32 or ESP8266"
#endif
#include <time.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <DHT.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>

// ============================== CONFIG ======================================
#define FW_VERSION        "2.5.0"
static const char* WIFI_SSID     = "YOUR_WIFI_SSID";
static const char* WIFI_PASS     = "YOUR_WIFI_PASSWORD";
static const char* MQTT_HOST     = "192.168.1.50";     // Raspberry Pi IP address
static const uint16_t MQTT_PORT  = 1883;
static const char* MQTT_USER     = "";                 // leave "" for anonymous broker
static const char* MQTT_PASS     = "";
static const char* NODE_ID       = "esp32-01";
static const char* TZ_INFO       = "<+08>-8";          // Malaysia (UTC+8), POSIX TZ string

#define NUM_SHELVES        2
#define PROBES_PER_SHELF   3
static const char* SHELF_IDS[NUM_SHELVES]          = {"A", "B"};
static const char* PROBE_KEYS[PROBES_PER_SHELF]    = {"rear_left", "rear_center", "rear_right"};

#if defined(ESP32)
  #define PIN_ONEWIRE   4
  static const uint8_t PIN_DHT[NUM_SHELVES]  = {16, 17};
  static const uint8_t PIN_DOOR[NUM_SHELVES] = {18, 18};   // both shelves share one door; set {18,19} for two reeds
  #define PIN_BUZZER    25
  #define PIN_LED_RED   26
  #define PIN_LED_GREEN 27
  #define PIN_COOLER    23   // Peltier #1 via logic-level MOSFET (HIGH = cooling); fans wired to 12 V directly
#else  // NodeMCU ESP8266
  #define PIN_ONEWIRE   D2   // GPIO4
  static const uint8_t PIN_DHT[NUM_SHELVES]  = {D5, D6};
  static const uint8_t PIN_DOOR[NUM_SHELVES] = {D7, D7};
  #define PIN_BUZZER    D1
  #define PIN_LED_RED   D8   // needs to be LOW at boot – LED to GND is fine
  #define PIN_LED_GREEN D0
  #define PIN_COOLER    -1   // no safe spare pin on NodeMCU – thermostat disabled
#endif

// Map physical probes to positions. Run once with all-zero addresses: the
// serial monitor prints every discovered ROM code – paste them here in the
// order [shelf][rear_left, rear_center, rear_right]. All-zero = auto order.
static DeviceAddress PROBE_ADDR[NUM_SHELVES][PROBES_PER_SHELF] = {
  { {0}, {0}, {0} },   // shelf A
  { {0}, {0}, {0} },   // shelf B
};

static const uint32_t PUBLISH_MS        = 1000;  // 1 Hz telemetry
static const uint32_t DHT_PERIOD_MS     = 2100;  // DHT22 needs >= 2 s between reads
static const uint32_t DEBOUNCE_MS       = 50;
static const uint32_t OFFLINE_FALLBACK_MS = 30000; // local alarm logic after 30 s without broker
static const float    LOCAL_CRIT_TEMP   = 32.0;  // used only in offline fallback mode
static const uint32_t LOCAL_DOOR_ALARM_MS = 120000;
// Thermostat for the cooling unit (matches the "prototype" profile setpoints in settings.py)
static const float    COOLER_ON_C       = 26.5;  // cut in above this mean probe temperature
static const float    COOLER_OFF_C      = 24.5;  // cut out below this
static const uint32_t COOLER_MIN_SWITCH_MS = 30000; // minimum ON/OFF time – limits Peltier thermal cycling
#define BUZZER_ACTIVE_HIGH true
// ============================================================================

OneWire oneWire(PIN_ONEWIRE);
DallasTemperature probes(&oneWire);
DHT* dht[NUM_SHELVES];
WiFiClient wifiClient;
PubSubClient mqtt(wifiClient);

char topicTelemetry[] = "coldchain/telemetry";
char topicStatus[64];
char topicCommand[64];

struct ShelfData {
  float probeC[PROBES_PER_SHELF];
  float dhtT = NAN, dhtRH = NAN;
  bool  doorOpen = false;
  bool  doorRaw = false;
  uint32_t doorChangedMs = 0;
  uint32_t doorOpenSinceMs = 0;
};
ShelfData shelf[NUM_SHELVES];

bool     addrValid[NUM_SHELVES][PROBES_PER_SHELF];
uint32_t seq = 0;
uint32_t lastPublish = 0, lastDht = 0, lastMqttTry = 0, lastWifiTry = 0, mqttLostSince = 0;
bool     conversionPending = false;

// actuator state
bool     cmdBuzzer = false;
String   cmdLed = "off";
bool     manualOverride = false;
bool     localAlarm = false;
bool     coolerOn = false;              // reported as "cooler" in telemetry
bool     coolerForced = false;          // manual ON/OFF from the API (needs override)
bool     coolerForcedState = false;
uint32_t coolerChangedMs = 0;

// ------------------------------------------------------------ utilities -----
static bool addrIsZero(const DeviceAddress a) {
  for (uint8_t i = 0; i < 8; i++) if (a[i]) return false;
  return true;
}

static void printAddr(const DeviceAddress a) {
  for (uint8_t i = 0; i < 8; i++) { if (a[i] < 16) Serial.print('0'); Serial.print(a[i], HEX); if (i < 7) Serial.print(':'); }
}

static void setLed(const String& c) {
  digitalWrite(PIN_LED_RED,   (c == "red" || c == "amber") ? HIGH : LOW);
  digitalWrite(PIN_LED_GREEN, (c == "green" || c == "amber") ? HIGH : LOW);
}

static void setBuzzerPin(bool on) {
  digitalWrite(PIN_BUZZER, (on == BUZZER_ACTIVE_HIGH) ? HIGH : LOW);
}

static uint64_t epochMs() {
  time_t now = time(nullptr);
  if (now < 1700000000) return 0;            // NTP not synced yet
  return (uint64_t)now * 1000ULL + (millis() % 1000);
}

// ---------------------------------------------------------- probe setup -----
static void setupProbes() {
  probes.begin();
  probes.setWaitForConversion(false);        // non-blocking conversions
  uint8_t found = probes.getDeviceCount();
  Serial.printf("[ds18b20] %u probe(s) on GPIO%d\n", found, PIN_ONEWIRE);

  DeviceAddress discovered[NUM_SHELVES * PROBES_PER_SHELF];
  uint8_t n = 0;
  for (uint8_t i = 0; i < found && n < NUM_SHELVES * PROBES_PER_SHELF; i++) {
    if (probes.getAddress(discovered[n], i)) {
      Serial.printf("  #%u  ", n); printAddr(discovered[n]); Serial.println();
      probes.setResolution(discovered[n], 12);
      n++;
    }
  }
  // auto-assign any all-zero slots in discovery order
  uint8_t next = 0;
  for (uint8_t s = 0; s < NUM_SHELVES; s++) {
    for (uint8_t p = 0; p < PROBES_PER_SHELF; p++) {
      if (addrIsZero(PROBE_ADDR[s][p]) && next < n) {
        memcpy(PROBE_ADDR[s][p], discovered[next++], 8);
      }
      addrValid[s][p] = !addrIsZero(PROBE_ADDR[s][p]);
      if (addrValid[s][p]) probes.setResolution(PROBE_ADDR[s][p], 12);
      Serial.printf("  shelf %s %-11s -> ", SHELF_IDS[s], PROBE_KEYS[p]);
      if (addrValid[s][p]) printAddr(PROBE_ADDR[s][p]); else Serial.print("MISSING");
      Serial.println();
      shelf[s].probeC[p] = DEVICE_DISCONNECTED_C;
    }
  }
}

// ---------------------------------------------------------------- Wi-Fi -----
static void ensureWifi() {
  if (WiFi.status() == WL_CONNECTED) return;
  if (millis() - lastWifiTry < 10000 && lastWifiTry != 0) return;
  lastWifiTry = millis();
  Serial.printf("[wifi] connecting to %s …\n", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
}

// ----------------------------------------------------------------- MQTT -----
static void onCommand(char* topic, byte* payload, unsigned int len) {
  JsonDocument doc;
  if (deserializeJson(doc, payload, len)) { Serial.println("[mqtt] bad command JSON"); return; }
  const char* source = doc["source"] | "unknown";
  bool fromApi = strncmp(source, "api", 3) == 0;

  if (fromApi && doc["override"].is<bool>()) manualOverride = doc["override"].as<bool>();
  if (!fromApi && manualOverride) { Serial.println("[cmd] auto command ignored (manual override)"); return; }

  if (doc["buzzer"].is<int>()) cmdBuzzer = doc["buzzer"].as<int>() != 0;
  if (doc["led"].is<const char*>()) { cmdLed = doc["led"].as<const char*>(); setLed(cmdLed); }
  if (fromApi && doc["cooler"].is<int>()) { coolerForced = true; coolerForcedState = doc["cooler"].as<int>() != 0; }
  if (fromApi && doc["override"].is<bool>() && !doc["override"].as<bool>()) coolerForced = false;  // back to thermostat
  Serial.printf("[cmd] led=%s buzzer=%d override=%d source=%s\n", cmdLed.c_str(), cmdBuzzer, manualOverride, source);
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
  if (!ok) { Serial.printf("[mqtt] connect failed rc=%d\n", mqtt.state()); return; }

  char buf[160];
  snprintf(buf, sizeof(buf), "{\"state\":\"online\",\"ip\":\"%s\",\"fw\":\"%s\",\"shelves\":%d}",
           WiFi.localIP().toString().c_str(), FW_VERSION, NUM_SHELVES);
  mqtt.publish(topicStatus, buf, true);
  mqtt.subscribe(topicCommand, 1);
  mqttLostSince = 0;
  Serial.printf("[mqtt] connected to %s:%u as %s\n", MQTT_HOST, MQTT_PORT, clientId.c_str());
}

// -------------------------------------------------------------- sensors -----
static void readDoors() {
  uint32_t now = millis();
  for (uint8_t s = 0; s < NUM_SHELVES; s++) {
    bool raw = digitalRead(PIN_DOOR[s]) == HIGH;        // HIGH = magnet away = OPEN
    if (raw != shelf[s].doorRaw) { shelf[s].doorRaw = raw; shelf[s].doorChangedMs = now; }
    if (now - shelf[s].doorChangedMs >= DEBOUNCE_MS && shelf[s].doorOpen != raw) {
      shelf[s].doorOpen = raw;
      shelf[s].doorOpenSinceMs = raw ? now : 0;
      Serial.printf("[door] shelf %s %s\n", SHELF_IDS[s], raw ? "OPEN" : "closed");
    }
  }
}

static void readDht() {
  for (uint8_t s = 0; s < NUM_SHELVES; s++) {
    float t = dht[s]->readTemperature();
    float h = dht[s]->readHumidity();
    shelf[s].dhtT = t;            // NaN on failure -> published as null
    shelf[s].dhtRH = h;
  }
}

static void collectProbes() {
  for (uint8_t s = 0; s < NUM_SHELVES; s++)
    for (uint8_t p = 0; p < PROBES_PER_SHELF; p++)
      shelf[s].probeC[p] = addrValid[s][p] ? probes.getTempC(PROBE_ADDR[s][p]) : DEVICE_DISCONNECTED_C;
}

static float round2(float v) { return roundf(v * 100.0f) / 100.0f; }

// ------------------------------------------------------------- thermostat ---
// Hysteresis control on the mean of all valid DS18B20 probes (one cooling unit serves the shared box).
// Runs locally so cooling continues even when Wi-Fi or the edge gateway is down.
static void updateCooler() {
  if (PIN_COOLER < 0) return;
  bool want = coolerOn;
  if (coolerForced) {
    want = coolerForcedState;
  } else {
    float sum = 0; uint8_t n = 0;
    for (uint8_t s = 0; s < NUM_SHELVES; s++)
      for (uint8_t p = 0; p < PROBES_PER_SHELF; p++) {
        float t = shelf[s].probeC[p];
        if (t != DEVICE_DISCONNECTED_C && t != 85.0f && t > -50.0f) { sum += t; n++; }
      }
    if (n == 0) return;                                      // no valid probe: keep the last state
    float mean = sum / n;
    if (mean >= COOLER_ON_C) want = true;
    else if (mean <= COOLER_OFF_C) want = false;
    if (want != coolerOn && millis() - coolerChangedMs < COOLER_MIN_SWITCH_MS) return;
  }
  if (want != coolerOn) {
    coolerOn = want;
    coolerChangedMs = millis();
    digitalWrite(PIN_COOLER, coolerOn ? HIGH : LOW);
    Serial.printf("[cooler] %s%s\n", coolerOn ? "ON" : "off", coolerForced ? " (manual)" : "");
  }
}

static void publishShelf(uint8_t s) {
  JsonDocument doc;
  doc["node_id"]  = NODE_ID;
  doc["shelf_id"] = SHELF_IDS[s];
  doc["seq"]      = ++seq;
  doc["ts"]       = epochMs();
  JsonObject pr = doc["probes"].to<JsonObject>();
  for (uint8_t p = 0; p < PROBES_PER_SHELF; p++) pr[PROBE_KEYS[p]] = round2(shelf[s].probeC[p]);  // -127 = fault
  JsonObject d = doc["dht"].to<JsonObject>();
  if (isnan(shelf[s].dhtT))  d["t"]  = nullptr; else d["t"]  = round2(shelf[s].dhtT);
  if (isnan(shelf[s].dhtRH)) d["rh"] = nullptr; else d["rh"] = round2(shelf[s].dhtRH);
  doc["door"]   = shelf[s].doorOpen ? 1 : 0;
  if (PIN_COOLER >= 0) doc["cooler"] = coolerOn ? 1 : 0;
  doc["rssi"]   = WiFi.RSSI();
  doc["uptime"] = millis() / 1000;

  char buf[384];
  size_t n = serializeJson(doc, buf, sizeof(buf));
  if (!mqtt.publish(topicTelemetry, (const uint8_t*)buf, n, false)) Serial.println("[mqtt] publish failed");
}

// ------------------------------------------------------ local fallback ------
// If the edge gateway is unreachable the node still protects the stock:
// buzzer sounds on a local over-temperature or a door held open too long.
static void evaluateLocalAlarm() {
  if (mqtt.connected()) { mqttLostSince = 0; localAlarm = false; return; }
  if (mqttLostSince == 0) mqttLostSince = millis();
  if (millis() - mqttLostSince < OFFLINE_FALLBACK_MS) return;
  bool alarm = false;
  for (uint8_t s = 0; s < NUM_SHELVES; s++) {
    for (uint8_t p = 0; p < PROBES_PER_SHELF; p++) {
      float t = shelf[s].probeC[p];
      if (t != DEVICE_DISCONNECTED_C && t >= LOCAL_CRIT_TEMP) alarm = true;
    }
    if (shelf[s].doorOpen && millis() - shelf[s].doorOpenSinceMs > LOCAL_DOOR_ALARM_MS) alarm = true;
  }
  if (alarm != localAlarm) { localAlarm = alarm; Serial.printf("[local] fallback alarm %s\n", alarm ? "ON" : "off"); }
  setLed(alarm ? "red" : "amber");               // amber = running without gateway
}

static void driveBuzzer() {
  bool want = cmdBuzzer || localAlarm;
  // 400 ms on / 400 ms off pattern, non-blocking
  setBuzzerPin(want && ((millis() / 400) % 2 == 0));
}

// ---------------------------------------------------------------- setup -----
void setup() {
  Serial.begin(115200);
  delay(200);
  Serial.printf("\n=== Cold-Chain Twin node %s fw %s ===\n", NODE_ID, FW_VERSION);

  pinMode(PIN_BUZZER, OUTPUT);   setBuzzerPin(false);
  if (PIN_COOLER >= 0) { pinMode(PIN_COOLER, OUTPUT); digitalWrite(PIN_COOLER, LOW); }
  pinMode(PIN_LED_RED, OUTPUT);  pinMode(PIN_LED_GREEN, OUTPUT);
  setLed("amber");               // amber until connected to the edge
  for (uint8_t s = 0; s < NUM_SHELVES; s++) {
    pinMode(PIN_DOOR[s], INPUT_PULLUP);
    shelf[s].doorRaw = shelf[s].doorOpen = digitalRead(PIN_DOOR[s]) == HIGH;
    dht[s] = new DHT(PIN_DHT[s], DHT22);
    dht[s]->begin();
  }
  setupProbes();

  snprintf(topicStatus,  sizeof(topicStatus),  "coldchain/status/%s",  NODE_ID);
  snprintf(topicCommand, sizeof(topicCommand), "coldchain/command/%s", NODE_ID);
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setCallback(onCommand);
  mqtt.setBufferSize(512);       // default 256 B is too small for the telemetry JSON
  mqtt.setKeepAlive(15);

#if defined(ESP32)
  WiFi.setSleep(false);          // lower latency, stable MQTT
  configTzTime(TZ_INFO, "pool.ntp.org", "time.google.com");
#else
  configTime(TZ_INFO, "pool.ntp.org", "time.google.com");
#endif
  randomSeed(micros());
  ensureWifi();

  probes.requestTemperatures();  // first conversion (750 ms at 12-bit)
  conversionPending = true;
  lastPublish = millis();
}

// ----------------------------------------------------------------- loop -----
void loop() {
  ensureWifi();
  ensureMqtt();
  mqtt.loop();
  readDoors();

  uint32_t now = millis();
  if (now - lastDht >= DHT_PERIOD_MS) { lastDht = now; readDht(); }

  if (now - lastPublish >= PUBLISH_MS) {
    lastPublish += PUBLISH_MS;
    if (now - lastPublish > PUBLISH_MS) lastPublish = now;     // resync after a stall
    if (conversionPending) collectProbes();                   // conversion started ~1 s ago (>750 ms)
    probes.requestTemperatures();                             // start next conversion, non-blocking
    conversionPending = true;
    updateCooler();

    if (mqtt.connected()) {
      for (uint8_t s = 0; s < NUM_SHELVES; s++) publishShelf(s);
    } else {
      Serial.printf("[offline] A: %.2f %.2f %.2f | %.1f°C %.0f%% door=%d\n",
                    shelf[0].probeC[0], shelf[0].probeC[1], shelf[0].probeC[2],
                    shelf[0].dhtT, shelf[0].dhtRH, shelf[0].doorOpen);
    }
    evaluateLocalAlarm();
  }
  driveBuzzer();
  delay(2);
}
