#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <DHT.h>
#include "secrets.h"

// ======================================================
// GALPADI
// FULL SENSOR + MQTT + RELAY CONTROL
// + IDENTITAS ALAT (ID unik per ESP32)
// ======================================================


// ======================================================
// 1. WIFI
// ======================================================

const char* WIFI_SSID     = GALPADI_WIFI_SSID;
const char* WIFI_PASSWORD = GALPADI_WIFI_PASSWORD;


// ======================================================
// 2. EMQX CLOUD
// ======================================================

const char* MQTT_HOST     = GALPADI_MQTT_HOST;
const uint16_t MQTT_PORT  = 8883;
const char* MQTT_USERNAME = GALPADI_MQTT_USERNAME;
const char* MQTT_PASSWORD = GALPADI_MQTT_PASSWORD;


// ======================================================
// 3. IDENTITAS ALAT
// ======================================================

const char* DEVICE_ID_MANUAL = "";

String deviceId;
String clientId;
String topicTelemetry;
String topicControl;
String topicStatus;
String topicAck;
String topicAlert;
String lwtPayload;

void setupIdentity() {
  if (strlen(DEVICE_ID_MANUAL) > 0) {
    deviceId = DEVICE_ID_MANUAL;
  }
  else {
    uint64_t mac = ESP.getEfuseMac();
    char suffix[7];
    snprintf(
      suffix,
      sizeof(suffix),
      "%02X%02X%02X",
      (uint8_t)(mac >> 24),
      (uint8_t)(mac >> 32),
      (uint8_t)(mac >> 40)
    );
    deviceId = String("GALPADI-") + suffix;
  }

  clientId = String("ESP32-") + deviceId;
  String base = String("galpadi/") + deviceId;

  topicTelemetry = base + "/telemetry";
  topicControl   = base + "/control";
  topicStatus    = base + "/status";
  topicAck       = base + "/ack";
  topicAlert     = base + "/alert";

  lwtPayload = String("{\"device_id\":\"") + deviceId + "\",\"status\":\"offline\"}";
}

void printIdentity() {
  Serial.println();
  Serial.println("================================");
  Serial.print  ("ID PERANGKAT : ");
  Serial.println(deviceId);
  Serial.println("(isi ID ini di halaman web)");
  Serial.print  ("Client ID    : ");
  Serial.println(clientId);
  Serial.print  ("Topic        : ");
  Serial.println(String("galpadi/") + deviceId + "/#");
  Serial.println("================================");
}


// ======================================================
// 4. PIN SENSOR
// ======================================================

#define SOIL_PIN  34
#define TDS_PIN   33
#define PH_PIN    35
#define FLOW_PIN  32
#define DHT_PIN    5

#define DHTTYPE DHT11
DHT dht(DHT_PIN, DHTTYPE);


// ======================================================
// 5. PIN RELAY FINAL GALPADI
// ======================================================

#define CH1 13   // Pompa Air
#define CH2 19   // Pompa Nutrisi
#define CH3 14   // Solenoid Air
#define CH4 27   // Solenoid Nutrisi
#define CH5 26   // Solenoid Zona A
#define CH6 25   // Solenoid Zona B

// PEMISAHAN POLARITAS
// Pompa menggunakan Modul Relay (Active Low)
// Solenoid menggunakan Modul MOSFET/Driver lain (Active High)
constexpr bool POMPA_ACTIVE_LOW    = true;  
constexpr bool SOLENOID_ACTIVE_LOW = false; 

const uint8_t POMPA_ON  = POMPA_ACTIVE_LOW ? LOW  : HIGH;
const uint8_t POMPA_OFF = POMPA_ACTIVE_LOW ? HIGH : LOW;

const uint8_t SOLENOID_ON  = SOLENOID_ACTIVE_LOW ? LOW  : HIGH;
const uint8_t SOLENOID_OFF = SOLENOID_ACTIVE_LOW ? HIGH : LOW;


// ======================================================
// 6. OBJECT MQTT
// ======================================================

