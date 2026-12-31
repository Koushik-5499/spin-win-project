/**
 * Media Upload Services (Firebase Storage + Client-Side Validation)
 * Uploads Camera Snapshots & Gallery Images to Firebase Storage.
 * Saves verified Storage reference and metadata to Cloud Firestore visitor_uploads
 * ONLY after Storage upload succeeds (no Base64 Firestore fallback).
 */

import {
  storage,
  ref,
  uploadBytes,
  saveVisitorUpload,
  isFirebaseConfigured,
  getOrCreateParticipantId
} from './firebase-config.js';

export const MAX_IMAGE_SIZE_BYTES = 5 * 1024 * 1024; // Strictly < 5 MB
export const ALLOWED_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

const MIME_TO_EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif'
};

function notifyUploadError(message) {
  if (typeof window !== 'undefined' && typeof window.showToast === 'function') {
    window.showToast(message, 'error');
  }
}

function resolveDeps(overrides = {}) {
  return {
    storage: overrides.storage !== undefined ? overrides.storage : storage,
    ref: overrides.ref || ref,
    uploadBytes: overrides.uploadBytes || uploadBytes,
    saveVisitorUpload: overrides.saveVisitorUpload || saveVisitorUpload,
    isFirebaseConfigured: overrides.isFirebaseConfigured || isFirebaseConfigured,
    getOrCreateParticipantId: overrides.getOrCreateParticipantId || getOrCreateParticipantId
  };
}

function buildValidatedGalleryFileName(participantId, timestamp, originalName, mimeType) {
  const expectedExt = MIME_TO_EXT[mimeType] || 'jpg';
  const rawName = String(originalName || `image.${expectedExt}`);
  const dotIdx = rawName.lastIndexOf('.');
  const rawBase = dotIdx > 0 ? rawName.slice(0, dotIdx) : rawName;
  const rawExt = dotIdx > 0 ? rawName.slice(dotIdx + 1).toLowerCase() : '';
  const safeBase = rawBase.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80) || 'image';
  const safeExt = ['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(rawExt) ? rawExt : expectedExt;
  return `gallery_${participantId}_${timestamp}_${safeBase}.${safeExt}`;
}

/**
 * Convert a base64 DataURL to a binary Blob
 */
export async function dataUrlToBlob(dataUrl) {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
    throw new Error('Invalid image DataURL format.');
  }
  const res = await fetch(dataUrl);
  return await res.blob();
}

/**
 * Convert a File object to DataURL for local client-side UI preview only
 */
export function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = (e) => reject(new Error('File read error: ' + (e?.message || 'Unknown error')));
    reader.readAsDataURL(file);
  });
}

/**
 * Upload a captured camera photo to Firebase Storage and record its Storage reference in Firestore.
 * Never falls back to saving Base64 DataURLs in Firestore or localStorage.
 */
export async function uploadCameraCapture(dataUrl, depsOverride = {}) {
  if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
    const msg = 'No valid camera capture image found to upload.';
    notifyUploadError(msg);
    throw new Error(msg);
  }

  const deps = resolveDeps(depsOverride);
  const participantId = deps.getOrCreateParticipantId();
  const timestamp = Date.now();
  const imageBlob = await dataUrlToBlob(dataUrl);
  const contentType = ALLOWED_MIME_TYPES.includes(imageBlob.type) ? imageBlob.type : 'image/jpeg';

  if (!ALLOWED_MIME_TYPES.includes(imageBlob.type || 'image/jpeg')) {
    const msg = `Unsupported camera image type "${imageBlob.type}".`;
    notifyUploadError(msg);
    throw new Error(msg);
  }

  if (imageBlob.size <= 0 || imageBlob.size >= MAX_IMAGE_SIZE_BYTES) {
    const msg = `Camera image size (${(imageBlob.size / (1024 * 1024)).toFixed(2)} MB) must be between 1 byte and 5 MB.`;
    notifyUploadError(msg);
    throw new Error(msg);
  }

  if (!deps.storage || !deps.isFirebaseConfigured()) {
    const msg = 'Firebase Storage is not configured or unavailable. Camera photo was not saved.';
    notifyUploadError(msg);
    throw new Error(msg);
  }

  const ext = MIME_TO_EXT[contentType] || 'jpg';
  const fileName = `selfie_${participantId}_${timestamp}.${ext}`;
  const storagePath = `visitor_uploads/${participantId}/${fileName}`;
  const capturedAt = new Date().toISOString();

  let fileReference;
  try {
    console.log(`🚀 [Firebase Storage] Uploading camera image to ${storagePath}...`);
    const fileRef = deps.ref(deps.storage, storagePath);
    const uploadResult = await deps.uploadBytes(fileRef, imageBlob, {
      contentType,
      customMetadata: {
        participantId,
        uploadType: 'camera',
        capturedAt
      }
    });
    fileReference = uploadResult?.metadata?.fullPath || storagePath;
    console.log('✓ [Firebase Storage] Camera upload completed:', fileReference);
  } catch (err) {
    const msg = `Camera upload failed (${err?.message || 'Storage error'}). Please retry.`;
    console.error('✗ [Firebase Storage] Camera upload failed:', err?.message || err);
    notifyUploadError(msg);
    throw new Error(msg);
  }

  const saveResult = await deps.saveVisitorUpload({
    participantId,
    fileName,
    fileReference,
    uploadType: 'camera',
    uploadedAt: capturedAt,
    consentStatus: 'granted'
  });

  if (!saveResult || saveResult.success === false) {
    const msg = `Upload succeeded in Storage, but saving Firestore metadata failed (${saveResult?.error || 'unknown error'}).`;
    console.error('✗ [Firestore] visitor_uploads save failed:', saveResult?.error);
    notifyUploadError(msg);
    throw new Error(msg);
  }

  return {
    success: true,
    fileName,
    fileReference,
    previewDataUrl: dataUrl,
    uploadType: 'camera',
    isCloudUpload: true,
    firestoreResult: saveResult
  };
}

