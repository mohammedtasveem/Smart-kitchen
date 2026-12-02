import { api } from './client.js';

/**
 * Camera detection review endpoints (Phase 10).
 *
 * The ESP32-CAM's upload side is deliberately NOT here: it is a device with a
 * shared key, not the browser. These are the human-review half -- send a
 * photo in, list the queue, then confirm it into the inventory or throw it
 * away.
 */

/** This user's pending photos, newest first. */
export function listDetections() {
  return api.get('/device/detections');
}

/**
 * Ask the camera to take a photo now.
 *
 * Only queues the request on the backend -- the ESP32-CAM collects it on its
 * next poll (a few seconds). The response says `duplicate: true` when an
 * earlier request is still live, so a double-click is not two photos.
 */
export function requestCapture() {
  return api.post('/device/capture');
}

/**
 * Send a photo taken with this device's own camera (phone or laptop).
 *
 * The JPEG arrives at the same review queue the ESP32-CAM feeds -- the backend
 * runs the same recognition and the same confirm rules -- so the user gets one
 * list of photos no matter who took them. `blob` is already downscaled by the
 * caller: a modern phone shoots 3-5 MB, far more than the review screen needs.
 */
export function uploadPhoto(blob) {
  return api.postBinary('/device/photo', blob, 'image/jpeg');
}


/**
 * Turn a reviewed detection into a real food item.
 *
 * `payload` is the same shape FoodItemForm already submits for a manual add,
 * so the review screen reuses that form unchanged -- corrected fields travel
 * exactly as they would if typed from scratch.
 */
export function confirmDetection(id, payload) {
  return api.post(`/device/detections/${id}/confirm`, payload);
}

/** Reject the photo's proposal. The image row stays for the audit trail. */
export function discardDetection(id) {
  return api.post(`/device/detections/${id}/discard`);
}