WiFiClientSecure secureClient;
PubSubClient mqttClient(secureClient);


// ======================================================
// 7. VARIABEL SENSOR
// ======================================================

int soilRaw = 0;
int tdsRaw  = 0;
int phRaw   = 0;
float soilPercent = 0;
float temperature = NAN;
float humidity    = NAN;


// ======================================================
// 8. KALIBRASI SOIL MOISTURE
// ======================================================

const int SOIL_KERING = 3300;
const int SOIL_BASAH  = 1300;


// ======================================================
// 9. KALIBRASI pH - FILTER + DUA TITIK
// ======================================================

const float PH_CAL_VOLTAGE_PH7_MV = 1660.0f;
const float PH_CAL_VOLTAGE_PH4_MV = 2170.0f;
const float PH_CAL_OFFSET = 0.00f;

const uint8_t PH_SAMPLE_COUNT = 21;
const uint8_t PH_TRIM_COUNT   = 5;   

float phtegangan = 0;  
float nilaiPH    = NAN;
bool  phValid    = false;

float bacaPHMilliVoltTerfilter() {
  uint32_t samples[PH_SAMPLE_COUNT];
  for (uint8_t i = 0; i < PH_SAMPLE_COUNT; i++) {
    samples[i] = analogReadMilliVolts(PH_PIN);
    delay(5);
  }

  for (uint8_t i = 1; i < PH_SAMPLE_COUNT; i++) {
    uint32_t key = samples[i];
    int j = i - 1;
    while (j >= 0 && samples[j] > key) {
      samples[j + 1] = samples[j];
      j--;
    }
    samples[j + 1] = key;
  }

  uint64_t sum = 0;
  uint8_t count = 0;
  for (uint8_t i = PH_TRIM_COUNT; i < PH_SAMPLE_COUNT - PH_TRIM_COUNT; i++) {
    sum += samples[i];
    count++;
  }

  return count ? (float)sum / (float)count : NAN;
}

float hitungPHdariMilliVolt(float mv) {
  if (!isfinite(mv) || mv < 50.0f || mv > 3250.0f) return NAN;
  const float deltaMv = PH_CAL_VOLTAGE_PH4_MV - PH_CAL_VOLTAGE_PH7_MV;
  if (fabs(deltaMv) < 50.0f) return NAN; 

  const float slope = (4.0f - 7.0f) / deltaMv;
  float ph = 7.0f + ((mv - PH_CAL_VOLTAGE_PH7_MV) * slope) + PH_CAL_OFFSET;

  if (!isfinite(ph) || ph < 0.0f || ph > 14.0f) return NAN;
  return ph;
}


// ======================================================
// 10. KALIBRASI TDS
// ======================================================

float suhuAir = 25.0;
float tdstegangan        = 0;
float faktorKompensasi   = 0;
float teganganKompensasi = 0;
float nilaiTDS           = 0;


// ======================================================
// 11. FLOW SENSOR
// ======================================================

float faktorKalibrasi = 7.5;   
float debitAir      = 0.0;     
float totalVolume   = 0.0;     
float flowFrequency = 0.0;     

volatile unsigned long flowPulse = 0;
unsigned long pulses = 0;


// ======================================================
// 12. TIMER
// ======================================================

unsigned long lastSensorRead = 0;
unsigned long lastTelemetry  = 0;
const unsigned long SENSOR_INTERVAL    = 2000;  
const unsigned long TELEMETRY_INTERVAL = 5000;  


// ======================================================
// 13. STATUS AKTUATOR
// ======================================================

String activeAction = "none";
String activeZone   = "none";
String controlMode  = "manual";
String automaticZone = "A";

float autoSoilMin = 30.0;
float autoSoilMax = 80.0;
float autoPhMin   = 5.5;
float autoPhMax   = 6.5;
float autoTdsMin  = 500.0;
float autoTdsMax  = 1000.0;
float autoFlowMin = 0.5;
float autoFlowMax = 2.0;
float autoTempMin = 20.0;
float autoTempMax = 35.0;
float autoHumMin  = 50.0;
float autoHumMax  = 90.0;


