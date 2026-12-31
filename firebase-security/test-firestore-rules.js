const test = require("node:test");
const assert = require("node:assert/strict");

const PROJECT_ID = "spin-win-project";
const HOST = process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8088";
const BASE_URL = `http://${HOST}/v1/projects/${PROJECT_ID}/databases/(default)/documents`;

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

const ORDINARY_USER_TOKEN = makeMockJwt({
  uid: "ordinary-uid-1",
  email: "ordinary.user@gmail.com",
  emailVerified: true
});

async function createDocWithServerTime(collectionName, docId, fields, serverTimeField, token = null) {
  const docName = `projects/${PROJECT_ID}/databases/(default)/documents/${collectionName}/${docId}`;
  const res = await fetch(`${BASE_URL}:commit`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify({
      writes: [
        {
          update: {
            name: docName,
            fields
          },
          currentDocument: { exists: false },
          ...(serverTimeField
            ? {
                updateTransforms: [
                  {
                    fieldPath: serverTimeField,
                    setToServerValue: "REQUEST_TIME"
                  }
                ]
              }
            : {})
        }
      ]
    })
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function listCollection(collectionName, token = null) {
  const res = await fetch(`${BASE_URL}/${collectionName}`, {
    method: "GET",
    headers: token ? { Authorization: `Bearer ${token}` } : {}
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function patchDoc(collectionName, docId, fields, updateMaskFields, token = null) {
  const params = new URLSearchParams();
  for (const f of updateMaskFields) params.append("updateMask.fieldPaths", f);
  const res = await fetch(`${BASE_URL}/${collectionName}/${docId}?${params.toString()}`, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify({ fields })
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function deleteDoc(collectionName, docId, token = null) {
  const res = await fetch(`${BASE_URL}/${collectionName}/${docId}`, {
    method: "DELETE",
    headers: token ? { Authorization: `Bearer ${token}` } : {}
  });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

test("Public visitors can create valid documents matching Spin & Win payloads", async () => {
  const nowIso = new Date().toISOString();

  const spinRes = await createDocWithServerTime(
    "spin_results",
    "spin-1",
    {
      spinId: { stringValue: "SPIN-TEST-001" },
      prizeAmount: { stringValue: "₹1,000" },
      resultStatus: { stringValue: "unclaimed" },
      createdAt: { stringValue: nowIso },
      participantId: { stringValue: "PART-TEST-001" }
    },
    "serverCreatedAt"
  );
  assert.equal(spinRes.status, 200, JSON.stringify(spinRes.body));

  const claimRes = await createDocWithServerTime(
    "reward_claims",
    "claim-1",
    {
      claimId: { stringValue: "CLAIM-TEST-001" },
      spinId: { stringValue: "SPIN-TEST-001" },
      upiId: { stringValue: "visitor@okhdfcbank" },
      participantId: { stringValue: "PART-TEST-001" },
      claimStatus: { stringValue: "pending" },
      submittedAt: { stringValue: nowIso }
    },
    "serverSubmittedAt"
  );
  assert.equal(claimRes.status, 200, JSON.stringify(claimRes.body));

  const consentRes = await createDocWithServerTime(
    "consent_records",
    "consent-1",
    {
      participantId: { stringValue: "PART-TEST-001" },
      locationConsent: { booleanValue: true },
      cameraConsent: { booleanValue: false },
      galleryConsent: { booleanValue: false },
      upiConsent: { booleanValue: false },
      action: { stringValue: "granted" },
      consentTimestamp: { stringValue: nowIso }
    },
    "serverTimestamp"
  );
  assert.equal(consentRes.status, 200, JSON.stringify(consentRes.body));

  const locRes = await createDocWithServerTime(
    "visitor_locations",
    "loc-1",
    {
      participantId: { stringValue: "PART-TEST-001" },
      latitude: { doubleValue: 11.0168 },
      longitude: { doubleValue: 76.9558 },
      accuracy: { nullValue: null },
      capturedAt: { stringValue: nowIso },
      consentStatus: { stringValue: "granted" }
    },
    "serverCapturedAt"
  );
  assert.equal(locRes.status, 200, JSON.stringify(locRes.body));

  const uploadRes = await createDocWithServerTime(
    "visitor_uploads",
    "upload-1",
    {
      participantId: { stringValue: "PART-TEST-001" },
      fileName: { stringValue: "selfie_PART-TEST-001_1234.jpg" },
      downloadURL: { stringValue: "https://firebasestorage.googleapis.com/v0/b/spin-win-project.firebasestorage.app/o/selfie.jpg?alt=media" },
      fileReference: { stringValue: "https://firebasestorage.googleapis.com/v0/b/spin-win-project.firebasestorage.app/o/selfie.jpg?alt=media" },
      uploadType: { stringValue: "camera" },
      uploadedAt: { stringValue: nowIso },
      consentStatus: { stringValue: "granted" }
    },
    "serverUploadedAt"
  );
  assert.equal(uploadRes.status, 200, JSON.stringify(uploadRes.body));
});

test("Ordinary authenticated users, unverified admin email, and anonymous users are blocked from reading/updating/deleting", async () => {
  const collections = ["spin_results", "reward_claims", "consent_records", "visitor_locations", "visitor_uploads"];

  for (const col of collections) {
    const anonList = await listCollection(col);
    assert.equal(anonList.status, 403, `Anonymous read should fail for ${col}`);

    const ordinaryList = await listCollection(col, ORDINARY_USER_TOKEN);
    assert.equal(ordinaryList.status, 403, `Ordinary user read should fail for ${col}`);

    const unverifiedList = await listCollection(col, UNVERIFIED_ADMIN_TOKEN);
    assert.equal(unverifiedList.status, 403, `Unverified admin email read should fail for ${col}`);
  }

  const ordinaryPatch = await patchDoc(
    "reward_claims",
    "claim-1",
    { claimStatus: { stringValue: "approved" } },
    ["claimStatus"],
    ORDINARY_USER_TOKEN
  );
  assert.equal(ordinaryPatch.status, 403);

  const unverifiedPatch = await patchDoc(
    "reward_claims",
    "claim-1",
    { claimStatus: { stringValue: "approved" } },
    ["claimStatus"],
    UNVERIFIED_ADMIN_TOKEN
  );
  assert.equal(unverifiedPatch.status, 403);

  const ordinaryDelete = await deleteDoc("spin_results", "spin-1", ORDINARY_USER_TOKEN);
  assert.equal(ordinaryDelete.status, 403);
});

test("Malicious creates (forged approved claim, zero coords, extra fields, unknown collection) are rejected", async () => {
  const nowIso = new Date().toISOString();

  const forgedClaim = await createDocWithServerTime(
    "reward_claims",
    "claim-forged",
    {
      claimId: { stringValue: "CLAIM-FORGED" },
      spinId: { stringValue: "SPIN-1" },
      upiId: { stringValue: "attacker@upi" },
      participantId: { stringValue: "PART-1" },
      claimStatus: { stringValue: "approved" },
      submittedAt: { stringValue: nowIso }
    },
    "serverSubmittedAt"
  );
  assert.equal(forgedClaim.status, 403);

  const zeroLoc = await createDocWithServerTime(
    "visitor_locations",
    "loc-zero",
    {
      participantId: { stringValue: "PART-1" },
      latitude: { doubleValue: 0 },
      longitude: { doubleValue: 0 },
      capturedAt: { stringValue: nowIso },
      consentStatus: { stringValue: "granted" }
    },
    "serverCapturedAt"
  );
  assert.equal(zeroLoc.status, 403);

  const extraFieldSpin = await createDocWithServerTime(
    "spin_results",
    "spin-extra",
    {
      spinId: { stringValue: "SPIN-EXTRA" },
      prizeAmount: { stringValue: "₹10,000" },
      resultStatus: { stringValue: "unclaimed" },
      createdAt: { stringValue: nowIso },
      participantId: { stringValue: "PART-1" },
      isAdmin: { booleanValue: true }
    },
    "serverCreatedAt"
  );
  assert.equal(extraFieldSpin.status, 403);

  const unknownCol = await createDocWithServerTime(
    "admins",
    "koushik",
    { role: { stringValue: "admin" } },
    null,
    ORDINARY_USER_TOKEN
  );
  assert.equal(unknownCol.status, 403);
});

test("Verified initial admin koushik02075499@gmail.com can read, approve claims, preserve immutable fields, and delete", async () => {
  for (const col of ["spin_results", "reward_claims", "consent_records", "visitor_locations", "visitor_uploads"]) {
    const res = await listCollection(col, ADMIN_TOKEN);
    assert.equal(res.status, 200, `Admin read failed for ${col}: ${JSON.stringify(res.body)}`);
    assert.ok(Array.isArray(res.body.documents) && res.body.documents.length >= 1);
  }

  // Admin can approve a pending claim
  const approveRes = await patchDoc(
    "reward_claims",
    "claim-1",
    { claimStatus: { stringValue: "approved" } },
    ["claimStatus"],
    ADMIN_TOKEN
  );
  assert.equal(approveRes.status, 200, JSON.stringify(approveRes.body));

  // Even admin cannot mutate immutable upiId
  const mutateUpiRes = await patchDoc(
    "reward_claims",
    "claim-1",
    { upiId: { stringValue: "tampered@upi" } },
    ["upiId"],
    ADMIN_TOKEN
  );
  assert.equal(mutateUpiRes.status, 403);

  const delRes = await deleteDoc("spin_results", "spin-1", ADMIN_TOKEN);
  assert.equal(delRes.status, 200, JSON.stringify(delRes.body));
});

