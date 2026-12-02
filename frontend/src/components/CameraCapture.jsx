import { useCallback, useEffect, useRef, useState } from 'react';

import { uploadPhoto } from '../api/detections.js';
import { useToast } from '../context/ToastContext.jsx';
import { Spinner } from './Feedback.jsx';
import Icon from './Icon.jsx';
import Modal from './Modal.jsx';

/**
 * Live camera capture -- the phone/webcam half of Phase 10, alongside the
 * ESP32-CAM.
 *
 * A file picker was not enough: "use my phone camera" must open the camera
 * itself, not a gallery. So this asks getUserMedia for the rear lens and
 * streams it into a <video>; the shutter button grabs that frame, encodes it
 * as JPEG and POSTs it to `/api/device/photo`.
 *
 * It changes nothing about the pipeline: the frame lands in the same review
 * queue the device feeds, through the same `fileCapture`. What differs is the
 * credential. The device carries DEVICE_API_KEY; this carries the login
 * session, because a key shipped inside JavaScript is a key anybody with
 * devtools can read.
 *
 * One environment rule the UI has to be honest about: getUserMedia exists only
 * on a secure origin (https or localhost). A phone opening the LAN http URL
 * has no navigator.mediaDevices at all, which is why that case gets its own
 * sentence instead of a black rectangle.
 *
 * Two things this component is careful about:
 *
 *  - **The camera is always released.** Closing the dialog, pressing Escape,
 *    clicking the backdrop and unmounting all run the same stop(). A missed
 *    path here is the OS camera light staying on with no way to turn it off.
 *  - **A failure is a message, not a dead dialog.** Permission denied, no
 *    camera, camera busy, insecure origin -- each gets its own sentence and a
 *    "Try again", because a silent black rectangle is what makes people think
 *    the website is broken.
 */

/** Mid quality: a photo of a packet does not need more than this to be read. */
const JPEG_QUALITY = 0.85;
/** Longest side kept when a photo comes from the gallery instead of the live stream. */
const MAX_SIDE = 1280;

/**
 * Shrink a picked photo before uploading it.
 *
 * Phone photos are 3-5 MB and the backend rejects anything over 2 MB, so a raw
 * file would fail on a good phone while a cheap one passed. 1280 px still shows
 * a printed expiry date clearly, and re-encoding as JPEG drops the EXIF/GPS the
 * camera wrote into it.
 */
async function preparePhoto(file) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height));

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();

  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY));
  if (!blob) throw new Error('Could not read that photo — please try again');
  return blob;
}

function cameraErrorMessage(err) {
  switch (err?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Camera permission was denied. Allow it from the address bar, then try again.';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No camera was found on this device.';
    case 'NotReadableError':
      return 'The camera is already being used by another app.';
    case 'UnsupportedError':
      return 'A live camera needs https (or localhost) — this page was opened over plain http. Open the hosted https site, or pick a photo instead.';
    default:
      return `Could not open the camera${err?.message ? ` (${err.message})` : ''}.`;
  }
}

