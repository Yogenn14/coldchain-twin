// Copy to secrets.h (same folder) and fill in. secrets.h is git-ignored – never commit it.
#pragma once
#define SECRET_WIFI_SSID  "YOUR_WIFI_SSID"      // 2.4 GHz network (ESP8266 has no 5 GHz)
#define SECRET_WIFI_PASS  "YOUR_WIFI_PASSWORD"
#define SECRET_MQTT_HOST  "192.168.0.20"        // IP of the PC / Pi running Mosquitto (ipconfig)
// #define SECRET_MQTT_USER "user"              // only if the broker requires a login
// #define SECRET_MQTT_PASS "pass"
