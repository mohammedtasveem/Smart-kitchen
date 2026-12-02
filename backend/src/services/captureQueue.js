/**
 * "Take a photo now" requests, website -> ESP32-CAM.
 *
 * The camera sits behind a home router, so the backend cannot call it. The
 * direction is therefore reversed: the browser asks the backend to queue a
 * request, and the camera collects it on its next poll (every few seconds --
 * see POLL_INTERVAL_MS in the sketch). That keeps the device a plain HTTP
 * client with no port forwarding, no web server and no inbound firewall hole.
 *
 * Deliberately in memory instead of a table:
 *
 *  - a capture request is worthless within a minute (the pack is either in
 *    front of the lens right now or it is not), so surviving a restart buys
 *    nothing,
 *  - it is one row of transient state, and the project has no migration step
 *    for "state nobody ever reads twice".
 *
 * The honest trade-off: one Node process only. A restart drops an unclaimed
 * request, and the user taps the button again -- the UI already tells them
 * when nothing came back.
 */

/** How long a request stays worth acting on. Past this, the photo is stale. */
const TTL_MS = 2 * 60 * 1000;

/**
 * How long a claim is trusted before the very same request is offered again.
 *
 * A claim means "the camera picked it up and is uploading". The sketch polls,
 * shoots and uploads strictly one after another, so a camera busy with that
 * upload cannot poll again -- re-offering after a grace period can therefore
 * never make the same camera take two photos. What it buys: a capture that
 * died on the way (frame buffer NULL, Wi-Fi drop, upload rejected) is retried
 * on a later poll instead of being swallowed silently. 25 s is comfortably
 * longer than a LAN upload and shorter than the website's 45 s wait.
 */
const CLAIM_GRACE_MS = 25 * 1000;

/** One entry per kitchen: the newest request replaces an expired one. */
const requests = new Map(); // userId -> { id, requestedAt, claimedAt, attempts }

let nextId = 1;

function isLive(entry) {
  return Boolean(entry) && Date.now() - entry.requestedAt < TTL_MS;
}

/**
 * True when the camera claimed the request but the photo never showed up.
 * Only then may the request be handed out again (or replaced by a fresh one).
 */
function claimExpired(entry) {
  return Boolean(entry?.claimedAt) && Date.now() - entry.claimedAt >= CLAIM_GRACE_MS;
}

/**
 * What the API returns. `status` is the useful part:
 *
 *   pending  -- queued, the camera has not polled yet
 *   claimed  -- the camera picked it up and is uploading
 */
function toPublic(entry) {
  return {
    id: entry.id,
    status: entry.claimedAt ? 'claimed' : 'pending',
    requestedAt: new Date(entry.requestedAt).toISOString(),
    ageMs: Date.now() - entry.requestedAt,
    attempts: entry.attempts,
  };
}

/**
 * Queue a capture for this kitchen.
 *
 * A live, unclaimed request is returned as `duplicate` rather than stacked on
 * top of it: double-clicking the button must not make the camera take two
 * photos of the same pack. The claim flag is what makes that safe -- a
 * claimed-but-not-yet-uploaded request still counts as live, so the second
 * click waits for the first photo instead of fighting it.
 *
 * But a claim older than the grace window is a photo that is not coming
 * (failed frame, dropped Wi-Fi, backend went away mid-upload). Returning that
 * as a duplicate is what made the button look dead "every other time": the
 * finished request kept answering "already taking a photo" for up to two
 * minutes while the camera had nothing left to do. A fresh request is the
 * honest answer there.
 */
export function requestCapture(userId) {
  const existing = requests.get(userId);
  if (isLive(existing) && !claimExpired(existing)) {
    return { request: toPublic(existing), duplicate: true };
  }

  const entry = { id: nextId++, requestedAt: Date.now(), claimedAt: null, attempts: 0 };
  requests.set(userId, entry);
  return { request: toPublic(entry), duplicate: false };
}

/**
 * Hand the pending request to the device -- once per attempt.
 *
 * Returns the claimed request, or null when there is nothing to do. The
 * `claimedAt` write is what stops a camera that polls twice (or a second
 * camera claiming the same key) from taking two photos for one click; only a
 * claim past its grace window is handed out again, as a retry.
 */
export function claimCapture(userId) {
  const entry = requests.get(userId);
  if (!isLive(entry)) {
    if (entry) requests.delete(userId); // expired: tidy up as we pass
    return null;
  }
  if (entry.claimedAt && !claimExpired(entry)) return null;

  entry.claimedAt = Date.now();
  entry.attempts += 1;
  return toPublic(entry);
}

/**
 * The photo arrived -- forget the request.
 *
 * Called from the upload path. Without it a finished request kept counting as
 * live for its whole two minutes, so the next click was answered "the camera
 * is already taking a photo" for a photo that had already been taken and
 * reviewed. This is the other half of the "sometimes it captures, sometimes
 * nothing happens" behaviour.
 *
 * Only a claimed entry is dropped: a fresh pending request (the user pressed
 * the button again while a late upload was still landing) belongs to the NEXT
 * photo and stays queued. Returns the cleared request id, or null.
 */
export function completeCapture(userId) {
  const entry = requests.get(userId);
  if (!entry) return null;

  if (!isLive(entry)) {
    requests.delete(userId);
    return null;
  }
  if (!entry.claimedAt) return null;

  requests.delete(userId);
  return entry.id;
}
