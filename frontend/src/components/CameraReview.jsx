import { useCallback, useEffect, useState } from 'react';

import { assetUrl } from '../api/client.js';
import {
  confirmDetection,
  discardDetection,
  listDetections,
  requestCapture,
} from '../api/detections.js';
import CameraCapture from './CameraCapture.jsx';
import FoodItemForm from './FoodItemForm.jsx';
import Icon from './Icon.jsx';
import Modal from './Modal.jsx';
import { Spinner } from './Feedback.jsx';
import { useToast } from '../context/ToastContext.jsx';

/**
 * The human half of Phase 10, methodology step 3 ("validation").
 *
 * The ESP32-CAM uploads a photo and Gemini proposes what it sees -- but the
 * proposal never becomes an inventory row on its own. This queue sits between
 * the two: the photo, the guess, and a FoodItemForm pre-filled with that guess
 * so a reviewer corrects rather than retypes.
 *
 * Reusing FoodItemForm (rather than a special "confirm detection" form) is
 * deliberate: the confirm endpoint runs the exact validateFoodItem rules a
 * manual add does, so one form, one set of field errors, one code path.
 *
 * The camera no longer photographs on a timer, so this card is also where a
 * photo is asked for: "Capture now" queues a request on the backend and the
 * device picks it up on its next poll. The card therefore renders even with an
 * empty queue -- hiding it when empty would hide the button too.
 */
/** Idle re-check for a photo that arrived some other way (another tab, phone). */
const POLL_MS = 20000;
/** After "Capture now": the photo should land in seconds. */
const FAST_POLL_MS = 2000;
/** How long to wait for the camera before saying it never answered. */
const CAPTURE_TIMEOUT_MS = 45000;

