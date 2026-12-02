/**
 * Smart Kitchen — ESP32-CAM capture & upload
 * ===========================================
 *
 * Phase 10 of the Smart Food Inventory project. The camera does NOT shoot on
 * its own: it polls the backend asking "does anyone want a photo?", and only
 * takes one after someone pressed "Capture now" in the web app. Then it POSTs
 * the JPEG and goes back to waiting. The server runs AI recognition and files
 * the photo for human review — the device itself is deliberately dumb: it
 * knows how to ask, how to take a picture and where to send it, nothing else.
 *
 * Board: AI-Thinker ESP32-CAM (OV2640)
 * Arduino IDE board: "AI Thinker ESP32-CAM"
 *
 * Wiring for flashing — we use the ESP32-CAM-MB programming shield, so there
 * is no wiring at all: the module plugs into the shield's female headers, the
 * shield's micro-USB goes to the PC (CH340 driver required), and the shield's
 * OWN buttons handle flash mode:
 *
 *   hold IO0 -> tap RST once -> release IO0   (download mode)
 *   upload from the IDE, then tap RST once    (run the sketch)
 *
 * Fallback without a shield (FT232RL USB-UART adapter):
 *
 *   FT232RL        ESP32-CAM
 *   ------------   ------------
 *   5V        ->   5V  (VIN)
 *   GND       ->   GND
 *   TX        ->   U0R (GPIO3)
 *   RX        ->   U0T (GPIO1)
 *   (3.3V mode switch on the FT232RL set to 3.3V for logic pins)
 *
 *   PLUS: jumper GPIO0 -> GND while pressing/reset for flash mode, remove it
 *   after upload or the board will boot into the bootloader forever.
 *
 * Settings (Arduino IDE > Tools):
 *   Board:            AI Thinker ESP32-CAM
 *   Partition Scheme: Huge APP (3MB No OTA)
 *   Upload Speed:     115200  (raise later if stable)
 *
 * Wi-Fi credentials and the device key are NOT in this file: they live in
 * secrets.h, which is git-ignored so they can never reach GitHub. Copy
 * secrets.example.h to secrets.h once, fill it in, then upload this sketch
 * (with the MB shield: IO0+RST to enter flash mode, RST once afterwards to run).
 *
 * Serial monitor: 115200 baud.
 */

#include "esp_camera.h"
#include "secrets.h"  // Wi-Fi SSID/password + DEVICE_KEY -- local only, git-ignored
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>

// ============================= CONFIG =======================================
// Wi-Fi SSID/password and DEVICE_KEY are in secrets.h (git-ignored), so this
// tracked file never holds a credential. Copy secrets.example.h to secrets.h
// and fill that in. Only the backend URL and the interval live here.

// Backend URL — the /api/device/upload endpoint, NOT the web page.
// Current: the backend running on the kitchen PC (same Wi-Fi as the camera).
// This IP is the PC's LAN address — it changes when the router hands out a new
// one, so check `ipconfig` (IPv4 Address) and keep this line in sync.
// "localhost" here would mean the camera itself, which has no server.
//
// Deployed: "https://<your-backend-host>/api/device/upload" — https is handled
// automatically (the sketch switches to WiFiClientSecure), but that backend
// must also have DEVICE_API_KEY and DEVICE_USER_ID set in its environment.
const char* UPLOAD_URL = "http://10.163.222.198:5000/api/device/upload";

// The "want a photo?" endpoint on the same backend. Its host and port must stay
// in sync with UPLOAD_URL -- when the PC gets a new IP, both lines change.
const char* POLL_URL = "http://10.163.222.198:5000/api/device/capture-request";

// How often the camera asks whether a photo has been requested (5 s). Nothing
// is photographed on a timer any more: the website's "Capture now" button
// queues a request and the next poll picks it up. Shorter = snappier capture
// but more Wi-Fi chatter; 5 s suits a home kitchen. On an https backend each
// poll pays a TLS handshake, so raise this to 10000 there.
const unsigned long POLL_INTERVAL_MS = 5000;

// Polls are short. The upload keeps its long 30 s timeout (see uploadFrame)
// because a sleeping free-tier backend can take a while to wake.
const unsigned long POLL_TIMEOUT_MS = 8000;
// ============================================================================

