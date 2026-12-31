const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { registerHooks } = require("node:module");
const { pathToFileURL } = require("node:url");

const PROJECT_ID = "spin-win-project";
const BUCKET = `${PROJECT_ID}.firebasestorage.app`;
const FIRESTORE_HOST = process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8088";
const STORAGE_HOST = process.env.FIREBASE_STORAGE_EMULATOR_HOST || "127.0.0.1:9199";
const FIRESTORE_BASE = `http://${FIRESTORE_HOST}/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
const STORAGE_BASE = `http://${STORAGE_HOST}/v0/b/${BUCKET}/o`;

function base64Url(obj) {
  return Buffer.from(JSON.stringify(obj))
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function makeMockJwt({ uid, email, emailVerified }) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url({ alg: "none", typ: "JWT" });
  const payload = base64Url({
    iss: `https://securetoken.google.com/${PROJECT_ID}`,
    aud: PROJECT_ID,
    auth_time: now,
    user_id: uid,
    sub: uid,
    iat: now,
    exp: now + 3600,
    email,
    email_verified: emailVerified,
    firebase: { sign_in_provider: emailVerified ? "google.com" : "password" }
  });
  return `${header}.${payload}.`;
}

const ADMIN_TOKEN = makeMockJwt({
  uid: "admin-uid-1",
  email: "koushik02075499@gmail.com",
  emailVerified: true
});

const UNVERIFIED_ADMIN_TOKEN = makeMockJwt({
  uid: "unverified-uid-1",
  email: "koushik02075499@gmail.com",
  emailVerified: false
});

const ORDINARY_USER_A_TOKEN = makeMockJwt({
  uid: "ordinary-uid-a",
  email: "user.a@gmail.com",
  emailVerified: true
});

const ORDINARY_USER_B_TOKEN = makeMockJwt({
  uid: "ordinary-uid-b",
  email: "user.b@gmail.com",
  emailVerified: true
});

async function uploadResumableToStorage(objectPath, bytesBuffer, contentType, customMetadata = {}, token = null) {
  const startRes = await fetch(`${STORAGE_BASE}?name=${encodeURIComponent(objectPath)}`, {
    method: "POST",
    headers: {
      "X-Goog-Upload-Protocol": "resumable",
      "X-Goog-Upload-Command": "start",
      "X-Goog-Upload-Header-Content-Type": contentType,
      "X-Goog-Upload-Header-Content-Length": String(bytesBuffer.length),
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify({
      name: objectPath,
      contentType,
      metadata: customMetadata
    })
  });

  if (!startRes.ok) {
    const text = await startRes.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: startRes.status, text, json };
  }

  const uploadUrl = startRes.headers.get("x-goog-upload-url");
  const finRes = await fetch(uploadUrl, {
    method: "POST",
    headers: {
      "X-Goog-Upload-Command": "upload, finalize",
      "X-Goog-Upload-Offset": "0",
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: bytesBuffer
  });
  const text = await finRes.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: finRes.status, text, json };
}

async function getStorageObject(objectPath, token = null, altMedia = false) {
  const suffix = altMedia ? "?alt=media" : "";
  const res = await fetch(`${STORAGE_BASE}/${encodeURIComponent(objectPath)}${suffix}`, {
    method: "GET",
    headers: token ? { Authorization: `Bearer ${token}` } : {}
  });
  const text = await res.text();
  return { status: res.status, text };
}