// ======================================================
// 14. INTERRUPT FLOW
// ======================================================

void IRAM_ATTR flowISR() {
  flowPulse++;
}


// ======================================================
// 15. STARTUP FAIL-SAFE
// ======================================================

void siapkanRelayStartupOFF() {
  // Matikan Pompa dengan logika Pompa
  const int pompaPins[] = { CH1, CH2 };
  for (int i = 0; i < 2; i++) {
    digitalWrite(pompaPins[i], POMPA_OFF);
    pinMode(pompaPins[i], POMPA_ACTIVE_LOW ? INPUT_PULLUP : INPUT_PULLDOWN);
    digitalWrite(pompaPins[i], POMPA_OFF);
    pinMode(pompaPins[i], OUTPUT);
    digitalWrite(pompaPins[i], POMPA_OFF);
  }

  // Matikan Solenoid dengan logika Solenoid
  const int solenoidPins[] = { CH3, CH4, CH5, CH6 };
  for (int i = 0; i < 4; i++) {
    digitalWrite(solenoidPins[i], SOLENOID_OFF);
    pinMode(solenoidPins[i], SOLENOID_ACTIVE_LOW ? INPUT_PULLUP : INPUT_PULLDOWN);
    digitalWrite(solenoidPins[i], SOLENOID_OFF);
    pinMode(solenoidPins[i], OUTPUT);
    digitalWrite(solenoidPins[i], SOLENOID_OFF);
  }

  activeAction = "none";
  activeZone = "none";
  controlMode = "manual";
  automaticZone = "A";
}


// ======================================================
// 16. MATIKAN SEMUA RELAY
// ======================================================

void semuaRelayOFF() {
  digitalWrite(CH1, POMPA_OFF);
  digitalWrite(CH2, POMPA_OFF);

  delay(250);

  digitalWrite(CH3, SOLENOID_OFF);
  digitalWrite(CH4, SOLENOID_OFF);
  digitalWrite(CH5, SOLENOID_OFF);
  digitalWrite(CH6, SOLENOID_OFF);

  activeAction = "none";
  activeZone   = "none";
}


// ======================================================
// 16. PUBLISH STATUS AKTUATOR
// ======================================================

void publishStatus() {
  StaticJsonDocument<512> doc;

  doc["device_id"] = deviceId;
  doc["status"]    = "online";
  doc["action"]    = activeAction;
  doc["zone"]      = activeZone;
  doc["mode"]      = controlMode;
  doc["auto_zone"] = automaticZone;

  doc["pump_water"]    = digitalRead(CH1) == POMPA_ON;
  doc["pump_nutrient"] = digitalRead(CH2) == POMPA_ON;
  doc["sv_water"]      = digitalRead(CH3) == SOLENOID_ON;
  doc["sv_nutrient"]   = digitalRead(CH4) == SOLENOID_ON;
  doc["zone_a"]        = digitalRead(CH5) == SOLENOID_ON;
  doc["zone_b"]        = digitalRead(CH6) == SOLENOID_ON;

  char json[512];
  serializeJson(doc, json, sizeof(json));
  mqttClient.publish(topicStatus.c_str(), json, true);
}


// ======================================================
// 17. PUBLISH ACK
// ======================================================

void publishAck(const char* action, const char* zone, const char* state, const char* result) {
  StaticJsonDocument<256> doc;
  doc["device_id"] = deviceId;
  doc["action"]    = action;
  doc["zone"]      = zone;
  doc["state"]     = state;
  doc["result"]    = result;

  char json[256];
  serializeJson(doc, json, sizeof(json));
  mqttClient.publish(topicAck.c_str(), json);

  Serial.print("ACK: ");
  Serial.println(json);
}


// ======================================================
// 18. PUBLISH ALERT
// ======================================================

