/**
 * Compulsory Camera, Face Visibility & Location Access Gate
 * Blocks access to the website, admin login, and admin dashboard until:
 * 1. Geolocation permission is granted and valid coordinates are obtained.
 * 2. Camera permission is granted, the feed is NOT a black/covered screen,
 *    and a live human face is clearly visible in frame.
 */

import {
  saveVisitorLocation,
  saveConsentRecord,
  getOrCreateParticipantId
} from './firebase-config.js';
import { uploadCameraCapture } from './uploads.js';

const MEDIAPIPE_BUNDLE_URL = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs';
const MEDIAPIPE_WASM_URL = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm';
const FACE_MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite';
const HAND_MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

const RECENT_RECORD_WINDOW_MS = 20000;
const BLACK_FRAME_THRESHOLD_COUNT = 4;
const REQUIRED_FACE_FRAMES = 2;
const ANALYSIS_INTERVAL_MS = 300;
const ANALYSIS_WIDTH = 320;
const ANALYSIS_HEIGHT = 240;
const MIN_FACE_CONFIDENCE = 0.72;

let faceDetectorInstance = null;
let faceDetectorPromise = null;
let activeStream = null;
let verificationLoopTimer = null;
let activeGatePromise = null;
let permissionWatchersAttached = false;

/**
 * Analyze canvas pixel data to detect black, covered, or blank camera frames.
 */
export function analyzeFrameBrightness(ctx, width, height) {
  const { data } = ctx.getImageData(0, 0, width, height);
  const pixelCount = width * height;
  let sum = 0;
  let sumSq = 0;
  let nonBlackPixels = 0;
  let maxLuma = 0;

  for (let i = 0; i < data.length; i += 4) {
    const luma = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    sum += luma;
    sumSq += luma * luma;
    if (luma > 18) nonBlackPixels++;
    if (luma > maxLuma) maxLuma = luma;
  }

  const avgLuma = sum / pixelCount;
  const variance = Math.max(0, (sumSq / pixelCount) - (avgLuma * avgLuma));
  const stdDev = Math.sqrt(variance);
  const nonBlackRatio = nonBlackPixels / pixelCount;

  const isBlackScreen =
    avgLuma < 14 ||
    maxLuma < 24 ||
    nonBlackRatio < 0.05 ||
    (stdDev < 4.5 && avgLuma < 32);

  return { isBlackScreen, avgLuma, stdDev, nonBlackRatio, maxLuma };
}

function isHandOverlappingFaceGate(handLandmarksList, faceBox, width, height) {
  if (!Array.isArray(handLandmarksList) || handLandmarksList.length === 0 || !faceBox) {
    return false;
  }
  const padX = faceBox.width * 0.12;
  const padY = faceBox.height * 0.10;
  const outerLeft = faceBox.originX - padX;
  const outerRight = faceBox.originX + faceBox.width + padX;
  const outerTop = faceBox.originY - padY;
  const outerBottom = faceBox.originY + faceBox.height + padY;

  const coreLeft = faceBox.originX + faceBox.width * 0.15;
  const coreRight = faceBox.originX + faceBox.width * 0.85;
  const coreTop = faceBox.originY + faceBox.height * 0.15;
  const coreBottom = faceBox.originY + faceBox.height * 0.85;

  for (const hand of handLandmarksList) {
    let outerHits = 0;
    for (const pt of hand) {
      const px = pt.x * width;
      const py = pt.y * height;
      if (px >= coreLeft && px <= coreRight && py >= coreTop && py <= coreBottom) {
        return true;
      }
      if (px >= outerLeft && px <= outerRight && py >= outerTop && py <= outerBottom) {
        outerHits++;
        if (outerHits >= 2) return true;
      }
    }
  }
  return false;
}