// AI-Thinker ESP32-CAM pin map — do not change, it is the module's wiring.
#define PWDN_GPIO_NUM     32
#define RESET_GPIO_NUM    -1
#define XCLK_GPIO_NUM      0
#define SIOD_GPIO_NUM     26
#define SIOC_GPIO_NUM     27
#define Y9_GPIO_NUM       35
#define Y8_GPIO_NUM       34
#define Y7_GPIO_NUM       39
#define Y6_GPIO_NUM       36
#define Y5_GPIO_NUM       21
#define Y4_GPIO_NUM       19
#define Y3_GPIO_NUM       18
#define Y2_GPIO_NUM        5
#define VSYNC_GPIO_NUM    25
#define HREF_GPIO_NUM     23
#define PCLK_GPIO_NUM     22
// The built-in red status LED (also used by some flash variants).
#define FLASH_GPIO_NUM     4

// The ESP32-CAM has ~520 KB of usable heap; a frame buffer plus TLS or a big
// JSON string can exhaust it. VGA (640x480) JPEGs land around 60-150 KB —
// enough for the model to read a date off a pack, small enough to survive.
#define FRAME_SIZE FRAMESIZE_VGA

bool wifiReady = false;
unsigned long lastPollAt = 0;

void blink(int times, int ms) {
  for (int i = 0; i < times; i++) {
    digitalWrite(FLASH_GPIO_NUM, HIGH);
    delay(ms);
    digitalWrite(FLASH_GPIO_NUM, LOW);
    delay(ms);
  }
}

void connectWifi() {
  Serial.printf("\n[cam] connecting to %s", WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);

  // Two minutes max. After that we keep retrying each cycle rather than
  // hanging forever — a router reboot must not brick the camera.
  int attempts = 0;
  while (WiFi.status() != WL_CONNECTED && attempts < 40) {
    delay(500);
    Serial.print(".");
    attempts++;
  }

  if (WiFi.status() == WL_CONNECTED) {
    wifiReady = true;
    Serial.printf("\n[cam] connected, IP=%s RSSI=%d\n",
                  WiFi.localIP().toString().c_str(), WiFi.RSSI());
    blink(2, 80);
  } else {
    Serial.println("\n[cam] WiFi failed — will retry next cycle");
    wifiReady = false;
  }
}

bool startCamera() {
  // Zero-init on purpose: esp32 core 3.x added fields to camera_config_t
  // (jpeg_buffer_size, sccb_i2c_port, ...). Uninitialised stack memory makes
  // esp_camera_init() fail with "Camera config failed with error 0xffffffff".
  camera_config_t config = {};
  config.ledc_channel = LEDC_CHANNEL_0;
  config.ledc_timer = LEDC_TIMER_0;
  config.pin_d0 = Y2_GPIO_NUM;
  config.pin_d1 = Y3_GPIO_NUM;
  config.pin_d2 = Y4_GPIO_NUM;
  config.pin_d3 = Y5_GPIO_NUM;
  config.pin_d4 = Y6_GPIO_NUM;
  config.pin_d5 = Y7_GPIO_NUM;
  config.pin_d6 = Y8_GPIO_NUM;
  config.pin_d7 = Y9_GPIO_NUM;
  config.pin_xclk = XCLK_GPIO_NUM;
  config.pin_pclk = PCLK_GPIO_NUM;
  config.pin_vsync = VSYNC_GPIO_NUM;
  config.pin_href = HREF_GPIO_NUM;
  config.pin_sccb_sda = SIOD_GPIO_NUM;
  config.pin_sccb_scl = SIOC_GPIO_NUM;
  config.pin_pwdn = PWDN_GPIO_NUM;
  config.pin_reset = RESET_GPIO_NUM;
  config.xclk_freq_hz = 20000000;
  config.pixel_format = PIXFORMAT_JPEG;
  config.frame_size = FRAME_SIZE;
  // JPEG quality 10-13 keeps files readable without eating the heap. 0 = best
  // quality, biggest file, most likely OOM on this board.
  config.jpeg_quality = 12;
  config.grab_mode = CAMERA_GRAB_WHEN_EMPTY;
  // 0 = let the driver size its own JPEG buffer (default). Never leave this
  // uninitialised on core 3.x — a garbage size fails the config check.
  config.jpeg_buffer_size = 0;
  // Frame buffers live in PSRAM when the module has it; a clone without PSRAM
  // must fall back to internal DRAM with a single buffer, otherwise the DMA
  // buffer allocation fails the same way.
  bool hasPsram = psramFound();
  config.fb_location = hasPsram ? CAMERA_FB_IN_PSRAM : CAMERA_FB_IN_DRAM;
  config.fb_count = hasPsram ? 2 : 1;

  esp_err_t err = esp_camera_init(&config);
  if (err != ESP_OK) {
    Serial.printf("[cam] camera init failed: 0x%x\n", err);
    Serial.printf("[cam] psram=%s\n", hasPsram ? "yes" : "no");
    return false;
  }

  sensor_t* s = esp_camera_sensor_get();
  if (s != NULL) {
    // The lens in front of a food pack is close; slight adjustments help the
    // model read printed dates. Values are safe defaults for the OV2640.
    s->set_brightness(s, 1);
    s->set_saturation(s, 1);
  }
  return true;
}