void publishAlert(const char* message) {
  StaticJsonDocument<192> doc;
  doc["device_id"] = deviceId;
  doc["message"]   = message;

  char json[192];
  serializeJson(doc, json, sizeof(json));
  mqttClient.publish(topicAlert.c_str(), json);
}


// ======================================================
// 19. AIR / NUTRISI -> ZONA
// ======================================================

void jalankan(const char* action, const char* zone) {
  bool air = strcmp(action, "water") == 0;

  int jalur = air ? CH3 : CH4;
  int pompa = air ? CH1 : CH2;

  semuaRelayOFF();

  // 1. Buka jalur sumber (Solenoid = SOLENOID_ON)
  digitalWrite(jalur, SOLENOID_ON);

  // 2. Buka zona
  if (strcmp(zone, "A") == 0 || strcmp(zone, "ALL") == 0)
    digitalWrite(CH5, SOLENOID_ON);

  if (strcmp(zone, "B") == 0 || strcmp(zone, "ALL") == 0)
    digitalWrite(CH6, SOLENOID_ON);

  delay(300);

  // 3. Baru pompa ON (Pompa = POMPA_ON)
  digitalWrite(pompa, POMPA_ON);

  activeAction = action;
  activeZone   = zone;

  publishStatus();

  Serial.print(air ? "AIR" : "NUTRISI");
  Serial.print(" -> ZONA ");
  Serial.print(zone);
  Serial.println(" = ON");
}


// ======================================================
// 20. LOGIKA AUTOMATIC MODE
// ======================================================

void prosesAutomaticMode() {
  if (controlMode != "auto") {
    return;
  }

  if (automaticZone == "B") {
    semuaRelayOFF();
    controlMode = "manual";
    publishStatus();
    publishAlert("auto_zone_b_disabled_no_sensor");
    return;
  }

  const char* zone = "A";
  const bool phSafe = phValid && nilaiPH >= autoPhMin && nilaiPH <= autoPhMax;
  
  if (!phSafe && activeAction == "nutrient") {
    semuaRelayOFF();
    publishStatus();
    publishAlert("auto_ph_out_of_range_nutrient_blocked");
    return;
  }

  static unsigned long pumpStartMs = 0;
  static bool wasPumping = false;
  bool pumping = activeAction == "water" || activeAction == "nutrient";
  
  if (pumping && !wasPumping) pumpStartMs = millis();
  wasPumping = pumping;
  if (pumping && millis() - pumpStartMs > 8000UL &&
      (debitAir < autoFlowMin || debitAir > autoFlowMax)) {
    semuaRelayOFF();
    wasPumping = false;
    publishStatus();
    publishAlert("auto_flow_out_of_range_all_pumps_off");
    return;
  }

  if (activeAction == "water") {
    if (soilPercent >= autoSoilMax) {
      semuaRelayOFF();
      publishStatus();
      Serial.println("AUTO: Soil mencapai batas maksimum -> irigasi OFF");
    }
    return;
  }

  if (activeAction == "nutrient") {
    if (nilaiTDS >= autoTdsMax) {
      semuaRelayOFF();
      publishStatus();
      Serial.println("AUTO: TDS mencapai batas maksimum -> nutrisi OFF");
    }
    return;
  }

  if (soilPercent < autoSoilMin) {
    jalankan("water", zone);
    Serial.println("AUTO: Soil di bawah minimum -> irigasi ON");
    return;
  }

  if (nilaiTDS < autoTdsMin && phSafe) {
    jalankan("nutrient", zone);
    Serial.println("AUTO: TDS di bawah minimum -> nutrisi ON");
    return;
  }

  static unsigned long lastEnvironmentAlert = 0;
  static bool firstEnvironmentAlert = true;
  if (firstEnvironmentAlert || millis() - lastEnvironmentAlert >= 900000UL) {
    const char* warning = nullptr;
    if (temperature < autoTempMin || temperature > autoTempMax)
      warning = "auto_temperature_out_of_range";
    else if (humidity < autoHumMin || humidity > autoHumMax)
      warning = "auto_humidity_out_of_range";
    else if (!phSafe)
      warning = "auto_ph_out_of_range";
    else if (soilPercent > autoSoilMax)
      warning = "auto_soil_too_wet";
    else if (nilaiTDS > autoTdsMax)
      warning = "auto_tds_too_high";
    
    if (warning) {
      publishAlert(warning);
      firstEnvironmentAlert = false;
      lastEnvironmentAlert = millis();
    }
  }
}