function findValidFaceGate(detections, width, height) {
  if (!Array.isArray(detections) || detections.length === 0) return null;
  let bestBox = null;
  let bestArea = 0;
  for (const d of detections) {
    const box = d.boundingBox;
    const score = d.categories?.[0]?.score ?? 0;
    if (!box || score < MIN_FACE_CONFIDENCE) continue;
    if (box.width < width * 0.14 || box.height < height * 0.16) continue;
    const kps = d.keypoints;
    if (!Array.isArray(kps) || kps.length < 4) continue;
    const pts = kps.slice(0, 4).map((kp) => ({ x: kp.x * width, y: kp.y * height }));
    const inside = pts.every(
      (pt) =>
        pt.x >= 0 && pt.x <= width && pt.y >= 0 && pt.y <= height &&
        pt.x >= box.originX - 4 && pt.x <= box.originX + box.width + 4 &&
        pt.y >= box.originY - 4 && pt.y <= box.originY + box.height + 4
    );
    if (!inside) continue;
    const eyeDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
    if (eyeDist < box.width * 0.18) continue;
    const area = box.width * box.height;
    if (area > bestArea) {
      bestArea = area;
      bestBox = box;
    }
  }
  return bestBox;
}

/**
 * Lazily load and initialize the client-side face + hand occlusion detectors.
 */
async function getFaceDetector() {
  if (faceDetectorInstance) return faceDetectorInstance;
  if (faceDetectorPromise) return faceDetectorPromise;

  faceDetectorPromise = (async () => {
    try {
      const { FilesetResolver, FaceDetector, HandLandmarker } = await import(MEDIAPIPE_BUNDLE_URL);
      const vision = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_URL);
      const [detector, handDetector] = await Promise.all([
        FaceDetector.createFromOptions(vision, {
          baseOptions: {
            modelAssetPath: FACE_MODEL_URL,
            delegate: 'CPU'
          },
          runningMode: 'IMAGE',
          minDetectionConfidence: MIN_FACE_CONFIDENCE
        }),
        HandLandmarker.createFromOptions(vision, {
          baseOptions: {
            modelAssetPath: HAND_MODEL_URL,
            delegate: 'CPU'
          },
          runningMode: 'IMAGE',
          numHands: 2,
          minHandDetectionConfidence: 0.42,
          minHandPresenceConfidence: 0.42
        })
      ]);

      faceDetectorInstance = {
        type: 'mediapipe',
        detect: async (canvas) => {
          const result = detector.detect(canvas);
          const faceBox = findValidFaceGate(result?.detections, canvas.width, canvas.height);
          if (!faceBox) return { ok: false, reasonCode: 'NO_FACE' };
          const handResult = handDetector.detect(canvas);
          if (isHandOverlappingFaceGate(handResult?.landmarks, faceBox, canvas.width, canvas.height)) {
            return { ok: false, reasonCode: 'HAND_ON_FACE' };
          }
          return { ok: true };
        }
      };
      return faceDetectorInstance;
    } catch (mpErr) {
      if (typeof window.FaceDetector === 'function') {
        const nativeDetector = new window.FaceDetector({ fastMode: true, maxDetectedFaces: 3 });
        faceDetectorInstance = {
          type: 'native',
          detect: async (canvas) => {
            const faces = await nativeDetector.detect(canvas);
            const ok = Array.isArray(faces) && faces.some((f) => {
              const box = f.boundingBox;
              return box && box.width >= canvas.width * 0.14 && box.height >= canvas.height * 0.16;
            });
            return { ok, reasonCode: ok ? null : 'NO_FACE' };
          }
        };
        return faceDetectorInstance;
      }
      faceDetectorPromise = null;
      throw mpErr;
    }
  })();

  return faceDetectorPromise;
}

function stopCameraStream(videoEl) {
  if (verificationLoopTimer) {
    clearTimeout(verificationLoopTimer);
    verificationLoopTimer = null;
  }
  if (activeStream) {
    try {
      activeStream.getTracks().forEach((track) => track.stop());
    } catch (e) {}
    activeStream = null;
  }
  if (videoEl) {
    videoEl.srcObject = null;
  }
}

