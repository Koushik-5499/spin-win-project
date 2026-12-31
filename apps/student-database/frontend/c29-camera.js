/**
 * C29 Student Database — Compulsory Camera, Face Visibility, Black-Screen Detection
 * & Firebase Selfie Audit Capture Module
 */

import { initializeApp, getApps, getApp } from 'https://www.gstatic.com/firebasejs/13.3.0/firebase-app.js';
import {
  getFirestore,
  collection,
  addDoc,
  serverTimestamp
} from 'https://www.gstatic.com/firebasejs/13.3.0/firebase-firestore.js';
import {
  getStorage,
  ref,
  uploadBytes,
  getDownloadURL
} from 'https://www.gstatic.com/firebasejs/13.3.0/firebase-storage.js';

const firebaseConfig = window.CUSTOM_FIREBASE_CONFIG || {
  apiKey: "AIzaSyC1JksCTob3MMm9KIr-Apr0g8dWLopI54c",
  authDomain: "spin-win-project.firebaseapp.com",
  databaseURL: "https://spin-win-project-default-rtdb.firebaseio.com",
  projectId: "spin-win-project",
  storageBucket: "spin-win-project.firebasestorage.app",
  messagingSenderId: "420283679910",
  appId: "1:420283679910:web:7359fde469092780082067",
  measurementId: "G-CB34DD16N0"
};

const MEDIAPIPE_BUNDLE_URL = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs';
const MEDIAPIPE_WASM_URL = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm';
const FACE_MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite';

const ANALYSIS_WIDTH = 320;
const ANALYSIS_HEIGHT = 240;
const CHECK_INTERVAL_MS = 400;
const BLACK_FRAME_LIMIT = 3;
const REQUIRED_FACE_FRAMES = 2;
const CONTINUOUS_NO_FACE_LIMIT = 5; // checked every 3rd loop tick (~1.2s * 5 = ~6s)
const MAX_FIREBASE_DATA_URL_LEN = 550000;

let fbApp = null;
let fbDb = null;
let fbStorage = null;
let faceDetectorInstance = null;
let faceDetectorPromise = null;

function ensureFirebaseInit() {
  if (fbDb) return { db: fbDb, storage: fbStorage };
  if (!firebaseConfig || !firebaseConfig.projectId) return { db: null, storage: null };
  try {
    fbApp = getApps().length === 0 ? initializeApp(firebaseConfig) : getApp();
    fbDb = getFirestore(fbApp);
    fbStorage = getStorage(fbApp);
    try {
      fbStorage.maxUploadRetryTime = 3500;
      fbStorage.maxOperationRetryTime = 3500;
    } catch {}
  } catch (err) {
    console.warn('C29 Firebase init warning:', err?.message || err);
  }
  return { db: fbDb, storage: fbStorage };
}