/**
 * Grab one JPEG frame.
 *
 * Returns an empty (zero-length) buffer on failure. The caller must check
 * .length — pushing a null frame to the server would just earn a 400 from
 * the backend and waste a Wi-Fi cycle.
 */
camera_fb_t* capture() {
  // Two tries: the first frame after waking is often half-exposed or stale.
  for (int attempt = 0; attempt < 2; attempt++) {
    camera_fb_t* fb = esp_camera_fb_get();
    if (fb == NULL || fb->len == 0) {
      if (fb) esp_camera_fb_return(fb);
      delay(200);
      continue;
    }
    // Throw the very first frame away on the first attempt — on the OV2640 it
    // is frequently the previous exposure.
    if (attempt == 0) {
      esp_camera_fb_return(fb);
      delay(100);
      continue;
    }
    return fb;
  }
  return NULL;
}

/**
 * POST the JPEG as a raw body with Content-Type: image/jpeg.
 *
 * No multipart encoder on purpose: the backend reads raw bytes, HTTPClient
 * already has a `POST(String url, const uint8_t* payload, size_t size)`
 * overload, and one less parser on a microcontroller is one less thing to
 * debug with no stack traces.
 *
 * TLS: a hosted backend (Render, Fly, Railway...) only answers on https, and a
 * plain WiFiClient cannot speak TLS -- the handshake fails and every upload
 * errors out. So the client is chosen from the URL scheme: https -> 
 * WiFiClientSecure, http (a LAN dev server) -> plain WiFiClient.
 *
 * setInsecure() skips certificate validation. Validating properly means
 * shipping a CA bundle (~40 KB of flash) plus the TLS handshake's heap, and
 * the photo is a JPEG of a fridge, not a password. The device key is what
 * actually authorises the call, and the server still rejects a wrong one.
 *
 * Returns the HTTP status, or -1 on a connection failure.
 */
int uploadFrame(const uint8_t* data, size_t len) {
  WiFiClient plainClient;
  WiFiClientSecure secureClient;
  WiFiClient* client = &plainClient;

  if (String(UPLOAD_URL).startsWith("https://")) {
    secureClient.setInsecure();
    client = &secureClient;
  }

  HTTPClient http;

  if (!http.begin(*client, UPLOAD_URL)) {
    Serial.println("[cam] http.begin failed (bad URL?)");
    return -1;
  }

  http.addHeader("Content-Type", "image/jpeg");
  http.addHeader("x-device-key", DEVICE_KEY);
  // The camera sends exactly what the server stores: bytes in, JSON out.
  // 30s, not 15s: a free-tier Render service sleeps after ~15 minutes idle and
  // takes up to a minute to wake. 15s would time out on the first photo after
  // a sleep, so the very first upload of the day would always look like a
  // failure even though the server was fine.
  http.setTimeout(30000);

  int code = http.POST((uint8_t*)data, len);

  if (code > 0) {
    String body = http.getString();
    // Keep the payload short in the log — the JSON is for humans skimming
    // the serial monitor, not for parsing here.
    if (body.length() > 220) body = body.substring(0, 220) + "…";
    Serial.printf("[cam] POST -> %d  %s\n", code, body.c_str());
  } else {
    Serial.printf("[cam] POST failed: %s\n", http.errorToString(code).c_str());
  }

  http.end();
  return code;
}