export default function CameraCapture({ onUploaded, className = 'btn btn-secondary' }) {
  const toast = useToast();

  const videoRef = useRef(null);
  const streamRef = useRef(null);
  /** The hidden picker behind "Choose a photo" -- the fallback for http origins. */
  const galleryRef = useRef(null);

  const [open, setOpen] = useState(false);
  // Bumped by "Try again" so a retry re-runs the effect that opens the camera.
  const [attempt, setAttempt] = useState(0);
  const [starting, setStarting] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');

  const stop = useCallback(() => {
    for (const track of streamRef.current?.getTracks() ?? []) track.stop();
    streamRef.current = null;
    // Clear the last frame too, otherwise reopening shows a stale picture
    // from the previous session before the new stream arrives.
    if (videoRef.current) videoRef.current.srcObject = null;
  }, []);

  // One effect owns the camera for its whole lifetime: it opens when the
  // dialog does and its cleanup closes it. That covers close, Escape,
  // backdrop click and unmount without four separate teardown paths.
  useEffect(() => {
    if (!open) return undefined;

    let cancelled = false;
    setError('');
    setStarting(true);

    (async () => {
      try {
        // getUserMedia only exists on a secure context. Plain http away from
        // localhost has no navigator.mediaDevices at all, and reading it as
        // undefined would look like "no camera" rather than the real cause.
        if (!navigator.mediaDevices?.getUserMedia) {
          const err = new Error('unavailable');
          err.name = 'UnsupportedError';
          throw err;
        }

        const stream = await navigator.mediaDevices.getUserMedia({
          // Rear camera on phones; harmless on a laptop that only has one.
          video: { facingMode: 'environment', width: { ideal: 1280 } },
          audio: false,
        });

        if (cancelled) {
          for (const track of stream.getTracks()) track.stop();
          return;
        }

        streamRef.current = stream;
        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          video.play().catch(() => {});
        }
      } catch (err) {
        if (!cancelled) setError(cameraErrorMessage(err));
      } finally {
        if (!cancelled) setStarting(false);
      }
    })();

    return () => {
      cancelled = true;
      stop();
    };
  }, [open, attempt, stop]);

  function openDialog() {
    setError('');
    setAttempt(0);
    setOpen(true);
  }

  function closeDialog() {
    stop();
    setOpen(false);
    setError('');
  }

  async function send(blob) {
    setSending(true);
    setError('');
    try {
      const res = await uploadPhoto(blob);
      toast.success('Photo added — check the fields before saving');
      closeDialog();
      // The answer carries the new detection, so the review form can open on
      // the spot: same place an ESP32-CAM photo is confirmed.
      onUploaded?.(res?.detection ?? null);
    } catch (err) {
      setError(err.message);
    } finally {
      setSending(false);
    }
  }

  /**
   * Fallback for the one case the live stream cannot serve: a browser on a
   * non-secure origin (a phone opening the PC's LAN http URL) has no
   * getUserMedia. Picking a photo from the gallery keeps the feature usable
   * there instead of dead-ending on an error message.
   */
  async function handleGalleryFile(event) {
    const file = event.target.files?.[0];
    event.target.value = ''; // so choosing the same photo again still fires
    if (!file) return;

    setSending(true);
    setError('');
    try {
      await send(await preparePhoto(file));
    } catch (err) {
      setError(err.message);
      setSending(false);
    }
  }

  async function handleCapture() {
    const video = videoRef.current;
    // The first frames land a moment after the stream attaches. Capturing
    // before that would quietly upload a black rectangle.
    if (!video || !video.videoWidth) {
      setError('The camera is still starting — try again in a moment.');
      return;
    }

    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d')?.drawImage(video, 0, 0);

    // image/jpeg on purpose: the server checks for the JPEG marker, so a
    // browser that answered with PNG would be rejected before it hit the disk.
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY));
    if (!blob) {
      setError('This browser could not encode the frame as a JPEG.');
      return;
    }

    await send(blob);
  }

  return (
    <>
      <button type="button" className={className} onClick={openDialog}>
        <Icon name="camera" size={17} />
        Use phone camera
      </button>

      {open && (
        <Modal title="Take a photo" onClose={closeDialog}>
          <div className="stack">
            {/* Hidden rather than unmounted on error, so the element the
                effect assigns a stream to is always there when a retry
                succeeds. */}
            <div
              style={{
                ...(error ? { display: 'none' } : {}),
                position: 'relative',
                background: '#000',
                borderRadius: 'var(--r-sm)',
                overflow: 'hidden',
                aspectRatio: '4 / 3',
              }}
            >
              <video
                ref={videoRef}
                playsInline
                muted
                autoPlay
                style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
              />
              {starting && (
                <div
                  style={{
                    position: 'absolute',
                    inset: 0,
                    display: 'grid',
                    placeItems: 'center',
                    color: '#fff',
                  }}
                >
                  <Spinner label="Starting camera" />
                </div>
              )}
            </div>

            {error && (
              <div className="notice notice-error" role="alert">
                <Icon name="warning" size={17} />
                <span>{error}</span>
              </div>
            )}

            <p className="muted">
              Hold the packet so the expiry date is readable, then press Capture. Nothing is
              added to your inventory until you approve it on the next screen.
            </p>

            <div className="form-actions">
              {error ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => setAttempt((n) => n + 1)}
                  disabled={starting}
                >
                  Try again
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={handleCapture}
                  disabled={starting || sending}
                >
                  {sending ? <Spinner label="Sending" /> : 'Capture'}
                </button>
              )}

              <input
                ref={galleryRef}
                type="file"
                accept="image/*"
                onChange={handleGalleryFile}
                style={{ display: 'none' }}
              />
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => galleryRef.current?.click()}
                disabled={sending}
              >
                Choose a photo
              </button>

              <button
                type="button"
                className="btn btn-secondary"
                onClick={closeDialog}
                disabled={sending}
              >
                Cancel
              </button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
}