// ======================================================
// 21. MQTT CALLBACK
// ======================================================

void mqttCallback(char* topic, byte* payload, unsigned int length) {
  if (String(topic) != topicControl) return;

  Serial.println();
  Serial.println("========== MQTT CONTROL ==========");

  StaticJsonDocument<768> doc;
  DeserializationError error = deserializeJson(doc, payload, length);

  if (error) {
    Serial.print("JSON ERROR: ");
    Serial.println(error.c_str());
    publishAlert("invalid_json");
    return;
  }

  const char* mode   = doc["mode"]   | "manual";
  const char* zone   = doc["zone"]   | "ALL";
  const char* action = doc["action"] | "";
  const char* state  = doc["state"]  | "";

  Serial.print("Mode   : "); Serial.println(mode);
  Serial.print("Zone   : "); Serial.println(zone);
  Serial.print("Action : "); Serial.println(action);
  Serial.print("State  : "); Serial.println(state);

  if (strcmp(mode, "config") == 0) {
    JsonObject cfg = doc["config"].as<JsonObject>();
    if (cfg.isNull()) {
      publishAck("config", zone, "", "invalid_config");
      return;
    }

    autoSoilMin = cfg["soil"][0] | autoSoilMin;
    autoSoilMax = cfg["soil"][1] | autoSoilMax;
    autoPhMin   = cfg["ph"][0]   | autoPhMin;
    autoPhMax   = cfg["ph"][1]   | autoPhMax;
    autoTdsMin  = cfg["tds"][0]  | autoTdsMin;
    autoTdsMax  = cfg["tds"][1]  | autoTdsMax;
    autoFlowMin = cfg["flow"][0] | autoFlowMin;
    autoFlowMax = cfg["flow"][1] | autoFlowMax;
    autoTempMin = cfg["temp"][0] | autoTempMin;
    autoTempMax = cfg["temp"][1] | autoTempMax;
    autoHumMin  = cfg["rh"][0]   | autoHumMin;
    autoHumMax  = cfg["rh"][1]   | autoHumMax;

    const char* cfgZone = cfg["zone"] | zone;
    if (strcmp(cfgZone, "B") != 0 && (strcmp(cfgZone, "A") == 0 || strcmp(cfgZone, "ALL") == 0)) {
      automaticZone = cfgZone;
    }

    publishAck("config", automaticZone.c_str(), "", "success");
    publishStatus();
    Serial.println("Parameter automatic diperbarui");
    return;
  }

  if (strcmp(mode, "auto") == 0) {
    if (strcmp(zone, "B") == 0) {
      controlMode = "manual";
      automaticZone = "A";
      semuaRelayOFF();
      publishStatus();
      publishAck("mode", zone, "AUTO", "zone_b_no_sensor");
      publishAlert("automatic_mode_zone_b_disabled");
      return;
    }
    if (strcmp(zone, "A") != 0 && strcmp(zone, "ALL") != 0) {
      publishAck("mode", zone, "AUTO", "invalid_zone");
      return;
    }

    semuaRelayOFF();
    automaticZone = zone;
    controlMode = "auto";
    publishStatus();
    publishAck("mode", zone, "AUTO", "success");
    Serial.println("AUTOMATIC MODE AKTIF");
    return;
  }

  if (strcmp(mode, "manual") != 0) {
    publishAck(action, zone, state, "unsupported_mode");
    return;
  }

  if (strlen(action) == 0 && strlen(state) == 0) {
    semuaRelayOFF();
    controlMode = "manual";
    publishStatus();
    publishAck("mode", zone, "MANUAL", "success");
    return;
  }

  controlMode = "manual";

  if (strcmp(state, "OFF") == 0) {
    semuaRelayOFF();
    publishStatus();
    publishAck(action, zone, state, "success");
    Serial.println("SEMUA RELAY OFF");
    return;
  }

  if (strcmp(state, "ON") != 0) {
    publishAck(action, zone, state, "invalid_state");
    return;
  }

  if (strcmp(zone, "A") != 0 && strcmp(zone, "B") != 0 && strcmp(zone, "ALL") != 0) {
    publishAck(action, zone, state, "invalid_zone");
    return;
  }

  if (strcmp(action, "water") == 0 || strcmp(action, "nutrient") == 0) {
    jalankan(action, zone);
    publishAck(action, zone, state, "success");
    return;
  }

  publishAck(action, zone, state, "invalid_action");
}