function getPreLoginBrowserTag() {
  const KEY = 'c29_prelogin_tag';
  let tag = sessionStorage.getItem(KEY);
  if (!tag) {
    tag = `PRE-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
    sessionStorage.setItem(KEY, tag);
  }
  return tag;
}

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

async function getFaceDetector() {
  if (faceDetectorInstance) return faceDetectorInstance;
  if (faceDetectorPromise) return faceDetectorPromise;

  faceDetectorPromise = (async () => {
    try {
      const { FilesetResolver, FaceDetector } = await import(MEDIAPIPE_BUNDLE_URL);
      const vision = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_URL);
      const detector = await FaceDetector.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: FACE_MODEL_URL,
          delegate: 'CPU'
        },
        runningMode: 'IMAGE',
        minDetectionConfidence: 0.5
      });

      faceDetectorInstance = {
        detect: async (canvas) => {
          const result = detector.detect(canvas);
          const detections = result?.detections || [];
          return detections.some((d) => {
            const box = d.boundingBox;
            const score = d.categories?.[0]?.score ?? 0;
            return (
              score >= 0.5 &&
              box &&
              box.width >= canvas.width * 0.08 &&
              box.height >= canvas.height * 0.08
            );
          });
        }
      };
      return faceDetectorInstance;
    } catch (err) {
      if (typeof window.FaceDetector === 'function') {
        const nativeDetector = new window.FaceDetector({ fastMode: true, maxDetectedFaces: 3 });
        faceDetectorInstance = {
          detect: async (canvas) => {
            const faces = await nativeDetector.detect(canvas);
            return Array.isArray(faces) && faces.some((f) => {
              const box = f.boundingBox;
              return box && box.width >= canvas.width * 0.08 && box.height >= canvas.height * 0.08;
            });
          }
        };
        return faceDetectorInstance;
      }
      faceDetectorPromise = null;
      throw err;
    }
  })();

  return faceDetectorPromise;
}

function captureCanvasSnapshot(videoEl, maxWidth = 480, quality = 0.7) {
  const vw = videoEl?.videoWidth || 640;
  const vh = videoEl?.videoHeight || 480;
  if (!vw || !vh) return null;

  let w = vw;
  let h = vh;
  if (w > maxWidth) {
    h = Math.max(1, Math.round((vh * maxWidth) / vw));
    w = maxWidth;
  }

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(videoEl, 0, 0, w, h);

  const check = analyzeFrameBrightness(ctx, w, h);
  if (check.isBlackScreen) {
    return { isBlackScreen: true, dataUrl: null };
  }

  let dataUrl = canvas.toDataURL('image/jpeg', quality);
  if (dataUrl.length > MAX_FIREBASE_DATA_URL_LEN) {
    dataUrl = canvas.toDataURL('image/jpeg', 0.5);
  }
  return { isBlackScreen: false, dataUrl };
}

export async function saveC29SelfieToFirebase({
  dataUrl,
  username,
  role,
  actionType,
  searchField,
  searchValue,
  studentName,
  studentRegNo,
  studentClass,
  activitySummary
}) {
  if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
    return { success: false, id: null };
  }

  const { db, storage } = ensureFirebaseInit();
  if (!db) return { success: false, id: null };

  const safeUser = String(username || getPreLoginBrowserTag()).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  const participantId = username ? `C29-${safeUser}` : `C29-PRELOGIN-${safeUser}`;
  const safeAction = String(actionType || 'CAMERA').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32);
  const fileName = `c29_${safeAction.toLowerCase()}_${safeUser}_${Date.now()}.jpg`;
  const storagePath = `visitor_uploads/${participantId}/${fileName}`;
  const uploadedAt = new Date().toISOString();

  let downloadURL = '';
  let fileReference = '';

  if (storage) {
    try {
      const res = await fetch(dataUrl);
      const blob = await res.blob();
      const fileRef = ref(storage, storagePath);
      const uploadResult = await uploadBytes(fileRef, blob, {
        contentType: 'image/jpeg',
        customMetadata: {
          participantId,
          uploadType: 'camera',
          sourceApp: 'c29-student-database',
          capturedAt: uploadedAt
        }
      });
      fileReference = uploadResult?.metadata?.fullPath || storagePath;
      try {
        downloadURL = await getDownloadURL(uploadResult?.ref || fileRef);
      } catch {}
    } catch {
      // Storage unavailable (Spark / 404): store bounded compressed raster DataURL in Firestore
    }
  }

  if (!downloadURL && !fileReference) {
    downloadURL = dataUrl;
    fileReference = dataUrl;
  }

  const payload = {
    participantId,
    fileName,
    ...(downloadURL ? { downloadURL } : {}),
    fileReference,
    uploadType: 'camera',
    uploadedAt,
    consentStatus: 'granted',
    sourceApp: 'c29-student-database',
    actionType: safeAction,
    activitySummary: String(activitySummary || `${safeUser} ${safeAction}`).slice(0, 256),
    ...(username ? { c29Username: String(username).slice(0, 64) } : {}),
    ...(role ? { c29Role: String(role).slice(0, 32) } : {}),
    ...(searchField ? { searchField: String(searchField).slice(0, 64) } : {}),
    ...(searchValue ? { searchValue: String(searchValue).slice(0, 128) } : {}),
    ...(studentName ? { studentName: String(studentName).slice(0, 160) } : {}),
    ...(studentRegNo ? { studentRegNo: String(studentRegNo).slice(0, 64) } : {}),
    ...(studentClass ? { studentClass: String(studentClass).slice(0, 64) } : {})
  };

  try {
    const docRef = await addDoc(collection(db, 'visitor_uploads'), {
      ...payload,
      serverUploadedAt: serverTimestamp()
    });
    return {
      success: true,
      id: docRef.id,
      downloadURL: downloadURL || fileReference,
      fileReference
    };
  } catch (err) {
    console.warn('Firestore C29 selfie save error:', err?.message || err);
    return { success: false, id: null, error: err?.message };
  }
}

/**
 * Controller for both Login Camera Gate and Continuous Student Directory Camera Monitor.
 */
function createLiveCameraController({
  videoEl,
  onStatusChange,
  onBlackScreenStop,
  onFaceVerified,
  onNoFacePause,
  requireContinuousFace = true
}) {
  let stream = null;
  let timer = null;
  let active = false;
  let verified = false;
  let preLoginSaved = false;
  let generation = 0;
  let latestSelfieDataUrl = null;
  let latestCompactSelfieUrl = null;
  let permissionWatcherAttached = false;

  const canvas = document.createElement('canvas');
  canvas.width = ANALYSIS_WIDTH;
  canvas.height = ANALYSIS_HEIGHT;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  function stopStream() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (stream) {
      try {
        stream.getTracks().forEach((t) => t.stop());
      } catch {}
      stream = null;
    }
    if (videoEl) {
      videoEl.srcObject = null;
    }
    active = false;
  }

  function handleStopEvent(reason, badgeText) {
    verified = false;
    stopStream();
    onBlackScreenStop?.(reason, badgeText);
  }

  async function start() {
    stopStream();
    verified = false;
    generation++;
    const gen = generation;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      handleStopEvent(
        'Camera access is not supported in this browser. Live camera with visible face is mandatory.',
        'Unsupported'
      );
      return false;
    }

    onStatusChange?.('Loading face verification...', 'checking');

    let detector;
    try {
      detector = await getFaceDetector();
    } catch {
      handleStopEvent(
        'Face detection model failed to load. Check network access and click Retry Camera.',
        'Model Error'
      );
      return false;
    }

    if (gen !== generation) return false;

    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'user' },
          width: { ideal: 1280 },
          height: { ideal: 720 }
        },
        audio: false
      });
    } catch (err) {
      const denied = err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError';
      handleStopEvent(
        denied
          ? 'Camera permission was denied. Allow Camera access in your browser site settings and click Retry Camera.'
          : `Camera could not start (${err?.message || 'hardware unavailable'}). Ensure no other app is using it and retry.`,
        denied ? 'Denied' : 'Unavailable'
      );
      return false;
    }

    if (gen !== generation) {
      stopStream();
      return false;
    }

    const [track] = stream.getVideoTracks();
    if (!track || track.readyState !== 'live') {
      handleStopEvent('Camera track stopped unexpectedly. Reconnect your camera and retry.', 'Stopped');
      return false;
    }

    track.onended = () => {
      if (gen === generation && active) {
        handleStopEvent('Camera was turned off. Live camera must stay ON to use C29 Student Database.', 'Camera Off');
      }
    };

    if (!permissionWatcherAttached && navigator.permissions?.query) {
      permissionWatcherAttached = true;
      navigator.permissions.query({ name: 'camera' }).then((status) => {
        status.onchange = () => {
          if (status.state !== 'granted') {
            handleStopEvent('Camera permission was revoked. Allow camera access and retry.', 'Denied');
          }
        };
      }).catch(() => {});
    }

    videoEl.srcObject = stream;
    await new Promise((resolve) => {
      videoEl.onloadedmetadata = () => videoEl.play().then(resolve).catch(resolve);
      setTimeout(resolve, 1000);
    });

    let waitTries = 0;
    while ((videoEl.videoWidth === 0 || videoEl.readyState < 2) && waitTries < 25) {
      await new Promise((r) => setTimeout(r, 100));
      waitTries++;
    }

    if (gen !== generation) {
      stopStream();
      return false;
    }

    if (videoEl.videoWidth === 0) {
      handleStopEvent('Black Screen Detected — Camera Stopped! No video signal received.', 'Black Screen');
      return false;
    }

    active = true;
    onStatusChange?.('Checking face...', 'checking');

    // Brief auto-exposure settle
    await new Promise((r) => setTimeout(r, 450));
    if (gen !== generation || !active) return false;

    let blackFrames = 0;
    let faceFrames = 0;
    let noFaceStrikes = 0;
    let tickCount = 0;

    const tick = async () => {
      if (gen !== generation || !active || !stream) return;

      const [liveTrack] = stream.getVideoTracks();
      if (!liveTrack || liveTrack.readyState !== 'live' || liveTrack.muted || videoEl.videoWidth === 0) {
        blackFrames++;
        if (blackFrames >= BLACK_FRAME_LIMIT) {
          handleStopEvent('⛔ Camera hidden or stopped! Access stopped until camera is back on.', 'Stopped');
          return;
        }
        timer = setTimeout(tick, CHECK_INTERVAL_MS);
        return;
      }

      ctx.drawImage(videoEl, 0, 0, ANALYSIS_WIDTH, ANALYSIS_HEIGHT);
      const { isBlackScreen } = analyzeFrameBrightness(ctx, ANALYSIS_WIDTH, ANALYSIS_HEIGHT);

      if (isBlackScreen) {
        blackFrames++;
        faceFrames = 0;
        if (blackFrames >= BLACK_FRAME_LIMIT) {
          handleStopEvent(
            '⛔ Black Screen / Covered Camera Detected — Camera Stopped! Uncover your camera and look at the lens to continue.',
            'Black Screen'
          );
          return;
        }
        onStatusChange?.('Dark / Covered lens detected...', 'error');
        timer = setTimeout(tick, CHECK_INTERVAL_MS);
        return;
      }

      blackFrames = 0;
      tickCount++;

      // Run face detector every frame until verified, then every 3rd tick (~1.2s) to stay lightweight
      if (!verified || (requireContinuousFace && tickCount % 3 === 0)) {
        let hasFace = false;
        try {
          hasFace = await detector.detect(canvas);
        } catch {
          hasFace = false;
        }

        if (gen !== generation || !active) return;

        if (hasFace) {
          noFaceStrikes = 0;
          faceFrames++;
          if (!verified && faceFrames >= REQUIRED_FACE_FRAMES) {
            const fullSnap = captureCanvasSnapshot(videoEl, 480, 0.72);
            const compactSnap = captureCanvasSnapshot(videoEl, 280, 0.62);
            if (!fullSnap || fullSnap.isBlackScreen) {
              handleStopEvent('⛔ Black Screen Detected — Camera Stopped!', 'Black Screen');
              return;
            }
            verified = true;
            latestSelfieDataUrl = fullSnap.dataUrl;
            latestCompactSelfieUrl = compactSnap?.dataUrl || fullSnap.dataUrl;
            onStatusChange?.('Camera ON • Face Verified', 'granted');
            onFaceVerified?.({
              firebaseSelfie: latestSelfieDataUrl,
              compactSelfie: latestCompactSelfieUrl,
              shouldSavePreLogin: !preLoginSaved,
              markPreLoginSaved: () => { preLoginSaved = true; }
            });
          }
        } else {
          faceFrames = 0;
          if (!verified) {
            onStatusChange?.('Face not visible — look at camera', 'error');
          } else if (requireContinuousFace) {
            noFaceStrikes++;
            if (noFaceStrikes >= CONTINUOUS_NO_FACE_LIMIT) {
              verified = false;
              onStatusChange?.('Face hidden — re-verify', 'error');
              onNoFacePause?.('👤 Face not visible! Keep your face clearly in camera view to continue.');
            }
          }
        }
      }

      timer = setTimeout(tick, CHECK_INTERVAL_MS);
    };

    timer = setTimeout(tick, CHECK_INTERVAL_MS);
    return true;
  }

  function captureNow() {
    if (!active || !stream || !verified) {
      return { ok: false, reason: 'Camera verification required before this action.' };
    }
    const [liveTrack] = stream.getVideoTracks();
    if (!liveTrack || liveTrack.readyState !== 'live' || liveTrack.muted) {
      handleStopEvent('⛔ Camera disconnected or muted. Access stopped.', 'Stopped');
      return { ok: false, reason: 'Camera stream disconnected.' };
    }
    const fullSnap = captureCanvasSnapshot(videoEl, 480, 0.72);
    if (!fullSnap || fullSnap.isBlackScreen) {
      handleStopEvent('⛔ Black Screen Detected — Camera Stopped!', 'Black Screen');
      return { ok: false, reason: 'Black screen / covered camera detected.' };
    }
    const compactSnap = captureCanvasSnapshot(videoEl, 280, 0.62);
    latestSelfieDataUrl = fullSnap.dataUrl;
    latestCompactSelfieUrl = compactSnap?.dataUrl || fullSnap.dataUrl;
    return {
      ok: true,
      firebaseSelfie: latestSelfieDataUrl,
      compactSelfie: latestCompactSelfieUrl
    };
  }

  return {
    start,
    stop: stopStream,
    captureNow,
    isVerified: () => verified && active,
    getLatest: () => ({
      firebaseSelfie: latestSelfieDataUrl,
      compactSelfie: latestCompactSelfieUrl
    })
  };
}

window.C29Camera = {
  analyzeFrameBrightness,
  saveC29SelfieToFirebase,
  createLiveCameraController,
  ensureFirebaseInit
};
window.dispatchEvent(new CustomEvent('c29_camera_ready'));
