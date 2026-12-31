const crypto = require("crypto");

const DEFAULT_FIREBASE_PROJECT_ID = "spin-win-project";
const DEFAULT_ADMIN_EMAILS = [
  "koushik02075499@gmail.com",
  "koushik4680@gmail.com"
];
const GOOGLE_CERTS_URL =
  "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";

let cachedCerts = null;
let certsExpiresAt = 0;

function decodeBase64UrlJson(segment) {
  const normalized = segment.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + "=".repeat(padLen);
  return JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
}

function decodeBase64UrlBuffer(segment) {
  const normalized = segment.replace(/-/g, "+").replace(/_/g, "/");
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + "=".repeat(padLen);
  return Buffer.from(padded, "base64");
}

async function fetchGoogleCerts(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedCerts && now < certsExpiresAt) {
    return cachedCerts;
  }

  const res = await fetch(GOOGLE_CERTS_URL);
  if (!res.ok) {
    throw new Error(`Failed to fetch Firebase public certificates (HTTP ${res.status})`);
  }

  const certs = await res.json();
  const cacheControl = res.headers.get("cache-control") || "";
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const maxAgeSec = maxAgeMatch ? Number(maxAgeMatch[1]) : 3600;

  cachedCerts = certs;
  certsExpiresAt = now + Math.max(60, maxAgeSec) * 1000;
  return certs;
}

/**
 * Verify a Firebase Authentication ID token (RS256) against Google's public x509 certificates.
 */
async function verifyFirebaseIdToken(idToken, options = {}) {
  if (typeof idToken !== "string" || !idToken.trim()) {
    throw new Error("Missing Firebase ID token");
  }

  const parts = idToken.trim().split(".");
  if (parts.length !== 3 || parts.some((p) => !p)) {
    throw new Error("Malformed Firebase ID token");
  }

  const [headerB64, payloadB64, signatureB64] = parts;
  let header;
  let payload;
  try {
    header = decodeBase64UrlJson(headerB64);
    payload = decodeBase64UrlJson(payloadB64);
  } catch {
    throw new Error("Invalid Firebase ID token encoding");
  }

  if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) {
    throw new Error("Invalid Firebase ID token header");
  }

  const getCerts = options.getCerts || fetchGoogleCerts;
  let certs = await getCerts(false);
  let certPem = certs && certs[header.kid];
  if (!certPem) {
    certs = await getCerts(true);
    certPem = certs && certs[header.kid];
  }
  if (!certPem) {
    throw new Error("Unknown Firebase signing key");
  }

  const verifier = crypto.createVerify("RSA-SHA256");
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  const signatureBuf = decodeBase64UrlBuffer(signatureB64);
  if (!verifier.verify(certPem, signatureBuf)) {
    throw new Error("Invalid Firebase ID token signature");
  }

  const projectId = options.projectId || process.env.FIREBASE_PROJECT_ID || DEFAULT_FIREBASE_PROJECT_ID;
  const nowSec = typeof options.nowSec === "number" ? options.nowSec : Math.floor(Date.now() / 1000);

  if (typeof payload.exp !== "number" || payload.exp <= nowSec) {
    throw new Error("Firebase ID token expired");
  }
  if (typeof payload.iat !== "number" || payload.iat > nowSec + 300) {
    throw new Error("Firebase ID token issued-at time is invalid");
  }
  if (typeof payload.auth_time !== "number" || payload.auth_time > nowSec + 300) {
    throw new Error("Firebase ID token auth_time is invalid");
  }
  if (payload.aud !== projectId) {
    throw new Error("Firebase ID token audience mismatch");
  }
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) {
    throw new Error("Firebase ID token issuer mismatch");
  }
  if (typeof payload.sub !== "string" || payload.sub.length === 0 || payload.sub.length > 128) {
    throw new Error("Firebase ID token subject is invalid");
  }

  return {
    uid: payload.sub,
    email: typeof payload.email === "string" ? payload.email : "",
    emailVerified: payload.email_verified === true,
    claims: payload
  };
}

function getAuthorizedAdminEmails(env = process.env) {
  const raw = env.SPIN_ADMIN_EMAILS;
  if (!raw || String(raw).trim() === "") {
    return new Set(DEFAULT_ADMIN_EMAILS);
  }
  const parsed = String(raw)
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return new Set(parsed.length > 0 ? parsed : DEFAULT_ADMIN_EMAILS);
}

function isAuthorizedSpinAdmin(verifiedUser, env = process.env) {
  if (!verifiedUser || !verifiedUser.email) return false;
  if (verifiedUser.emailVerified !== true) return false;
  if (verifiedUser.claims && verifiedUser.claims.admin === true) return true;
  const allowedEmails = getAuthorizedAdminEmails(env);
  return allowedEmails.has(verifiedUser.email.toLowerCase());
}

module.exports = {
  verifyFirebaseIdToken,
  getAuthorizedAdminEmails,
  isAuthorizedSpinAdmin,
  DEFAULT_FIREBASE_PROJECT_ID,
  DEFAULT_ADMIN_EMAILS
};