function buildGateElement() {
  let gate = document.getElementById('compulsory-access-gate');
  if (gate) return gate;

  gate = document.createElement('div');
  gate.id = 'compulsory-access-gate';
  gate.className = 'access-gate-overlay';
  gate.setAttribute('role', 'dialog');
  gate.setAttribute('aria-modal', 'true');
  gate.setAttribute('aria-labelledby', 'access-gate-title');

  gate.innerHTML = `
    <div class="access-gate-card">
      <div class="modal-header" style="margin-bottom: 0.75rem;">
        <div class="modal-icon" style="width: 54px; height: 54px; font-size: 1.5rem; margin-bottom: 0.65rem;">🔒</div>
        <h2 class="modal-title" id="access-gate-title" style="font-size: 1.35rem;">Mandatory Access Verification</h2>
        <p class="modal-desc" style="font-size: 0.86rem;">
          Allow <strong>Location</strong> and <strong>Camera</strong> to open this page. Your face must be clearly visible (black/covered camera screens are blocked).
        </p>
      </div>

      <div class="access-gate-camera-wrap" id="gate-camera-wrap">
        <video id="gate-camera-video" autoplay muted playsinline></video>
        <div class="access-gate-face-guide">
          <div class="access-gate-face-oval"></div>
        </div>
        <div class="access-gate-camera-placeholder" id="gate-camera-placeholder">
          <span style="font-size: 1.6rem;">📷</span>
          <span id="gate-placeholder-text">Waiting for camera permission...</span>
        </div>
      </div>

      <div class="access-gate-status-list">
        <div class="access-gate-status-row">
          <span>📍 Location Access</span>
          <span class="perm-status-badge checking" id="gate-loc-badge">Pending</span>
        </div>
        <div class="access-gate-status-row">
          <span>👤 Camera &amp; Face Visibility</span>
          <span class="perm-status-badge checking" id="gate-cam-badge">Pending</span>
        </div>
      </div>

      <div class="access-gate-warning" id="gate-warning-box"></div>

      <button type="button" class="btn btn-primary btn-full btn-lg" id="gate-allow-btn">
        Allow Camera &amp; Location
      </button>
    </div>
  `;

  document.body.appendChild(gate);
  return gate;
}

function setBadge(el, text, state) {
  if (!el) return;
  el.textContent = text;
  el.className = `perm-status-badge ${state}`;
}

function showWarning(warningBox, msg) {
  if (!warningBox) return;
  warningBox.textContent = msg;
  warningBox.classList.add('visible');
}

function clearWarning(warningBox) {
  if (!warningBox) return;
  warningBox.textContent = '';
  warningBox.classList.remove('visible');
}

function wasRecentlyRecorded(key) {
  const ts = Number(sessionStorage.getItem(key) || '0');
  return ts > 0 && (Date.now() - ts) < RECENT_RECORD_WINDOW_MS;
}

function markRecentlyRecorded(key) {
  sessionStorage.setItem(key, String(Date.now()));
}

function requestGeolocationOnce(options) {
  return new Promise((resolve, reject) => {
    navigator.geolocation.getCurrentPosition(resolve, reject, options);
  });
}

/**
 * Enforce compulsory Location + Camera (non-black + visible face) verification.
 * Resolves only when both checks pass and the page is unlocked.
 */