/**
 * Ask the backend whether the website has requested a photo.
 *
 * The endpoint answers `{"ok":true,"capture":true,...}` exactly once per
 * request -- the server "claims" it, so a second poll gets `false` and one
 * click can never become two photos. The body is read as a plain string on
 * purpose: a JSON parser would add ~10 KB of flash and a dependency for the
 * sake of one boolean.
 *
 * Returns true when this camera should take and upload a photo now.
 */
bool captureRequested() {
  WiFiClient plainClient;
  WiFiClientSecure secureClient;
  WiFiClient* client = &plainClient;

  if (String(POLL_URL).startsWith("https://")) {
    secureClient.setInsecure();
    client = &secureClient;
  }

  HTTPClient http;

  if (!http.begin(*client, POLL_URL)) {
    Serial.println("[cam] poll: http.begin failed (bad POLL_URL?)");
    return false;
  }

  http.addHeader("x-device-key", DEVICE_KEY);
  http.setTimeout(POLL_TIMEOUT_MS);

  int code = http.GET();
  bool wanted = false;

  if (code == 200) {
    String body = http.getString();
    wanted = body.indexOf("\"capture\":true") >= 0;
    if (wanted) Serial.printf("[cam] poll -> 200  %s\n", body.c_str());
  } else if (code > 0) {
    // 401 = DEVICE_KEY/DEVICE_API_KEY mismatch, 503 = the key is unset on the
    // server. Both are worth one line each poll -- they never fix themselves.
    Serial.printf("[cam] poll -> %d\n", code);
  } else {
    // Connection refused / timeout: backend off, wrong IP, or Wi-Fi flapping.
    // Throttled to ~once a minute so an offline server does not scroll the
    // log forever -- the loop retries in a few seconds anyway.
    static unsigned int failures = 0;
    if (++failures % 12 == 1) {
      Serial.printf("[cam] poll failed: %s\n", http.errorToString(code).c_str());
    }
  }

  http.end();
  return wanted;
}

void setup() {
  Serial.begin(115200);
  delay(300);  // let the USB-UART finish enumerating before the first line

  pinMode(FLASH_GPIO_NUM, OUTPUT);
  digitalWrite(FLASH_GPIO_NUM, LOW);

  Serial.println("\n[cam] Smart Kitchen ESP32-CAM starting");

  if (!startCamera()) {
    // Without a camera there is nothing to do ever — blink a distinct pattern
    // and halt so the failure is obvious rather than looping obscure errors.
    Serial.println("[cam] halting: no camera");
    while (true) { blink(5, 200); delay(1000); }
  }

  connectWifi();
  // No photo on boot: the camera waits to be asked. Starting the clock at
  // "now" means the first poll happens one interval later, not instantly on a
  // router that is still handing out leases.
  lastPollAt = millis();
}

void loop() {
  unsigned long now = millis();

  // Idle between polls. Nothing is photographed here any more -- the trigger is
  // the website's "Capture now" button, which the poll below collects.
  if (now - lastPollAt < POLL_INTERVAL_MS) {
    delay(200);
    return;
  }
  lastPollAt = now;

  // Reconnect if the router bounced — a dropped Wi-Fi must not stop the queue.
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("[cam] WiFi lost, reconnecting…");
    connectWifi();
    if (!wifiReady) return;
  }

  // Ask first. "No" is the normal answer (most polls), so it stays silent.
  if (!captureRequested()) return;

  Serial.println("[cam] capture requested by website");
  Serial.println("[cam] capturing…");
  camera_fb_t* fb = capture();
  if (fb == NULL) {
    Serial.println("[cam] capture failed (frame buffer NULL)");
    blink(3, 60);
    return;
  }

  Serial.printf("[cam] frame %u bytes\n", (unsigned)fb->len);

  // Red blink = shutter. Short enough not to wash out the exposure we already
  // took, visible enough to tell "it tried" from "it hung".
  digitalWrite(FLASH_GPIO_NUM, HIGH);
  delay(60);
  digitalWrite(FLASH_GPIO_NUM, LOW);

  int code = uploadFrame(fb->buf, fb->len);
  esp_camera_fb_return(fb);

  if (code >= 200 && code < 300) {
    blink(2, 50);   // success: two quick blinks
  } else {
    blink(5, 100);  // failure: five slow blinks, readable through a window
  }
}
