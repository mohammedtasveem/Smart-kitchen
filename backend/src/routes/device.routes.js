import { Router } from 'express';
import express from 'express';

import { deviceAuth } from '../middleware/deviceAuth.js';
import { requireAuth } from '../middleware/auth.js';
import {
  uploadCapture,
  uploadPhotoCapture,
  pollCaptureRequest,
  requestCapture,
  listDetections,
  confirmDetection,
  discardDetection,
} from '../controllers/device.controller.js';

const router = Router();

// -- Device side (shared key) ------------------------------------------------

/**
 * The one endpoint the ESP32-CAM calls.
 *
 * `express.raw` parses the JPEG body here rather than globally -- app.js uses
 * `express.json` for the whole API, and a global raw parser would compete
 * with it for every request. Scoped to this route and to image content types,
 * a JSON body sent here simply parses to nothing and fails the Buffer check
 * with a 400 instead of half-succeeding.
 *
 * The 5 MB limit is above DEVICE_MAX_IMAGE_BYTES on purpose: the controller
 * gives a *specific* "too large" error, whereas body-parser would answer 413
 * before our own message could exist.
 */
router.post(
  '/upload',
  deviceAuth,
  express.raw({ type: ['image/jpeg', 'image/jpg', 'application/octet-stream'], limit: '5mb' }),
  uploadCapture
);

/**
 * The sketch's "does anyone want a photo?" poll (on-demand capture).
 *
 * Cheap and frequent from the device's side (every few seconds), so it is
 * deliberately DB-free and skipped in the request log -- see app.js.
 */
router.get('/capture-request', deviceAuth, pollCaptureRequest);

// -- User side (normal login) ------------------------------------------------

// Everything below needs a session. The device key can upload a photo; it
// must never be able to read one back or confirm it into the inventory.
router.use(requireAuth);

// The browser never streams a photo itself: the only camera in this system is
// the ESP32-CAM, and the shared device key never reaches JavaScript. "Capture"
// here only *queues* a request that the device collects on its next poll.
router.post('/capture', requestCapture);

/**
 * A photo taken with the user's own phone/laptop camera.
 *
 * Raw JPEG, same as the device upload, parsed here rather than globally for
 * the same reason. The size cap matches the device route so the controller's
 * "too large" message is the one a phone user sees, not body-parser's 413.
 */
router.post(
  '/photo',
  express.raw({ type: ['image/jpeg', 'image/jpg', 'application/octet-stream'], limit: '5mb' }),
  uploadPhotoCapture
);

router.get('/detections', listDetections);
router.post('/detections/:id/confirm', confirmDetection);
router.post('/detections/:id/discard', discardDetection);

export default router;
