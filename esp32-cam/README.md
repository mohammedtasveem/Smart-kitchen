# ESP32-CAM — setup, wiring & upload guide

Phase 10 hardware. The camera photographs food (or its packaging), POSTs the
JPEG to the backend, and the server takes it from there: AI recognition, then
human review in the web app. The device itself runs one loop — wake, shoot,
send, wait — and holds no logic about what it photographed.

## What you need

| Part | Notes |
|---|---|
| ESP32-CAM (AI-Thinker, OV2640) | The camera module — 2 MP, Wi-Fi + BT |
| **ESP32-CAM-MB** programming shield | Plug-in base with CH340 USB chip + a **RST** button (what we bought). Some MB versions also carry a second **IO0** button — ours does not |
| Micro-USB cable | Data-capable, not charge-only |
| *(optional)* FT232RL USB-UART + 4 jumper wires | Only if you have no MB shield; **set its switch to 3.3V** |

> ✅ **We flash with the ESP32-CAM-MB shield**: the camera module plugs straight
> into the shield's female headers, the shield's micro-USB goes to the PC, and
> the shield puts the chip in bootloader mode on its own — the CH340's **DTR/RTS**
> lines drive GPIO0 and EN, so no IO0 button and no jumper are needed.
> Our shield therefore has only the **RST** button. No wiring, nothing to remove
> afterwards — the FT232RL method below is kept only as a fallback.

## Wiring (flashing mode)

### A. ESP32-CAM-MB shield — our setup

1. Power off / unplug everything.
2. Push the ESP32-CAM module into the shield's two female headers, camera lens
   facing away from the board. The module only fits one way — do not force it.
3. Plug a micro-USB **data** cable into the shield and the PC.
4. Install the **CH340 driver** (Windows: `CH341SER.EXE`) so a COM port appears
   in Arduino IDE → **Tools → Port**.

No power wires, no GPIO0 jumper. On shields **with** an IO0 button, IO0 + RST
is the flash-mode sequence. On our shield — **RST only** — the CH340 pulls
GPIO0 low through DTR/RTS during upload, so IDE → Upload alone enters download
mode; the RST button only restarts the chip.

### B. FT232RL fallback (no shield)

```
FT232RL          ESP32-CAM
---------        -------------
5V          →    5V (the pin labelled VIN/5V)
GND         →    GND
TX          →    U0R  (GPIO3)
RX          →    U0T  (GPIO1)

plus, temporarily:  GPIO0 → GND   (holds the chip in flash mode)
```

The FT232RL's I/O must be in **3.3V mode**: the ESP32 is not 5V-tolerant on
its logic pins. **GPIO0 → GND must be removed after uploading**, otherwise the
board boots back into the bootloader every reset and appears "dead".

## 1. Install the board package

Arduino IDE → **Tools → Board → Boards Manager**, search `esp32`, install
**esp32 by Espressif Systems** (v3.x).

The IDE downloads and swaps its compile toolchain as part of the install: the
**Output** panel scrolls `Installing …` / `Uninstalling …` lines for a few
minutes. Let the progress bar finish and keep the window open — a package closed
half-way shows up later as `exec: … not found` while uploading.

## 2. Open the sketch

File → Open → `esp32-cam/smart_kitchen_cam/smart_kitchen_cam.ino`.

Arduino IDE insists that a sketch lives in a folder named exactly like the
`.ino` — that is why the sketch has its own `smart_kitchen_cam/` folder, and why
`secrets.h` must sit **inside that folder** too (the IDE only searches the
sketch folder for headers). Anything you open from a vendor tutorial is a
different sketch: it streams its own web page and never talks to our backend.

**a. Copy the template once** (from the project root):

```bash
cp esp32-cam/smart_kitchen_cam/secrets.example.h \
   esp32-cam/smart_kitchen_cam/secrets.h
```

**b. Fill in `esp32-cam/smart_kitchen_cam/secrets.h`:**

```cpp
static const char* WIFI_SSID  = "your-wifi-name";
static const char* WIFI_PASS  = "your-wifi-password";
static const char* DEVICE_KEY = "<value of DEVICE_API_KEY in backend/.env>";
```

**c. Set the backend URL** in the sketch's CONFIG block:

```cpp
const char* UPLOAD_URL = "http://<YOUR_PC_LAN_IP>:5000/api/device/upload";
```

- **UPLOAD_URL uses your PC's LAN IP, not `localhost`.** `localhost` on the
  camera means the camera. Find your IP with `ipconfig` (Windows) or
  `ifconfig` (macOS/Linux). For a deployed backend use its full `https://…` URL.
- **DEVICE_KEY** must match `DEVICE_API_KEY` in `backend/.env` exactly.
  Generate one with:
  ```bash
  node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
  ```
- Both machines must be on the **same Wi-Fi network**.
- **Never commit `secrets.h`.** It is in `.gitignore`; `secrets.example.h`
  (placeholders only) is the file that belongs in the repo. If `git status`
  ever lists `secrets.h`, run
  `git rm --cached esp32-cam/smart_kitchen_cam/secrets.h` before
  committing anything.

## 3. Tools → settings

| Setting | Value |
|---|---|
| Board | **AI Thinker ESP32-CAM** |
| Partition Scheme | Huge APP (3MB No OTA) |
| Upload Speed | 115200 |

## 4. Flash

**With the ESP32-CAM-MB shield (our setup — RST button only):**