// ======================================================
// 21. CONNECT WIFI
// ======================================================

void connectWiFi() {
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.print("Menghubungkan WiFi");
  while (WiFi.status() != WL_CONNECTED) {
    delay(500);
    Serial.print(".");
  }
  Serial.println("\nWiFi BERHASIL");
  Serial.print("IP ESP32: ");
  Serial.println(WiFi.localIP());
  Serial.print("RSSI: ");
  Serial.println(WiFi.RSSI());
}


// ======================================================
// 22. CONNECT MQTT
// ======================================================

void connectMQTT() {
  while (!mqttClient.connected()) {
    Serial.print("Menghubungkan EMQX... ");
    bool connected = mqttClient.connect(
        clientId.c_str(),
        MQTT_USERNAME,
        MQTT_PASSWORD,
        topicStatus.c_str(),
        0,
        true,
        lwtPayload.c_str()
      );

    if (connected) {
      Serial.println("BERHASIL");
      mqttClient.subscribe(topicControl.c_str());
      Serial.print("Subscribe: ");
      Serial.println(topicControl);
      publishStatus();
      printIdentity();
    }
    else {
      Serial.print("GAGAL rc=");
      Serial.println(mqttClient.state());
      semuaRelayOFF();
      delay(5000);
    }
  }
}


// ======================================================
// 23. SETUP
// ======================================================

void setup() {
  siapkanRelayStartupOFF();

  Serial.begin(115200);
  delay(300);
  Serial.println("BOOT SAFE: CH1..CH6 OFF; mode=manual");

  setupIdentity();

  Serial.println();
  Serial.println("================================");
  Serial.println("       GALPADI SYSTEM");
  Serial.println("================================");
  printIdentity();

  analogReadResolution(12);
  analogSetPinAttenuation(SOIL_PIN, ADC_11db);
  analogSetPinAttenuation(TDS_PIN,  ADC_11db);
  analogSetPinAttenuation(PH_PIN,   ADC_11db);

  pinMode(FLOW_PIN, INPUT);
  attachInterrupt(digitalPinToInterrupt(FLOW_PIN), flowISR, RISING);

  dht.begin();
  lastSensorRead = millis();
  lastTelemetry  = millis();

  connectWiFi();
  secureClient.setInsecure();

  mqttClient.setServer(MQTT_HOST, MQTT_PORT);
  mqttClient.setCallback(mqttCallback);
  mqttClient.setBufferSize(1024);

  connectMQTT();
  Serial.println("\nGALPADI SIAP");
}


// ======================================================
// 24. LOOP
// ======================================================