/**
 * Upload a visitor-selected gallery image to Firebase Storage and record its Storage reference in Firestore.
 * Never falls back to saving Base64 DataURLs in Firestore or localStorage.
 */
export async function uploadGalleryImage(file, depsOverride = {}) {
  if (!file) {
    const msg = 'No gallery file selected.';
    notifyUploadError(msg);
    throw new Error(msg);
  }

  if (!file.type || !ALLOWED_MIME_TYPES.includes(file.type)) {
    const msg = `Invalid file type "${file.type || 'unknown'}". Allowed formats: JPEG, PNG, WEBP, GIF.`;
    notifyUploadError(msg);
    throw new Error(msg);
  }

  if (file.size <= 0 || file.size >= MAX_IMAGE_SIZE_BYTES) {
    const msg = `File size (${(file.size / (1024 * 1024)).toFixed(2)} MB) must be under 5 MB.`;
    notifyUploadError(msg);
    throw new Error(msg);
  }

  const deps = resolveDeps(depsOverride);
  if (!deps.storage || !deps.isFirebaseConfigured()) {
    const msg = 'Firebase Storage is not configured or unavailable. Gallery image was not saved.';
    notifyUploadError(msg);
    throw new Error(msg);
  }

  const participantId = deps.getOrCreateParticipantId();
  const timestamp = Date.now();
  const fileName = buildValidatedGalleryFileName(participantId, timestamp, file.name, file.type);
  const storagePath = `visitor_uploads/${participantId}/${fileName}`;
  const uploadedAt = new Date().toISOString();

  let fileReference;
  try {
    console.log(`🚀 [Firebase Storage] Uploading gallery file to ${storagePath}...`);
    const fileRef = deps.ref(deps.storage, storagePath);
    const uploadResult = await deps.uploadBytes(fileRef, file, {
      contentType: file.type,
      customMetadata: {
        participantId,
        originalName: String(file.name || fileName),
        uploadType: 'gallery',
        uploadedAt
      }
    });
    fileReference = uploadResult?.metadata?.fullPath || storagePath;
    console.log('✓ [Firebase Storage] Gallery upload completed:', fileReference);
  } catch (err) {
    const msg = `Gallery upload failed (${err?.message || 'Storage error'}). Please retry.`;
    console.error('✗ [Firebase Storage] Gallery upload failed:', err?.message || err);
    notifyUploadError(msg);
    throw new Error(msg);
  }

  const saveResult = await deps.saveVisitorUpload({
    participantId,
    fileName: file.name || fileName,
    fileReference,
    uploadType: 'gallery',
    uploadedAt,
    consentStatus: 'granted'
  });

  if (!saveResult || saveResult.success === false) {
    const msg = `Upload succeeded in Storage, but saving Firestore metadata failed (${saveResult?.error || 'unknown error'}).`;
    console.error('✗ [Firestore] visitor_uploads save failed:', saveResult?.error);
    notifyUploadError(msg);
    throw new Error(msg);
  }

  return {
    success: true,
    fileName: file.name || fileName,
    fileReference,
    uploadType: 'gallery',
    isCloudUpload: true,
    firestoreResult: saveResult
  };
}

/**
 * Upload multiple visitor-selected gallery images
 */
export async function uploadMultipleGalleryImages(files, depsOverride = {}) {
  if (!files || files.length === 0) {
    throw new Error('No files selected for upload.');
  }

  const results = [];
  const errors = [];

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    try {
      const res = await uploadGalleryImage(file, depsOverride);
      results.push(res);
    } catch (err) {
      console.error(`Failed to upload ${file.name}:`, err.message);
      errors.push({ fileName: file.name, error: err.message });
    }
  }

  if (results.length === 0 && errors.length > 0) {
    throw new Error(`Upload failed: ${errors[0].error}`);
  }

  return {
    success: true,
    total: files.length,
    uploaded: results.length,
    results,
    errors
  };
}