1. IDE → **Upload** (▶). The shield's DTR/RTS lines put the chip in download
   mode by themselves — no button needed.
2. If it hangs at `Connecting........_____` / `Failed to connect to ESP32: Timed
   out waiting for packet header`: tap **RST** once while the IDE is still
   retrying (close the Serial Monitor first — it holds COM9).
3. When "Done uploading" appears: tap **RST** once. The sketch starts, and the
   Serial Monitor shows the boot lines below.

**If the shield has an IO0 button too:** hold **IO0**, tap **RST** once, release
**IO0**, then Upload.

> The IO0→GND jumper trick does **not** apply to this shield: the module's pin
> headers are hidden under the shield, so the jumper belongs to the FT232RL
> method below (module out of the shield).

**With the FT232RL fallback:**

1. Connect the four wires **plus GPIO0 → GND** (IO0 and GND are next to each
   other on the module's pin header, both labelled).
2. Press the small reset button on the ESP32-CAM once.
3. IDE → **Upload** (▶). If it hangs at "Connecting…", press reset again
   while it retries.
4. When done: **remove GPIO0 → GND**, press reset.

## 5. Watch it work

Serial Monitor at **115200 baud**. Healthy cycle:

```
[cam] Smart Kitchen ESP32-CAM starting
[cam] connected, IP=192.168.1.42 RSSI=-48
[cam] capturing…
[cam] frame 87344 bytes
[cam] POST -> 201  {"ok":true,"detection":{...},"recognition":{"detected":true,...}}
```

- **Two quick blinks** = accepted. **Five slow blinks** = server rejected it.
- `POST failed: connection refused` → backend not running, or wrong IP/port,
  **or the backend is bound to loopback only**. Check with
  `netstat -ano | findstr :5000`: `0.0.0.0:5000` / `[::]:5000` is reachable from
  the camera, `127.0.0.1:5000` is not — restart the backend from a normal
  terminal window (some IDE/tool shells force loopback binding). Also allow
  Node.js through Windows Firewall on private networks.
- `401 Invalid device key` → `DEVICE_KEY` ≠ `DEVICE_API_KEY` in `.env`.
- `503 Device uploads are disabled` → set `DEVICE_API_KEY` in `backend/.env`.
- Camera halts with continuous slow blinking → ribbon cable not seated
  (power off first; the connector is a ZIF — lift, reseat, close).
- `Compilation error: exit status 1` with `'C:\Users\FIRSTNAME' is not
  recognized as an internal or external command` → the Windows user folder has
  a **space** in it (`C:\Users\First Last\…`) and the esp32 core **4.0.0**
  link recipe splits that path. Install the **3.3.x** line instead (Boards
  Manager → esp32 → version dropdown). If a 3.3.x build still fails, move
  Arduino's `data` and `build_cache` folders out of the user profile with
  `%USERPROFILE%\.arduinoIDE\arduino-cli.yaml` (see the Arduino forum thread
  "Exit status 101", reply by ptillisch).

## 6. Confirm in the web app

The camera takes photos only when you ask it to. On **Inventory → Camera**
press **Capture now**; the device picks the request up on its next poll
(≤ 5 s) and the photo appears in the queue a few seconds later. If nothing
arrives within ~45 s the page says so — camera off, wrong IP in `POLL_URL`, or
the backend not running.

Every upload appears on **Inventory → Camera detections**. Nothing enters the
inventory until you press **Review → Add to inventory** (or Discard) — the
camera and the AI only ever *propose*.

## How it behaves

- **No timer, no surprise photos.** The sketch polls
  `GET /api/device/capture-request` every `POLL_INTERVAL_MS` (default 5 s) and
  shoots only after **Capture now** was pressed in the web app.
- One click = one photo. The server hands the request to the device exactly
  once, and an unclaimed request expires after 2 minutes. Clicking again while
  a request is live answers "already requested" instead of stacking them.
- Polls are not logged by the backend (they would bury every other log line).
- Wi-Fi drop → reconnects, skips that cycle, resumes. No reboot loop.
- Failed upload → error blinks and retries on the next cycle; nothing is lost
  because the camera never assumed success.
- Photos are stored under `backend/uploads/` (git-ignored) and served at
  `/uploads/detections/…`.
- **HTTPS is automatic.** If `UPLOAD_URL` starts with `https://` the sketch
  switches to `WiFiClientSecure`, so a hosted backend (Render) works with no
  code change — paste the URL and flash. Plain `http://` (LAN dev server) is
  unchanged.
- **First upload after an idle period is slow.** A free Render service sleeps
  after ~15 minutes and can take up to a minute to wake; the sketch waits 30 s.
  If it still times out, watch the next cycle — the service is awake by then.

## Where each piece lives

| Piece | File |
|---|---|
| The sketch | [`smart_kitchen_cam/smart_kitchen_cam.ino`](smart_kitchen_cam/smart_kitchen_cam.ino) |
| Credential template | [`smart_kitchen_cam/secrets.example.h`](smart_kitchen_cam/secrets.example.h) (copy to git-ignored `secrets.h`) |
| Device endpoints (upload + capture poll) | `backend/src/routes/device.routes.js` |
| Capture request queue | `backend/src/services/captureQueue.js` |
| Shared-key check | `backend/src/middleware/deviceAuth.js` |
| AI recognition | `backend/src/services/foodRecognition.js` |
| Review UI | `frontend/src/components/CameraReview.jsx` |
| Config template | `backend/.env.example` (ESP32-CAM section) |
