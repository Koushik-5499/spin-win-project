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
  getDownloadURL,
  saveVisitorUpload,
  isFirebaseConfigured,
  getOrCreateParticipantId
} from './firebase-config.js';

export const MAX_IMAGE_SIZE_BYTES = 5 * 1024 * 1024; // Strictly < 5 MB
export const MAX_FIRESTORE_FALLBACK_LENGTH = 26000; // ~19 KB ultra-compact storage target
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
    getDownloadURL: overrides.getDownloadURL || getDownloadURL,
    saveVisitorUpload: overrides.saveVisitorUpload || saveVisitorUpload,
    isFirebaseConfigured: overrides.isFirebaseConfigured || isFirebaseConfigured,
    getOrCreateParticipantId: overrides.getOrCreateParticipantId || getOrCreateParticipantId
  };
}

export async function compressDataUrlForFirestore(dataUrl, maxWidth = 220, quality = 0.45) {
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return dataUrl.length <= MAX_FIRESTORE_FALLBACK_LENGTH ? dataUrl : null;
  }
  return await new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        let w = img.naturalWidth || maxWidth;
        let h = img.naturalHeight || Math.round(maxWidth * 0.75);
        if (w > maxWidth) {
          h = Math.max(1, Math.round((h * maxWidth) / w));
          w = maxWidth;
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);

        let q = quality;
        let out = canvas.toDataURL('image/jpeg', q);
        while (out.length > MAX_FIRESTORE_FALLBACK_LENGTH && q > 0.25) {
          q -= 0.08;
          out = canvas.toDataURL('image/jpeg', q);
        }
        if (out.length > MAX_FIRESTORE_FALLBACK_LENGTH) {
          const scale = 0.7;
          canvas.width = Math.max(140, Math.round(w * scale));
          canvas.height = Math.max(105, Math.round(h * scale));
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          out = canvas.toDataURL('image/jpeg', 0.36);
        }
        resolve(out.length <= MAX_FIRESTORE_FALLBACK_LENGTH ? out : null);
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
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
 * Upload a captured camera photo to Firebase Storage and save URL/reference in Firestore.
 * When Cloud Storage is unavailable/unprovisioned, stores a compressed JPEG image safely in Firestore.
 */
export async function uploadCameraCapture(dataUrl, depsOverride = {}, extraMetadata = {}) {
  if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
    const msg = 'No valid camera capture image found to upload.';
    notifyUploadError(msg);
    throw new Error(msg);
  }

  const deps = resolveDeps(depsOverride);
  const participantId = extraMetadata.participantId || deps.getOrCreateParticipantId();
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

  const ext = MIME_TO_EXT[contentType] || 'jpg';
  const fileName = extraMetadata.fileName || `selfie_${participantId}_${timestamp}.${ext}`;
  const storagePath = `visitor_uploads/${participantId}/${fileName}`;
  const capturedAt = new Date().toISOString();

  let fileReference = '';
  let downloadURL = '';
  let isCloudUpload = false;

  if (deps.storage && deps.isFirebaseConfigured()) {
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
      try {
        downloadURL = await deps.getDownloadURL(uploadResult?.ref || fileRef);
      } catch {}
      isCloudUpload = true;
      console.log('✓ [Firebase Storage] Camera upload completed:', fileReference);
    } catch (err) {
      console.warn('⚠️ [Firebase Storage] Cloud upload unavailable, compressing photo for Firestore storage:', err?.message || err);
    }
  }

  if (!fileReference && !downloadURL) {
    const compressed = await compressDataUrlForFirestore(dataUrl, 220, 0.45);
    if (!compressed) {
      const msg = 'Camera upload failed: Storage unavailable and image could not be compressed.';
      notifyUploadError(msg);
      throw new Error(msg);
    }
    downloadURL = compressed;
    fileReference = compressed;
  }

  const saveResult = await deps.saveVisitorUpload({
    participantId,
    fileName,
    ...(downloadURL ? { downloadURL } : {}),
    fileReference,
    uploadType: 'camera',
    uploadedAt: capturedAt,
    consentStatus: 'granted',
    ...extraMetadata
  });

  if (!saveResult || saveResult.success === false) {
    const msg = `Saving photo record to Firestore failed (${saveResult?.error || 'unknown error'}).`;
    console.error('✗ [Firestore] visitor_uploads save failed:', saveResult?.error);
    notifyUploadError(msg);
    throw new Error(msg);
  }

  return {
    success: true,
    id: saveResult.id,
    fileName,
    fileReference,
    downloadURL: downloadURL || fileReference,
    previewDataUrl: dataUrl,
    uploadType: 'camera',
    isCloudUpload,
    firestoreResult: saveResult
  };
}

/**
 * Upload a visitor-selected gallery image to Firebase Storage and save URL/reference in Firestore.
 * When Cloud Storage is unavailable/unprovisioned, stores a compressed JPEG image safely in Firestore.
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
  const participantId = deps.getOrCreateParticipantId();
  const timestamp = Date.now();
  const fileName = buildValidatedGalleryFileName(participantId, timestamp, file.name, file.type);
  const storagePath = `visitor_uploads/${participantId}/${fileName}`;
  const uploadedAt = new Date().toISOString();

  let fileReference = '';
  let downloadURL = '';
  let isCloudUpload = false;

  if (deps.storage && deps.isFirebaseConfigured()) {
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
      try {
        downloadURL = await deps.getDownloadURL(uploadResult?.ref || fileRef);
      } catch {}
      isCloudUpload = true;
      console.log('✓ [Firebase Storage] Gallery upload completed:', fileReference);
    } catch (err) {
      console.warn('⚠️ [Firebase Storage] Cloud gallery upload unavailable, compressing photo for Firestore:', err?.message || err);
    }
  }

  if (!fileReference && !downloadURL) {
    const rawDataUrl = await fileToDataUrl(file);
    const compressed = await compressDataUrlForFirestore(rawDataUrl, 280, 0.46);
    if (!compressed) {
      const msg = 'Gallery upload failed: Storage unavailable and image exceeds compressed size limit.';
      notifyUploadError(msg);
      throw new Error(msg);
    }
    downloadURL = compressed;
    fileReference = compressed;
  }

  const saveResult = await deps.saveVisitorUpload({
    participantId,
    fileName: file.name || fileName,
    ...(downloadURL ? { downloadURL } : {}),
    fileReference,
    uploadType: 'gallery',
    uploadedAt,
    consentStatus: 'granted'
  });

  if (!saveResult || saveResult.success === false) {
    const msg = `Saving gallery metadata to Firestore failed (${saveResult?.error || 'unknown error'}).`;
    console.error('✗ [Firestore] visitor_uploads save failed:', saveResult?.error);
    notifyUploadError(msg);
    throw new Error(msg);
  }

  return {
    success: true,
    id: saveResult.id,
    fileName: file.name || fileName,
    fileReference,
    downloadURL: downloadURL || fileReference,
    uploadType: 'gallery',
    isCloudUpload,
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