void loop() {
  if (WiFi.status() != WL_CONNECTED) {
    semuaRelayOFF();
    connectWiFi();
  }

  if (!mqttClient.connected()) {
    semuaRelayOFF();
    connectMQTT();
  }

  mqttClient.loop();
  unsigned long now = millis();

  if (now - lastSensorRead >= SENSOR_INTERVAL) {
    unsigned long elapsedMs = now - lastSensorRead;
    lastSensorRead = now;
    float intervalDetik = elapsedMs / 1000.0;

    soilRaw = analogRead(SOIL_PIN);
    soilPercent = (float)(SOIL_KERING - soilRaw) / (float)(SOIL_KERING - SOIL_BASAH) * 100.0;
    soilPercent = constrain(soilPercent, 0.0, 100.0);

    tdsRaw = analogRead(TDS_PIN);
    tdstegangan = (tdsRaw / 4095.0) * 3.3;
    faktorKompensasi = 1.0 + 0.02 * (suhuAir - 25.0);
    teganganKompensasi = tdstegangan / faktorKompensasi;
    nilaiTDS = (133.42 * pow(teganganKompensasi, 3)) - (255.86 * pow(teganganKompensasi, 2)) + (857.39 * teganganKompensasi);
    if (nilaiTDS < 0) nilaiTDS = 0;

    phRaw = analogRead(PH_PIN);
    float phMilliVolt = bacaPHMilliVoltTerfilter();
    phtegangan = isfinite(phMilliVolt) ? phMilliVolt / 1000.0f : NAN;
    nilaiPH = hitungPHdariMilliVolt(phMilliVolt);
    phValid = isfinite(nilaiPH);

    temperature = dht.readTemperature();
    humidity = dht.readHumidity();

    noInterrupts();
    pulses = flowPulse;
    flowPulse = 0;
    interrupts();

    if (intervalDetik > 0) flowFrequency = pulses / intervalDetik;
    else flowFrequency = 0;
    
    debitAir = flowFrequency / faktorKalibrasi;
    totalVolume += debitAir * (intervalDetik / 60.0);

    Serial.println("\n------ SENSOR GALPADI ------");
    Serial.print("ID         : "); Serial.println(deviceId);
    Serial.print("Soil       : "); Serial.print(soilPercent, 1); Serial.println(" %");
    Serial.print("TDS        : "); Serial.print(nilaiTDS, 1); Serial.println(" ppm");
    
    Serial.print("pH Voltage : ");
    if (isfinite(phtegangan)) { Serial.print(phtegangan, 3); Serial.println(" V"); }
    else Serial.println("INVALID");
    Serial.print("pH         : ");
    if (phValid) Serial.println(nilaiPH, 2);
    else Serial.println("INVALID - cek sensor/kalibrasi");

    Serial.print("Debit      : "); Serial.print(debitAir, 2); Serial.println(" L/min");
    Serial.print("Temperature: "); Serial.println(temperature);
    Serial.print("Humidity   : "); Serial.println(humidity);

    prosesAutomaticMode();
  }

  if (now - lastTelemetry >= TELEMETRY_INTERVAL) {
    lastTelemetry = now;

    StaticJsonDocument<768> doc;
    doc["device_id"]   = deviceId;
    doc["data_status"] = "LIVE_SENSOR";

    doc["soil"]  = soilPercent;
    doc["tds"]   = nilaiTDS;
    if (phValid) doc["ph"] = nilaiPH;
    else doc["ph"] = nullptr;
    doc["ph_valid"] = phValid;
    if (isfinite(phtegangan)) doc["ph_voltage"] = phtegangan;
    doc["flow"]  = debitAir;

    if (!isnan(temperature)) doc["temperature"] = temperature;
    if (!isnan(humidity)) doc["humidity"] = humidity;

    doc["soil_raw"]     = soilRaw;
    doc["tds_raw"]      = tdsRaw;
    doc["ph_raw"]       = phRaw;
    doc["flow_pulse"]   = pulses;
    doc["total_volume"] = totalVolume;

    doc["wifi_rssi"]     = WiFi.RSSI();
    doc["active_action"] = activeAction;
    doc["active_zone"]   = activeZone;
    doc["mode"]          = controlMode;
    doc["auto_zone"]     = automaticZone;
    doc["uptime_s"]      = now / 1000;

    char json[768];
    serializeJson(doc, json, sizeof(json));

    if (mqttClient.publish(topicTelemetry.c_str(), json)) {
      Serial.println("Telemetry sensor TERKIRIM");
    } else {
      Serial.println("Telemetry sensor GAGAL");
    }
  }
}