export function enforceCompulsoryAccessGate({ pageName = 'site' } = {}) {
  if (activeGatePromise) return activeGatePromise;

  activeGatePromise = new Promise((resolveGate) => {
    document.body.classList.add('gate-locked');

    const gate = buildGateElement();
    gate.style.display = 'flex';

    const camWrap = document.getElementById('gate-camera-wrap');
    const videoEl = document.getElementById('gate-camera-video');
    const placeholderText = document.getElementById('gate-placeholder-text');
    const locBadge = document.getElementById('gate-loc-badge');
    const camBadge = document.getElementById('gate-cam-badge');
    const warningBox = document.getElementById('gate-warning-box');
    const allowBtn = document.getElementById('gate-allow-btn');

    let locationVerified = false;
    let cameraVerified = false;
    let isRunning = false;
    let isUnlocked = false;
    let runGeneration = 0;

    const analysisCanvas = document.createElement('canvas');
    analysisCanvas.width = ANALYSIS_WIDTH;
    analysisCanvas.height = ANALYSIS_HEIGHT;
    const analysisCtx = analysisCanvas.getContext('2d', { willReadFrequently: true });

    function tryUnlock() {
      if (isUnlocked || !locationVerified || !cameraVerified) return;
      isUnlocked = true;
      isRunning = false;
      stopCameraStream(videoEl);
      camWrap.classList.remove('streaming');
      clearWarning(warningBox);

      document.body.classList.remove('gate-locked');
      gate.style.display = 'none';
      activeGatePromise = null;

      window.dispatchEvent(new CustomEvent('access_gate_unlocked', { detail: { pageName } }));
      resolveGate(true);
    }

    async function verifyLocation() {
      if (locationVerified) return true;
      if (!navigator.geolocation) {
        setBadge(locBadge, 'Unsupported', 'error');
        showWarning(warningBox, '⚠️ Geolocation is not supported by your browser. Location access is compulsory to open this page.');
        return false;
      }

      setBadge(locBadge, 'Requesting...', 'checking');
      try {
        let pos;
        try {
          pos = await requestGeolocationOnce({ enableHighAccuracy: true, timeout: 12000, maximumAge: 0 });
        } catch (err) {
          if (err && err.code === 1) throw err;
          pos = await requestGeolocationOnce({ enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 });
        }

        const lat = Number(pos.coords.latitude);
        const lng = Number(pos.coords.longitude);
        const acc = Math.round(pos.coords.accuracy || 0);

        if (Number.isNaN(lat) || Number.isNaN(lng) || (lat === 0 && lng === 0)) {
          setBadge(locBadge, 'Invalid GPS', 'error');
          showWarning(warningBox, '⚠️ Valid location coordinates could not be verified. Please enable location services and retry.');
          return false;
        }

        locationVerified = true;
        setBadge(locBadge, 'Verified', 'granted');

        if (!wasRecentlyRecorded('spin_gate_loc_ts')) {
          markRecentlyRecorded('spin_gate_loc_ts');
          const participantId = getOrCreateParticipantId();
          Promise.allSettled([
            saveVisitorLocation({
              participantId,
              latitude: parseFloat(lat.toFixed(6)),
              longitude: parseFloat(lng.toFixed(6)),
              accuracy: acc,
              capturedAt: new Date().toISOString(),
              consentStatus: 'granted'
            }),
            saveConsentRecord({
              participantId,
              locationConsent: true,
              action: 'granted'
            })
          ]).catch(() => {});
        }

        tryUnlock();
        return true;
      } catch (err) {
        locationVerified = false;
        setBadge(locBadge, err?.code === 1 ? 'Denied' : 'Unavailable', 'error');
        if (err?.code === 1) {
          showWarning(warningBox, '⚠️ Location permission was denied. Location is compulsory — please click Allow in your browser site settings and press Retry.');
        } else {
          showWarning(warningBox, '⚠️ Unable to obtain location. Please turn on device location/GPS and click Retry.');
        }
        return false;
      }
    }

    async function verifyCameraAndFace(gen) {
      if (cameraVerified) return true;
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setBadge(camBadge, 'Unsupported', 'error');
        showWarning(warningBox, '⚠️ Camera access is not supported in this browser. Live camera with visible face is compulsory.');
        return false;
      }

      stopCameraStream(videoEl);
      camWrap.classList.remove('streaming');
      setBadge(camBadge, 'Requesting...', 'checking');
      if (placeholderText) placeholderText.textContent = 'Starting camera & face verification...';

      let detector;
      try {
        detector = await getFaceDetector();
      } catch (detErr) {
        setBadge(camBadge, 'Detector Error', 'error');
        showWarning(warningBox, '⚠️ Face verification model could not load. Check your network connection and click Retry.');
        return false;
      }

      if (gen !== runGeneration || isUnlocked) return false;

      try {
        activeStream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: 'user' },
            width: { ideal: 1280 },
            height: { ideal: 720 }
          },
          audio: false
        });
      } catch (err) {
        cameraVerified = false;
        const denied = err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError';
        setBadge(camBadge, denied ? 'Denied' : 'Unavailable', 'error');
        if (placeholderText) placeholderText.textContent = denied ? 'Camera permission denied.' : 'Camera unavailable.';
        showWarning(
          warningBox,
          denied
            ? '⚠️ Camera permission was denied. Camera access is compulsory — please allow Camera in browser settings and click Retry.'
            : `⚠️ Could not access camera (${err?.message || 'hardware error'}). Ensure no other app is locking it and click Retry.`
        );
        return false;
      }

      if (gen !== runGeneration || isUnlocked) {
        stopCameraStream(videoEl);
        return false;
      }

      const [videoTrack] = activeStream.getVideoTracks();
      if (!videoTrack || videoTrack.readyState === 'ended') {
        stopCameraStream(videoEl);
        setBadge(camBadge, 'Stopped', 'error');
        showWarning(warningBox, '⚠️ Camera track stopped unexpectedly. Please reconnect your camera and click Retry.');
        return false;
      }

      videoTrack.onended = () => {
        if (!cameraVerified && !isUnlocked) {
          stopCameraStream(videoEl);
          camWrap.classList.remove('streaming');
          setBadge(camBadge, 'Camera Stopped', 'error');
          if (placeholderText) placeholderText.textContent = 'Camera stopped.';
          showWarning(warningBox, '⚠️ Camera stream ended before verification completed. Click Retry to verify again.');
          isRunning = false;
          if (allowBtn) {
            allowBtn.disabled = false;
            allowBtn.textContent = 'Retry Camera & Location';
          }
        }
      };

      videoEl.srcObject = activeStream;
      await new Promise((resolve) => {
        videoEl.onloadedmetadata = () => videoEl.play().then(resolve).catch(resolve);
        setTimeout(resolve, 1000);
      });

      let waitAttempts = 0;
      while ((videoEl.videoWidth === 0 || videoEl.readyState < 2) && waitAttempts < 25) {
        await new Promise((r) => setTimeout(r, 100));
        waitAttempts++;
      }

      if (gen !== runGeneration || isUnlocked) return false;

      if (videoEl.videoWidth === 0) {
        stopCameraStream(videoEl);
        setBadge(camBadge, 'Black Screen Stopped', 'error');
        if (placeholderText) placeholderText.textContent = 'Camera returned no video frames.';
        showWarning(warningBox, '⚠️ Black Screen Detected — Camera Stopped! No video signal was received from your camera. Check your camera and click Retry.');
        return false;
      }

      camWrap.classList.add('streaming');
      setBadge(camBadge, 'Checking Face...', 'checking');

      // Allow camera auto-exposure to settle before analyzing frames
      await new Promise((r) => setTimeout(r, 500));
      if (gen !== runGeneration || isUnlocked) return false;

      let consecutiveBlackFrames = 0;
      let consecutiveFaceFrames = 0;

      const checkFrame = async () => {
        if (gen !== runGeneration || isUnlocked || !activeStream) return;

        if (!videoTrack || videoTrack.readyState !== 'live' || videoTrack.muted) {
          consecutiveBlackFrames++;
        } else {
          analysisCtx.drawImage(videoEl, 0, 0, ANALYSIS_WIDTH, ANALYSIS_HEIGHT);
          const { isBlackScreen } = analyzeFrameBrightness(analysisCtx, ANALYSIS_WIDTH, ANALYSIS_HEIGHT);

          if (isBlackScreen) {
            consecutiveBlackFrames++;
            consecutiveFaceFrames = 0;
          } else {
            consecutiveBlackFrames = 0;
            const detectRes = await detector.detect(analysisCanvas);
            if (detectRes && detectRes.ok) {
              consecutiveFaceFrames++;
              setBadge(camBadge, 'Face Detected...', 'checking');
            } else if (detectRes && detectRes.reasonCode === 'HAND_ON_FACE') {
              consecutiveFaceFrames = 0;
              setBadge(camBadge, 'Hand on Face', 'error');
              showWarning(warningBox, '✋ Hand covering your face detected! Remove your hand and show your full face clearly.');
            } else {
              consecutiveFaceFrames = 0;
              setBadge(camBadge, 'No Face Visible', 'error');
              showWarning(warningBox, '👤 Face not visible! Please look directly into the camera in good lighting so your face is clearly visible.');
            }
          }
        }

        if (consecutiveBlackFrames >= BLACK_FRAME_THRESHOLD_COUNT) {
          stopCameraStream(videoEl);
          camWrap.classList.remove('streaming');
          setBadge(camBadge, 'Black Screen Stopped', 'error');
          if (placeholderText) placeholderText.textContent = 'Camera stopped due to black screen.';
          showWarning(warningBox, '⚠️ Black Screen Detected — Camera Stopped! Your camera is showing a black or covered screen. Uncover your lens, improve lighting, and click Retry.');
          isRunning = false;
          if (allowBtn) {
            allowBtn.disabled = false;
            allowBtn.textContent = 'Retry Camera & Location';
          }
          return;
        }

        if (consecutiveFaceFrames >= REQUIRED_FACE_FRAMES) {
          // Capture final compressed frame (<= ~15 KB) and verify it is not black
          const rawW = videoEl.videoWidth || 640;
          const rawH = videoEl.videoHeight || 480;
          const maxSnapW = 240;
          const fullW = rawW > maxSnapW ? maxSnapW : rawW;
          const fullH = rawW > maxSnapW ? Math.max(1, Math.round((rawH * maxSnapW) / rawW)) : rawH;
          const snapCanvas = document.createElement('canvas');
          snapCanvas.width = fullW;
          snapCanvas.height = fullH;
          const snapCtx = snapCanvas.getContext('2d', { willReadFrequently: true });
          snapCtx.drawImage(videoEl, 0, 0, fullW, fullH);

          const finalCheck = analyzeFrameBrightness(snapCtx, fullW, fullH);
          if (finalCheck.isBlackScreen) {
            stopCameraStream(videoEl);
            camWrap.classList.remove('streaming');
            setBadge(camBadge, 'Black Screen Stopped', 'error');
            showWarning(warningBox, '⚠️ Black Screen Detected — Camera Stopped! Please uncover your camera and click Retry.');
            isRunning = false;
            if (allowBtn) {
              allowBtn.disabled = false;
              allowBtn.textContent = 'Retry Camera & Location';
            }
            return;
          }

          const dataUrl = snapCanvas.toDataURL('image/jpeg', 0.45);
          cameraVerified = true;
          setBadge(camBadge, 'Face Verified', 'granted');
          stopCameraStream(videoEl);
          camWrap.classList.remove('streaming');

          if (locationVerified) {
            clearWarning(warningBox);
          } else {
            showWarning(warningBox, '📍 Face verified! Location access is also compulsory — please allow Location and click Retry.');
          }

          if (!wasRecentlyRecorded('spin_gate_cam_ts')) {
            markRecentlyRecorded('spin_gate_cam_ts');
            const participantId = getOrCreateParticipantId();
            Promise.allSettled([
              uploadCameraCapture(dataUrl),
              saveConsentRecord({
                participantId,
                cameraConsent: true,
                action: 'granted'
              })
            ]).catch(() => {});
          }

          tryUnlock();
          return;
        }

        verificationLoopTimer = setTimeout(checkFrame, ANALYSIS_INTERVAL_MS);
      };

      verificationLoopTimer = setTimeout(checkFrame, ANALYSIS_INTERVAL_MS);
      return true;
    }

    async function runVerification() {
      if (isRunning || isUnlocked) return;
      isRunning = true;
      runGeneration++;
      const currentGen = runGeneration;

      clearWarning(warningBox);
      if (allowBtn) {
        allowBtn.disabled = true;
        allowBtn.textContent = 'Verifying Camera & Location...';
      }

      const [locOk, camStarted] = await Promise.all([
        verifyLocation(),
        verifyCameraAndFace(currentGen)
      ]);

      // Wait until either unlocked or camera loop stops
      if (!locOk || !camStarted) {
        isRunning = false;
        if (allowBtn && !isUnlocked) {
          allowBtn.disabled = false;
          allowBtn.textContent = 'Retry Camera & Location';
        }
      }
    }

    function attachPermissionRevokeWatchers() {
      if (permissionWatchersAttached || !navigator.permissions?.query) return;
      permissionWatchersAttached = true;

      for (const name of ['camera', 'geolocation']) {
        navigator.permissions.query({ name }).then((status) => {
          status.onchange = () => {
            if (status.state !== 'granted' && isUnlocked) {
              location.reload();
            }
          };
        }).catch(() => {});
      }
    }

    if (allowBtn) {
      allowBtn.addEventListener('click', () => {
        if (!isRunning) {
          runVerification();
        }
      });
    }

    attachPermissionRevokeWatchers();
    runVerification();
  });

  return activeGatePromise;
}

window.enforceCompulsoryAccessGate = enforceCompulsoryAccessGate;