export default function CameraReview({ knownCategories = [], onConfirmed }) {
  const toast = useToast();

  const [detections, setDetections] = useState(null); // null = loading
  const [reviewing, setReviewing] = useState(null); // the detection being edited
  const [busyId, setBusyId] = useState(null);
  const [requesting, setRequesting] = useState(false);
  /**
   * A capture in flight: the newest detection id at the moment the button was
   * pressed (so only a *new* photo counts as an answer) and when to stop
   * waiting. Null when nothing is in flight.
   */
  const [waiting, setWaiting] = useState(null);

  const load = useCallback(async () => {
    try {
      const res = await listDetections();
      setDetections(res.detections);
      return res.detections;
    } catch {
      // Camera feature unavailable (no device configured, network hiccup) --
      // the card still renders so manual entry and the rest of the page work.
      setDetections([]);
      return [];
    }
  }, []);

  useEffect(() => {
    load();
    const timer = setInterval(load, POLL_MS);
    return () => clearInterval(timer);
  }, [load]);

  // While a capture is in flight, check often: the whole point of the button is
  // that the photo shows up by itself a few seconds later.
  useEffect(() => {
    if (!waiting) return undefined;

    let stopped = false;
    const timer = setInterval(async () => {
      const rows = await load();
      if (stopped) return;

      const newest = rows[0]?.id ?? 0;
      if (newest > waiting.baselineId) {
        setWaiting(null);
        toast.success('Photo received from the camera');
      } else if (Date.now() > waiting.deadline) {
        setWaiting(null);
        toast.error(
          'The camera did not answer. Check that it is powered on, on Wi-Fi, and that the backend is running.'
        );
      }
    }, FAST_POLL_MS);

    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [waiting, load, toast]);

  async function handleCapture() {
    setRequesting(true);
    try {
      const res = await requestCapture();
      setWaiting({
        baselineId: detections?.[0]?.id ?? 0,
        deadline: Date.now() + CAPTURE_TIMEOUT_MS,
      });
      toast.success(
        res?.duplicate
          ? 'The camera is already taking a photo'
          : 'Capture requested — the photo will appear here in a few seconds'
      );
    } catch (err) {
      toast.error(err.message);
    } finally {
      setRequesting(false);
    }
  }

  /**
   * A photo taken with this device's camera has just been uploaded.
   *
   * Refresh the queue and open the review form straight away, so the phone
   * path ends in the same place a device photo does.
   */
  async function handlePhotoUploaded(detection) {
    await load();
    if (detection) setReviewing(detection);
  }

  async function handleConfirm(payload) {
    await confirmDetection(reviewing.id, payload);
    toast.success(`${payload.name} added from camera`);
    setReviewing(null);
    await load();
    onConfirmed?.();
  }

  async function handleDiscard(detection) {
    setBusyId(detection.id);
    try {
      await discardDetection(detection.id);
      toast.success('Photo discarded');
      await load();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setBusyId(null);
    }
  }

  const queue = detections ?? [];
  const confidenceOf = (d) => (d.confidence == null ? null : Math.round(d.confidence * 100));

  return (
    <section className="card">
      <div className="card-head">
        <h2>
          <Icon name="camera" size={18} />
          Camera
          {queue.length > 0 && <span className="pill-count"> {queue.length}</span>}
        </h2>
        <p className="muted">
          Two ways to photograph an item: <em>Capture now</em> asks the ESP32-CAM
          (the item must be in front of its lens), or <em>Use phone camera</em> takes
          the photo with this device. Either way the photo waits here for you to
          confirm it — nothing enters your inventory without you.
        </p>
      </div>

      <div className="spread" style={{ gap: 12, flexWrap: 'wrap', marginBottom: 16 }}>
        <button
          type="button"
          className="btn btn-primary"
          onClick={handleCapture}
          disabled={requesting || Boolean(waiting)}
        >
          {requesting ? <Spinner label="Requesting a photo" /> : <Icon name="camera" size={17} />}
          {requesting ? 'Requesting…' : 'Capture now'}
        </button>

        {/* A live stream from this device's own camera -- a separate component
            because it owns (and must always release) the camera tracks. */}
        <CameraCapture onUploaded={handlePhotoUploaded} />

        {waiting && (
          <span className="row muted" style={{ gap: 8 }}>
            <Spinner label="Waiting for the camera" />
            Waiting for the photo…
          </span>
        )}
      </div>

      {queue.length === 0 ? (
        <p className="muted" style={{ margin: 0 }}>
          No photos waiting for review.
        </p>
      ) : (
        <div className="stack">
          {queue.map((d) => {
            const pct = confidenceOf(d);
            const lowConfidence = pct != null && pct < 50;

            return (
              <div key={d.id} className="spread" style={{ gap: 16, alignItems: 'flex-start' }}>
                <img
                  src={assetUrl(d.imageUrl)}
                  alt="Food photo captured by the camera"
                  style={{
                    width: 72,
                    height: 72,
                    objectFit: 'cover',
                    borderRadius: 'var(--r-sm)',
                    border: '1px solid var(--c-border)',
                    background: 'var(--c-surface-2)',
                    flexShrink: 0,
                  }}
                />

                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="spread" style={{ gap: 8 }}>
                    <strong>{d.detectedName ?? 'Unrecognised photo'}</strong>
                    {pct != null && (
                      <span className={`pill${lowConfidence ? ' warn' : ''}`}>
                        {pct}% sure
                      </span>
                    )}
                  </div>
                  <p className="muted" style={{ margin: '4px 0 0' }}>
                    {[d.category, d.expiryDate ? `expiry ${d.expiryDate}` : 'no expiry date read']
                      .filter(Boolean)
                      .join(' · ') || 'The model could not identify this photo — type it in yourself.'}
                  </p>
                  {d.rawOcrText && (
                    <p className="muted" style={{ margin: '2px 0 0', fontSize: '0.85em' }}>
                      Read from pack: “{d.rawOcrText}”
                    </p>
                  )}
                </div>

                <div className="spread" style={{ gap: 8, flexShrink: 0 }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => setReviewing(d)}
                    disabled={busyId === d.id}
                  >
                    Review
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => handleDiscard(d)}
                    disabled={busyId === d.id}
                  >
                    {busyId === d.id ? <Spinner label="Discarding" /> : 'Discard'}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {reviewing && (
        <Modal
          title="Confirm camera detection"
          onClose={() => setReviewing(null)}
        >
          <div className="stack">
            <img
              src={assetUrl(reviewing.imageUrl)}
              alt="The photo being reviewed"
              style={{
                width: '100%',
                maxHeight: 220,
                objectFit: 'contain',
                background: 'var(--c-surface-2)',
                borderRadius: 'var(--r-sm)',
              }}
            />
            <p className="muted">
              Check every field before adding — the camera’s guess can be wrong.
              Expiry date in particular is worth verifying against the pack.
            </p>
            {/* Prefilled with the AI's proposal (name/category/expiry), so the
                reviewer edits rather than starts over. Quantity stays at the
                form's default: a photo cannot tell you how much is left. */}
            <FoodItemForm
              item={{
                name: reviewing.detectedName ?? '',
                category: reviewing.category ?? '',
                expiryDate: reviewing.expiryDate ?? '',
                quantity: 1,
                unit: 'pcs',
                notes: '',
              }}
              knownCategories={knownCategories}
              onSubmit={handleConfirm}
              onCancel={() => setReviewing(null)}
              submitLabel="Add to inventory"
            />
          </div>
        </Modal>
      )}
    </section>
  );
}