async function listStorageObjects(prefix, token = null) {
  const res = await fetch(`${STORAGE_BASE}?prefix=${encodeURIComponent(prefix)}`, {
    method: "GET",
    headers: token ? { Authorization: `Bearer ${token}` } : {}
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

async function deleteStorageObject(objectPath, token = null) {
  const res = await fetch(`${STORAGE_BASE}/${encodeURIComponent(objectPath)}`, {
    method: "DELETE",
    headers: token ? { Authorization: `Bearer ${token}` } : {}
  });
  return { status: res.status };
}

async function listFirestoreDocs(collectionName, token = null) {
  const res = await fetch(`${FIRESTORE_BASE}/${collectionName}`, {
    method: "GET",
    headers: token ? { Authorization: `Bearer ${token}` } : {}
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

const VALID_JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const VALID_PATH_A = "visitor_uploads/PART-TEST-AAAA/selfie_PART-TEST-AAAA_1001.jpg";
const VALID_PATH_B = "visitor_uploads/PART-TEST-BBBB/gallery_PART-TEST-BBBB_1002_photo.png";

test("Storage rules allow valid visitor image upload and block invalid formats, oversized files, and bad paths", async () => {
  // 1. Valid JPEG upload
  const okRes = await uploadResumableToStorage(
    VALID_PATH_A,
    VALID_JPEG_BYTES,
    "image/jpeg",
    { participantId: "PART-TEST-AAAA", uploadType: "camera" }
  );
  assert.equal(okRes.status, 200, okRes.text);
  assert.equal(okRes.json.name, VALID_PATH_A);

  // 2. Valid PNG upload for participant B
  const okPng = await uploadResumableToStorage(
    VALID_PATH_B,
    VALID_JPEG_BYTES,
    "image/png",
    { participantId: "PART-TEST-BBBB", uploadType: "gallery" },
    ORDINARY_USER_B_TOKEN
  );
  assert.equal(okPng.status, 200, okPng.text);

  // 3. Invalid MIME types rejected (text/plain, application/javascript, image/svg+xml)
  for (const badMime of ["text/plain", "application/javascript", "image/svg+xml"]) {
    const badMimeRes = await uploadResumableToStorage(
      "visitor_uploads/PART-TEST-AAAA/selfie_PART-TEST-AAAA_bad.jpg",
      Buffer.from("not-an-image"),
      badMime,
      { participantId: "PART-TEST-AAAA", uploadType: "camera" }
    );
    assert.equal(badMimeRes.status, 403, `Expected 403 for MIME ${badMime}, got ${badMimeRes.status}`);
  }

  // 4. Oversized file (>= 5 MB) rejected
  const fiveMbExact = Buffer.alloc(5 * 1024 * 1024, 0x41);
  const oversizeRes = await uploadResumableToStorage(
    "visitor_uploads/PART-TEST-AAAA/selfie_PART-TEST-AAAA_big.jpg",
    fiveMbExact,
    "image/jpeg",
    { participantId: "PART-TEST-AAAA", uploadType: "camera" }
  );
  assert.equal(oversizeRes.status, 403, `Expected 403 for 5MB upload, got ${oversizeRes.status}`);

  // 5. Overwriting an existing object as visitor/ordinary user rejected
  const overwriteRes = await uploadResumableToStorage(
    VALID_PATH_A,
    VALID_JPEG_BYTES,
    "image/jpeg",
    { participantId: "PART-TEST-AAAA", uploadType: "camera" },
    ORDINARY_USER_A_TOKEN
  );
  assert.equal(overwriteRes.status, 403, `Expected 403 on overwrite, got ${overwriteRes.status}`);

  // 6. Metadata participantId mismatch rejected
  const mismatchRes = await uploadResumableToStorage(
    "visitor_uploads/PART-TEST-AAAA/selfie_PART-TEST-AAAA_spoof.jpg",
    VALID_JPEG_BYTES,
    "image/jpeg",
    { participantId: "PART-OTHER-9999", uploadType: "camera" }
  );
  assert.equal(mismatchRes.status, 403);

  // 7. Unspecified Storage path rejected even for authenticated admin
  const wildcardPathRes = await uploadResumableToStorage(
    "private_backups/secret.jpg",
    VALID_JPEG_BYTES,
    "image/jpeg",
    { participantId: "PART-TEST-AAAA", uploadType: "camera" },
    ADMIN_TOKEN
  );
  assert.equal(wildcardPathRes.status, 403);
});

test("Storage rules deny ordinary user, cross-user, anonymous, and unverified-admin read/list/delete; allow verified admin", async () => {
  // Anonymous cannot get, download, list, or delete
  assert.equal((await getStorageObject(VALID_PATH_A)).status, 403);
  assert.equal((await getStorageObject(VALID_PATH_A, null, true)).status, 403);
  assert.equal((await listStorageObjects("visitor_uploads/")).status, 403);
  assert.equal((await deleteStorageObject(VALID_PATH_A)).status, 403);

  // Ordinary User A cannot read/list/delete Participant A or Cross-User Participant B uploads
  assert.equal((await getStorageObject(VALID_PATH_A, ORDINARY_USER_A_TOKEN)).status, 403);
  assert.equal((await getStorageObject(VALID_PATH_B, ORDINARY_USER_A_TOKEN, true)).status, 403);
  assert.equal((await listStorageObjects("visitor_uploads/", ORDINARY_USER_A_TOKEN)).status, 403);
  assert.equal((await deleteStorageObject(VALID_PATH_B, ORDINARY_USER_A_TOKEN)).status, 403);

  // Unverified email claiming admin address is denied
  assert.equal((await getStorageObject(VALID_PATH_A, UNVERIFIED_ADMIN_TOKEN)).status, 403);
  assert.equal((await listStorageObjects("visitor_uploads/", UNVERIFIED_ADMIN_TOKEN)).status, 403);

  // Verified administrator koushik02075499@gmail.com CAN get, download, list, and delete
  const adminGet = await getStorageObject(VALID_PATH_A, ADMIN_TOKEN);
  assert.equal(adminGet.status, 200, adminGet.text);
  const adminMedia = await getStorageObject(VALID_PATH_A, ADMIN_TOKEN, true);
  assert.equal(adminMedia.status, 200);
  const adminList = await listStorageObjects("visitor_uploads/", ADMIN_TOKEN);
  assert.equal(adminList.status, 200);
  assert.ok(Array.isArray(adminList.json.items) && adminList.json.items.length >= 2);
  const adminDel = await deleteStorageObject(VALID_PATH_B, ADMIN_TOKEN);
  assert.equal(adminDel.status, 204);
});

test("Real uploads.js + firebase-config.js pipeline rejects Base64 fallback, handles failures cleanly, and writes Firestore only after Storage succeeds", async () => {
  const storageStubSource = `
    export function getStorage() { return { kind: 'emulator-storage' }; }
    export function ref(storage, objectPath) { return { storage, fullPath: objectPath }; }
    export function uploadString() {}
    export async function uploadBytes(fileRef, data, options = {}) {
      const ab = await data.arrayBuffer();
      const buf = Buffer.from(ab);
      const startRes = await fetch('${STORAGE_BASE}?name=' + encodeURIComponent(fileRef.fullPath), {
        method: 'POST',
        headers: {
          'X-Goog-Upload-Protocol': 'resumable',
          'X-Goog-Upload-Command': 'start',
          'X-Goog-Upload-Header-Content-Type': options.contentType || 'application/octet-stream',
          'X-Goog-Upload-Header-Content-Length': String(buf.length),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          name: fileRef.fullPath,
          contentType: options.contentType || 'application/octet-stream',
          metadata: options.customMetadata || {}
        })
      });
      if (!startRes.ok) {
        throw new Error('Storage start HTTP ' + startRes.status + ': ' + await startRes.text());
      }
      const uploadUrl = startRes.headers.get('x-goog-upload-url');
      const finRes = await fetch(uploadUrl, {
        method: 'POST',
        headers: {
          'X-Goog-Upload-Command': 'upload, finalize',
          'X-Goog-Upload-Offset': '0'
        },
        body: buf
      });
      if (!finRes.ok) {
        throw new Error('Storage finalize HTTP ' + finRes.status + ': ' + await finRes.text());
      }
      const json = await finRes.json();
      return { ref: fileRef, metadata: { fullPath: json.name } };
    }
    export async function getDownloadURL(fileRef) {
      return '${STORAGE_BASE}/' + encodeURIComponent(fileRef.fullPath) + '?alt=media';
    }
  `;

  const firestoreStubSource = `
    export function getFirestore() { return { kind: 'emulator-firestore' }; }
    export function collection(db, name) { return { db, name }; }
    export function serverTimestamp() { return { __serverTimestamp: true }; }
    export async function addDoc(colRef, data) {
      const docId = 'doc_' + Date.now() + '_' + Math.random().toString(16).slice(2, 8);
      const docName = 'projects/${PROJECT_ID}/databases/(default)/documents/' + colRef.name + '/' + docId;
      const fields = {};
      const transforms = [];
      for (const [k, v] of Object.entries(data)) {
        if (v && v.__serverTimestamp) {
          transforms.push({ fieldPath: k, setToServerValue: 'REQUEST_TIME' });
        } else if (typeof v === 'string') {
          fields[k] = { stringValue: v };
        } else if (typeof v === 'boolean') {
          fields[k] = { booleanValue: v };
        } else if (typeof v === 'number') {
          fields[k] = { doubleValue: v };
        }
      }
      const res = await fetch('${FIRESTORE_BASE}:commit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          writes: [{
            update: { name: docName, fields },
            currentDocument: { exists: false },
            updateTransforms: transforms
          }]
        })
      });
      if (!res.ok) {
        const err = await res.text();
        throw new Error('Firestore HTTP ' + res.status + ': ' + err);
      }
      return { id: docId };
    }
    export async function getDocs() { return { forEach() {} }; }
    export function doc() {}
    export async function updateDoc() {}
    export function query() {}
    export function orderBy() {}
    export function limit() {}
    export function where() {}
    export function onSnapshot() {}
  `;

  const appStubSource = `
    export function initializeApp(cfg) { return { options: cfg }; }
    export function getApps() { return []; }
    export function getApp() { return {}; }
  `;
  const analyticsStubSource = `export function getAnalytics() { return null; }`;
  const authStubSource = `
    export function getAuth() { return {}; }
    export function signInWithEmailAndPassword() {}
    export function createUserWithEmailAndPassword() {}
    export function signInWithPopup() {}
    export class GoogleAuthProvider {}
    export function signOut() {}
    export function onAuthStateChanged() {}
    export const browserLocalPersistence = {};
    export function setPersistence() {}
  `;

  const stubMap = {
    "https://www.gstatic.com/firebasejs/13.3.0/firebase-app.js": appStubSource,
    "https://www.gstatic.com/firebasejs/13.3.0/firebase-analytics.js": analyticsStubSource,
    "https://www.gstatic.com/firebasejs/13.3.0/firebase-auth.js": authStubSource,
    "https://www.gstatic.com/firebasejs/13.3.0/firebase-firestore.js": firestoreStubSource,
    "https://www.gstatic.com/firebasejs/13.3.0/firebase-storage.js": storageStubSource
  };

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (stubMap[specifier]) {
        return { shortCircuit: true, url: specifier };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (stubMap[url]) {
        return { shortCircuit: true, format: "module", source: stubMap[url] };
      }
      return nextLoad(url, context);
    }
  });

  // Setup minimal browser globals for ES module import
  globalThis.BroadcastChannel = undefined;
  const localStoreMap = new Map();
  const toastLog = [];
  globalThis.localStorage = {
    getItem: (k) => (localStoreMap.has(k) ? localStoreMap.get(k) : null),
    setItem: (k, v) => localStoreMap.set(k, String(v))
  };
  globalThis.window = {
    dispatchEvent: () => {},
    showToast: (msg, type) => toastLog.push({ msg, type })
  };
  globalThis.CustomEvent = class CustomEvent {
    constructor(type, init) {
      this.type = type;
      this.detail = init?.detail;
    }
  };

  const uploadsMod = await import(pathToFileURL(path.resolve(__dirname, "../apps/spin-win/js/uploads.js")).href);
  const fbMod = await import(pathToFileURL(path.resolve(__dirname, "../apps/spin-win/js/firebase-config.js")).href);

  // 1. Direct Base64 injection into saveVisitorUpload is rejected
  await assert.rejects(
    () => fbMod.saveVisitorUpload({
      participantId: "PART-TEST-PIPE",
      fileName: "hack.jpg",
      downloadURL: "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
      uploadType: "camera"
    }),
    /Base64 data URLs cannot be stored in Firestore/
  );

  // 2. Valid camera capture uploads to Storage Emulator AND creates Firestore visitor_uploads doc with fileReference
  const dataUrl = `data:image/jpeg;base64,${VALID_JPEG_BYTES.toString("base64")}`;
  const camResult = await uploadsMod.uploadCameraCapture(dataUrl);
  assert.equal(camResult.success, true);
  assert.equal(camResult.isCloudUpload, true);
  assert.ok(camResult.fileReference.startsWith("visitor_uploads/PART-"));
  assert.equal(camResult.previewDataUrl, dataUrl);
  assert.equal(camResult.firestoreResult.isLive, true);

  // Verify Firestore doc was created and contains NO Base64
  const fsList = await listFirestoreDocs("visitor_uploads", ADMIN_TOKEN);
  assert.equal(fsList.status, 200);
  const createdDoc = fsList.json.documents.find(
    (d) => d.fields?.fileReference?.stringValue === camResult.fileReference
  );
  assert.ok(createdDoc, "Expected visitor_uploads Firestore document to exist after Storage upload");
  assert.equal(createdDoc.fields.downloadURL, undefined);

  // 3. Valid gallery upload succeeds through Storage -> Firestore
  const galleryFile = new File([VALID_JPEG_BYTES], "Winner Photo!.png", { type: "image/png" });
  const galResult = await uploadsMod.uploadGalleryImage(galleryFile);
  assert.equal(galResult.success, true);
  assert.ok(galResult.fileReference.startsWith("visitor_uploads/PART-"));
  assert.equal(galResult.firestoreResult.isLive, true);

  // 4. Failed Storage upload leaves zero inconsistent Firestore or localStorage records and emits error toast
  const beforeLocalCount = fbMod.getLocalCollection("visitor_uploads").length;
  const beforeFsCount = (await listFirestoreDocs("visitor_uploads", ADMIN_TOKEN)).json.documents.length;
  toastLog.length = 0;

  await assert.rejects(
    () => uploadsMod.uploadCameraCapture(dataUrl, {
      uploadBytes: async () => {
        throw new Error("Simulated Storage 403 Failure");
      }
    }),
    /Camera upload failed/
  );
  assert.equal(toastLog.length, 1);
  assert.equal(toastLog[0].type, "error");
  assert.equal(fbMod.getLocalCollection("visitor_uploads").length, beforeLocalCount);
  assert.equal((await listFirestoreDocs("visitor_uploads", ADMIN_TOKEN)).json.documents.length, beforeFsCount);

  // 5. Invalid MIME and oversized gallery file rejected cleanly before upload
  const badGallery = new File([Buffer.from("console.log(1)")], "evil.js", { type: "application/javascript" });
  await assert.rejects(() => uploadsMod.uploadGalleryImage(badGallery), /Invalid file type/);

  const bigFile = new File([Buffer.alloc(5 * 1024 * 1024, 1)], "huge.jpg", { type: "image/jpeg" });
  await assert.rejects(() => uploadsMod.uploadGalleryImage(bigFile), /must be under 5 MB/);

  // 6. Admin dashboard image resolution (resolveUploadImageUrl) & preview preservation
  globalThis.document = { addEventListener: () => {} };
  globalThis.window.addEventListener = () => {};
  const dashMod = await import(pathToFileURL(path.resolve(__dirname, "../apps/spin-win/js/dashboard.js")).href);
  const resolvedUrl = await dashMod.resolveUploadImageUrl(camResult.fileReference);
  assert.ok(resolvedUrl.startsWith(`http://${STORAGE_HOST}/`));
  // Verify admin can actually download the resolved Storage image using ADMIN_TOKEN
  const downloadRes = await fetch(resolvedUrl, { headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } });
  assert.equal(downloadRes.status, 200);
  const downloadedBuf = Buffer.from(await downloadRes.arrayBuffer());
  assert.deepEqual(downloadedBuf, VALID_JPEG_BYTES);
  // Base64 / legacy data URLs are blocked from dashboard resolution
  assert.equal(await dashMod.resolveUploadImageUrl("data:image/jpeg;base64,abc"), "");
  // Existing http(s) URLs remain backwards-compatible
  assert.equal(
    await dashMod.resolveUploadImageUrl("https://firebasestorage.googleapis.com/v0/b/x/o/y?alt=media"),
    "https://firebasestorage.googleapis.com/v0/b/x/o/y?alt=media"
  );
});

