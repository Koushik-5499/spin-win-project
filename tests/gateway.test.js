const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const session = require("express-session");
const bcrypt = require("bcryptjs");

const { resolveAppMode, validateStudentEnv, createGateway } = require("../server");
const { verifyFirebaseIdToken, isAuthorizedSpinAdmin } = require("../gateway/firebase-auth");

const ROOT_DIR = path.resolve(__dirname, "..");

function createTestPgPool() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT DEFAULT 'user',
      password_created_at INTEGER,
      password_expires_at INTEGER,
      password_version INTEGER DEFAULT 1,
      password_encrypted_current TEXT,
      created_at INTEGER,
      updated_at INTEGER,
      is_active INTEGER DEFAULT 1,
      session_version INTEGER DEFAULT 1,
      last_seen_at INTEGER
    );
    CREATE TABLE audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT,
      event_type TEXT,
      details TEXT,
      created_at INTEGER
    );
    CREATE TABLE security_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      password_rotation_enabled INTEGER DEFAULT 1,
      password_rotation_days INTEGER DEFAULT 7,
      updated_at INTEGER,
      updated_by TEXT
    );
    INSERT INTO security_settings (id, password_rotation_enabled, password_rotation_days) VALUES (1, 1, 7);
    CREATE TABLE user_activity_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT,
      user_id INTEGER,
      action_type TEXT,
      search_field TEXT,
      search_value TEXT,
      student_id INTEGER,
      student_name TEXT,
      registration_number TEXT,
      class_name TEXT,
      details TEXT,
      created_at INTEGER
    );
    CREATE TABLE students (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      class TEXT NOT NULL,
      roll_no TEXT NOT NULL,
      reg_no TEXT NOT NULL,
      phone TEXT,
      email TEXT,
      course_name TEXT,
      parent_name TEXT,
      parent_phone TEXT,
      gender TEXT,
      dob TEXT,
      blood_group TEXT,
      address TEXT,
      source_class_sheet TEXT,
      source_detail_sheet TEXT
    );
    CREATE TABLE session (
      sid TEXT PRIMARY KEY,
      sess TEXT NOT NULL,
      expire INTEGER NOT NULL
    );
  `);

  let ended = false;
  function translateSql(rawSql, params) {
    let sql = rawSql.trim();
    const alterMatch = sql.match(/^ALTER TABLE\s+([a-zA-Z0-9_]+)\s+ADD COLUMN IF NOT EXISTS\s+([a-zA-Z0-9_]+)\s+([^;]+);?$/i);
    if (alterMatch) {
      const [, tbl, col, rest] = alterMatch;
      const cols = db.prepare(`PRAGMA table_info(${tbl})`).all();
      if (cols.some((c) => c.name === col)) {
        return { noop: true };
      }
      sql = `ALTER TABLE ${tbl} ADD COLUMN ${col} ${rest}`;
    }
    sql = sql.replace(/COUNT\(\*\)::int/gi, "CAST(COUNT(*) AS INTEGER)");
    sql = sql.replace(/ILIKE/gi, "LIKE");
    sql = sql.replace(/\(sess->>'([^']+)'\)/g, "json_extract(sess, '$.$1')");

    const reorderedParams = [];
    sql = sql.replace(/\$(\d+)/g, (_, numStr) => {
      reorderedParams.push(params[Number(numStr) - 1]);
      return "?";
    });
    return { sql, params: reorderedParams, noop: false };
  }

  function runQuery(rawSql, params = []) {
    const translated = translateSql(rawSql, params);
    if (translated.noop) return { rows: [], rowCount: 0 };
    const { sql, params: finalParams } = translated;
    const isSelect = /^\s*SELECT/i.test(sql);
    const hasReturning = /\bRETURNING\b/i.test(sql);
    const stmt = db.prepare(sql);
    if (isSelect || hasReturning) {
      const rows = stmt.all(...finalParams);
      return { rows, rowCount: rows.length };
    }
    const info = stmt.run(...finalParams);
    return { rows: [], rowCount: info.changes };
  }

  return {
    db,
    isEnded: () => ended,
    async query(sql, params = []) {
      return runQuery(sql, params);
    },
    async connect() {
      return {
        query: async (sql, params = []) => runQuery(sql, params),
        release() {}
      };
    },
    async end() {
      ended = true;
      db.close();
    }
  };
}

async function httpRequest(baseUrl, targetPath, options = {}) {
  const headers = {
    ...(options.body ? { "Content-Type": "application/json" } : {}),
    ...(options.cookie ? { Cookie: options.cookie } : {}),
    ...(options.headers || {})
  };
  const res = await fetch(`${baseUrl}${targetPath}`, {
    method: options.method || "GET",
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
    redirect: options.redirect || "manual"
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return {
    status: res.status,
    headers: res.headers,
    text,
    json,
    setCookie: res.headers.get("set-cookie")
  };
}

async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = http.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

function spawnGatewayProcess(envOverrides) {
  const cleanEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: "test",
    ...envOverrides
  };
  return spawn(process.execPath, [path.join(ROOT_DIR, "server.js")], {
    cwd: ROOT_DIR,
    env: cleanEnv,
    stdio: ["ignore", "pipe", "pipe"]
  });
}

async function waitForHealth(baseUrl, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return await res.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/health`);
}

test("resolveAppMode handles spin, student, default, and rejects invalid modes", () => {
  assert.equal(resolveAppMode(undefined), "spin");
  assert.equal(resolveAppMode(""), "spin");
  assert.equal(resolveAppMode("   "), "spin");
  assert.equal(resolveAppMode("spin"), "spin");
  assert.equal(resolveAppMode("SPIN"), "spin");
  assert.equal(resolveAppMode("student"), "student");
  assert.equal(resolveAppMode(" Student "), "student");

  assert.throws(() => resolveAppMode("invalid"), /Invalid APP_MODE/);
  assert.throws(() => resolveAppMode("both"), /Invalid APP_MODE/);
});

test("validateStudentEnv fails fast when required C29 variables are missing without leaking secrets", () => {
  assert.throws(
    () => validateStudentEnv({ DATABASE_URL: "", SESSION_SECRET: "secret-abc", PASSWORD_ENCRYPTION_KEY: "" }),
    (err) => {
      assert.match(err.message, /DATABASE_URL/);
      assert.match(err.message, /PASSWORD_ENCRYPTION_KEY/);
      assert.doesNotMatch(err.message, /secret-abc/);
      return true;
    }
  );
});

test("Spin mode subprocess starts without DB secrets, serves Spin & Win, blocks /api/*, and isolates C29", async () => {
  const port = await getFreePort();
  const child = spawnGatewayProcess({ APP_MODE: "spin", PORT: String(port) });
  let stderr = "";
  child.stderr.on("data", (d) => {
    stderr += d.toString();
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const health = await waitForHealth(baseUrl);
    assert.deepEqual(health, { status: "ok", mode: "spin" });

    const rootRes = await httpRequest(baseUrl, "/");
    assert.equal(rootRes.status, 200);
    assert.match(rootRes.text, /SPIN & WIN BIG!/);
    assert.equal(rootRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(rootRes.headers.get("x-frame-options"), "DENY");
    assert.equal(rootRes.headers.get("x-xss-protection"), "1; mode=block");
    assert.equal(rootRes.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
    assert.equal(rootRes.headers.get("permissions-policy"), "camera=(self), geolocation=(self)");

    const adminRes = await httpRequest(baseUrl, "/admin");
    assert.equal(adminRes.status, 200);
    assert.match(adminRes.text, /Administrator Portal/);

    const loginCleanRes = await httpRequest(baseUrl, "/login");
    assert.equal(loginCleanRes.status, 200);
    assert.match(loginCleanRes.text, /Administrator Portal/);

    const dashRes = await httpRequest(baseUrl, "/dashboard");
    assert.equal(dashRes.status, 200);
    assert.match(dashRes.text, /Executive Admin Dashboard/);

    const privacyRes = await httpRequest(baseUrl, "/privacy");
    assert.equal(privacyRes.status, 200);

    const termsRes = await httpRequest(baseUrl, "/terms");
    assert.equal(termsRes.status, 200);

    const cssRes = await httpRequest(baseUrl, "/css/style.css");
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers.get("content-type") || "", /text\/css/);

    const jsRes = await httpRequest(baseUrl, "/js/spin.js");
    assert.equal(jsRes.status, 200);
    assert.match(jsRes.headers.get("content-type") || "", /javascript/);

    const svgRes = await httpRequest(baseUrl, "/assets/icons/camera.svg");
    assert.equal(svgRes.status, 200);
    assert.match(svgRes.headers.get("content-type") || "", /image\/svg\+xml/);

    const apiRes = await httpRequest(baseUrl, "/api/students");
    assert.equal(apiRes.status, 404);
    assert.deepEqual(apiRes.json, { error: "Not found" });

    const vercelRes = await httpRequest(baseUrl, "/vercel.json");
    assert.equal(vercelRes.status, 404);
    assert.deepEqual(vercelRes.json, { error: "Not found" });

    const missingCss = await httpRequest(baseUrl, "/css/does-not-exist.css");
    assert.equal(missingCss.status, 404);
    assert.deepEqual(missingCss.json, { error: "Not found" });

    const switchRes = await httpRequest(baseUrl, "/mode?set=student");
    assert.equal(switchRes.status, 404);

    assert.equal(stderr, "");
  } finally {
    child.kill("SIGTERM");
    const exitCode = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(exitCode, 0);
  }
});

test("Missing APP_MODE defaults to spin mode", async () => {
  const port = await getFreePort();
  const child = spawnGatewayProcess({ PORT: String(port) });
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const health = await waitForHealth(baseUrl);
    assert.deepEqual(health, { status: "ok", mode: "spin" });
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.on("close", resolve));
  }
});

test("Invalid APP_MODE and student mode with missing env vars fail fast on startup", async () => {
  for (const envCase of [
    { APP_MODE: "invalid-mode" },
    { APP_MODE: "student" }
  ]) {
    const port = await getFreePort();
    const child = spawnGatewayProcess({ ...envCase, PORT: String(port) });
    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    const exitCode = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(exitCode, 1);
    assert.match(stderr, /Gateway startup failed:/);
  }
});

test("createGateway in spin mode does not require or load C29 server module or pg", async () => {
  const c29Path = path.join(ROOT_DIR, "apps", "student-database", "backend", "server.js");
  delete require.cache[require.resolve(c29Path)];
  const gw = await createGateway({ mode: "spin" });
  try {
    assert.equal(gw.mode, "spin");
    assert.equal(require.cache[c29Path], undefined);
  } finally {
    await gw.close();
  }
});

test("Student mode mounts C29 with sessions, APIs, mode isolation, and graceful close", async () => {
  const pool = createTestPgPool();
  const now = Date.now();
  const hash = bcrypt.hashSync("StudentTestPass1!", 4);
  await pool.query(
    `INSERT INTO users (username, password_hash, role, password_created_at, password_expires_at, password_version, created_at, updated_at, is_active, session_version)
     VALUES ($1, $2, 'admin', $3, NULL, 1, $3, $3, 1, 1)`,
    ["admin", hash, now]
  );
  await pool.query(
    `INSERT INTO students (name, class, roll_no, reg_no, phone, dob) VALUES ($1, $2, $3, $4, $5, $6)`,
    ["Alice Test", "CSE-A", "1", "REG001", "9876543210", "31-Dec-2007"]
  );

  const gw = await createGateway({
    mode: "student",
    env: {
      APP_MODE: "student",
      DATABASE_URL: "postgresql://test:test@localhost:5432/testdb",
      SESSION_SECRET: "test-session-secret",
      PASSWORD_ENCRYPTION_KEY: "test-encryption-key"
    },
    pool,
    sessionStore: new session.MemoryStore(),
    rotationIntervalMs: 600000
  });

  const server = http.createServer(gw.app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const health = await httpRequest(baseUrl, "/health");
    assert.equal(health.status, 200);
    assert.deepEqual(health.json, { status: "ok", mode: "student" });

    // Unauthenticated / redirects to /login.html
    const unauthRoot = await httpRequest(baseUrl, "/");
    assert.equal(unauthRoot.status, 302);
    assert.equal(unauthRoot.headers.get("location"), "/login.html");

    const loginPage = await httpRequest(baseUrl, "/login.html");
    assert.equal(loginPage.status, 200);
    assert.match(loginPage.text, /C29 DIRECTORY/);

    const styleRes = await httpRequest(baseUrl, "/style.css");
    assert.equal(styleRes.status, 200);

    // Spin & Win wheel script must NOT leak in student mode; /admin always opens Spin admin login
    const spinJs = await httpRequest(baseUrl, "/js/spin.js");
    assert.equal(spinJs.status, 404);
    const spinAdmin = await httpRequest(baseUrl, "/admin");
    assert.equal(spinAdmin.status, 200);
    assert.match(spinAdmin.text, /Administrator Portal/);
    const dashUnauth = await httpRequest(baseUrl, "/dashboard.html");
    assert.equal(dashUnauth.status, 302);
    assert.equal(dashUnauth.headers.get("location"), "/admin");

    // Unauthenticated API returns 401
    const unauthApi = await httpRequest(baseUrl, "/api/students");
    assert.equal(unauthApi.status, 401);

    // Authenticate and verify session + APIs
    const loginRes = await httpRequest(baseUrl, "/api/login", {
      method: "POST",
      body: { username: "admin", password: "StudentTestPass1!" }
    });
    assert.equal(loginRes.status, 200);
    assert.equal(loginRes.json.success, true);
    assert.ok(loginRes.setCookie);
    const cookie = loginRes.setCookie.split(";")[0];

    const meRes = await httpRequest(baseUrl, "/api/auth/me", { cookie });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.json.authenticated, true);
    assert.equal(meRes.json.role, "admin");

    const studentsRes = await httpRequest(baseUrl, "/api/students", { cookie });
    assert.equal(studentsRes.status, 200);
    assert.equal(studentsRes.json.count, 1);
    assert.equal(studentsRes.json.students[0].name, "Alice Test");

    const bdayRes = await httpRequest(baseUrl, "/api/birthdays", { cookie });
    assert.equal(bdayRes.status, 200);
    assert.equal(bdayRes.json.count, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await gw.close();
    assert.equal(pool.isEnded(), true);
  }
});

test("verifyFirebaseIdToken validates RS256 signatures, claims, and admin authorization", async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const certPem = publicKey.export({ type: "spki", format: "pem" });
  const kid = "test-kid-1";

  function signJwt(payloadOverrides = {}, headerOverrides = {}) {
    const nowSec = Math.floor(Date.now() / 1000);
    const header = { alg: "RS256", typ: "JWT", kid, ...headerOverrides };
    const payload = {
      iss: "https://securetoken.google.com/spin-win-project",
      aud: "spin-win-project",
      auth_time: nowSec - 10,
      iat: nowSec - 10,
      exp: nowSec + 3600,
      sub: "uid-admin-1",
      email: "koushik02075499@gmail.com",
      email_verified: true,
      ...payloadOverrides
    };
    const enc = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
    const body = `${enc(header)}.${enc(payload)}`;
    const signer = crypto.createSign("RSA-SHA256");
    signer.update(body);
    signer.end();
    return `${body}.${signer.sign(privateKey).toString("base64url")}`;
  }

  const getCerts = async () => ({ [kid]: certPem });

  const validToken = signJwt();
  const verified = await verifyFirebaseIdToken(validToken, { getCerts });
  assert.equal(verified.email, "koushik02075499@gmail.com");
  assert.equal(verified.emailVerified, true);
  assert.equal(isAuthorizedSpinAdmin(verified), true);

  // Secondary authorized admin email (koushik4680@gmail.com) and custom admin claim
  const secondAdmin = await verifyFirebaseIdToken(
    signJwt({ sub: "uid-admin-2", email: "koushik4680@gmail.com", email_verified: true }),
    { getCerts }
  );
  assert.equal(isAuthorizedSpinAdmin(secondAdmin), true);

  const customClaimAdmin = await verifyFirebaseIdToken(
    signJwt({ sub: "uid-admin-3", email: "console.admin@example.com", email_verified: true, admin: true }),
    { getCerts }
  );
  assert.equal(isAuthorizedSpinAdmin(customClaimAdmin), true);

  // Tampered payload fails signature check
  const parts = validToken.split(".");
  const tamperedPayload = Buffer.from(JSON.stringify({ sub: "evil" })).toString("base64url");
  await assert.rejects(
    () => verifyFirebaseIdToken(`${parts[0]}.${tamperedPayload}.${parts[2]}`, { getCerts }),
    /signature/
  );

  // Expired token fails
  await assert.rejects(
    () => verifyFirebaseIdToken(signJwt({ exp: Math.floor(Date.now() / 1000) - 10 }), { getCerts }),
    /expired/
  );

  // Unverified admin email fails authorization
  const unverifiedAdmin = await verifyFirebaseIdToken(signJwt({ email_verified: false }), { getCerts });
  assert.equal(isAuthorizedSpinAdmin(unverifiedAdmin), false);

  // Ordinary verified user fails authorization
  const ordinaryUser = await verifyFirebaseIdToken(
    signJwt({ sub: "uid-user-2", email: "student.user@gmail.com", email_verified: true }),
    { getCerts }
  );
  assert.equal(isAuthorizedSpinAdmin(ordinaryUser), false);
});

test("Global dual-app switching, C29 admin-only back button, DB persistence, and isolation work without APP_MODE changes", async () => {
  const pool = createTestPgPool();
  const now = Date.now();
  const adminHash = bcrypt.hashSync("C29AdminPass1!", 4);
  const studentHash = bcrypt.hashSync("C29UserPass1!", 4);
  await pool.query(
    `INSERT INTO users (username, password_hash, role, password_created_at, password_expires_at, password_version, created_at, updated_at, is_active, session_version)
     VALUES ($1, $2, 'admin', $3, NULL, 1, $3, $3, 1, 1)`,
    ["c29admin", adminHash, now]
  );
  await pool.query(
    `INSERT INTO users (username, password_hash, role, password_created_at, password_expires_at, password_version, created_at, updated_at, is_active, session_version)
     VALUES ($1, $2, 'user', $3, NULL, 1, $3, $3, 1, 1)`,
    ["student1", studentHash, now]
  );
  await pool.query(
    `INSERT INTO students (name, class, roll_no, reg_no, phone, dob) VALUES ($1, $2, $3, $4, $5, $6)`,
    ["Bob Integration", "IT-A", "2", "REG002", "9876543211", "15-Aug-2007"]
  );

  const sharedSessionStore = new session.MemoryStore();
  const gwEnv = {
    APP_MODE: "spin",
    DATABASE_URL: "postgresql://test:test@localhost:5432/testdb",
    SESSION_SECRET: "test-session-secret",
    PASSWORD_ENCRYPTION_KEY: "test-encryption-key"
  };
  const verifyFirebaseToken = async (token) => {
    if (token === "VALID_ADMIN_TOKEN") {
      return { uid: "spin-admin-1", email: "koushik02075499@gmail.com", emailVerified: true, claims: {} };
    }
    if (token === "UNVERIFIED_ADMIN_TOKEN") {
      return { uid: "spin-admin-2", email: "koushik02075499@gmail.com", emailVerified: false, claims: {} };
    }
    if (token === "ORDINARY_USER_TOKEN") {
      return { uid: "user-99", email: "newuser@gmail.com", emailVerified: true, claims: {} };
    }
    throw new Error("Invalid token");
  };

  const gw = await createGateway({
    mode: "spin",
    env: gwEnv,
    pool,
    sessionStore: sharedSessionStore,
    rotationIntervalMs: 600000,
    verifyFirebaseToken
  });

  const server = http.createServer(gw.app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Unauthenticated visitor sees Spin & Win, cannot access dashboard or switch endpoints
    const publicHome = await httpRequest(baseUrl, "/");
    assert.equal(publicHome.status, 200);
    assert.match(publicHome.text, /SPIN & WIN BIG!/);
    assert.deepEqual((await httpRequest(baseUrl, "/health")).json, { status: "ok", mode: "spin" });
    assert.equal((await httpRequest(baseUrl, "/dashboard.html")).status, 302);
    assert.equal((await httpRequest(baseUrl, "/gateway/spin/me")).status, 401);
    assert.equal((await httpRequest(baseUrl, "/gateway/session-info")).status, 401);
    assert.equal((await httpRequest(baseUrl, "/gateway/switch/student", { method: "POST" })).status, 401);
    assert.equal((await httpRequest(baseUrl, "/gateway/switch/spin", { method: "POST" })).status, 401);

    // 2. Ordinary / newly registered Firebase user is rejected with 403 and gets no admin session
    const ordinaryLogin = await httpRequest(baseUrl, "/gateway/spin/session", {
      method: "POST",
      body: { idToken: "ORDINARY_USER_TOKEN" }
    });
    assert.equal(ordinaryLogin.status, 403);
    const unverifiedLogin = await httpRequest(baseUrl, "/gateway/spin/session", {
      method: "POST",
      body: { idToken: "UNVERIFIED_ADMIN_TOKEN" }
    });
    assert.equal(unverifiedLogin.status, 403);

    // 3. Authorized Spin Admin logs in -> receives session cookie + CSRF token and can load dashboard.html
    const adminSessRes = await httpRequest(baseUrl, "/gateway/spin/session", {
      method: "POST",
      body: { idToken: "VALID_ADMIN_TOKEN" }
    });
    assert.equal(adminSessRes.status, 200);
    assert.equal(adminSessRes.json.authenticated, true);
    assert.ok(adminSessRes.json.csrfToken);
    const adminCookie = adminSessRes.setCookie.split(";")[0];
    const csrfToken = adminSessRes.json.csrfToken;

    const dashRes = await httpRequest(baseUrl, "/dashboard.html", { cookie: adminCookie });
    assert.equal(dashRes.status, 200);
    assert.match(dashRes.text, /id="switch-c29-btn"/);
    assert.match(dashRes.text, /Switch to C29 Database/);

    // 4. CSRF check blocks switch without valid X-CSRF-Token
    const noCsrfSwitch = await httpRequest(baseUrl, "/gateway/switch/student", {
      method: "POST",
      cookie: adminCookie
    });
    assert.equal(noCsrfSwitch.status, 403);

    // 5. Switch to C29 Student Database globally (persisted, no APP_MODE change)
    const switchToStudent = await httpRequest(baseUrl, "/gateway/switch/student", {
      method: "POST",
      cookie: adminCookie,
      headers: { "X-CSRF-Token": csrfToken }
    });
    assert.equal(switchToStudent.status, 200);
    assert.equal(switchToStudent.json.redirectUrl, "/login.html");

    // Public visitor anywhere in the world (zero cookies) NOW sees C29 at / and /health reports student!
    assert.deepEqual((await httpRequest(baseUrl, "/health")).json, { status: "ok", mode: "student" });
    const publicNowC29Redirect = await httpRequest(baseUrl, "/");
    assert.equal(publicNowC29Redirect.status, 302);
    assert.equal(publicNowC29Redirect.headers.get("location"), "/login.html");

    const c29LoginPage = await httpRequest(baseUrl, "/login.html");
    assert.equal(c29LoginPage.status, 200);
    assert.match(c29LoginPage.text, /C29 DIRECTORY/);
    assert.doesNotMatch(c29LoginPage.text, /backToSpinBtn/);
    assert.doesNotMatch(c29LoginPage.text, /Back to Spin &amp; Win Admin/);

    // Spin admin session WITHOUT C29 admin login CANNOT switch global mode back to Spin & Win
    const spinOnlyCannotSwitchBack = await httpRequest(baseUrl, "/gateway/switch/spin", {
      method: "POST",
      cookie: adminCookie,
      headers: { "X-CSRF-Token": csrfToken }
    });
    assert.equal(spinOnlyCannotSwitchBack.status, 403);

    // 6. Ordinary C29 user (independent session) sees C29 student DB, has NO access to Spin admin or switch back
    const stuLogin = await httpRequest(baseUrl, "/api/login", {
      method: "POST",
      body: { username: "student1", password: "C29UserPass1!" }
    });
    assert.equal(stuLogin.status, 200);
    const stuCookie = stuLogin.setCookie.split(";")[0];

    const stuInfo = await httpRequest(baseUrl, "/gateway/session-info", { cookie: stuCookie });
    assert.equal(stuInfo.status, 200);
    assert.equal(stuInfo.json.hasSpinAdmin, false);
    assert.equal(stuInfo.json.c29Role, "user");
    assert.equal(stuInfo.json.activeApp, "student");

    const stuSwitchSpin = await httpRequest(baseUrl, "/gateway/switch/spin", {
      method: "POST",
      cookie: stuCookie,
      headers: { "X-CSRF-Token": stuInfo.json.csrfToken }
    });
    assert.equal(stuSwitchSpin.status, 403);

    const stuSwitchStudent = await httpRequest(baseUrl, "/gateway/switch/student", {
      method: "POST",
      cookie: stuCookie,
      headers: { "X-CSRF-Token": stuInfo.json.csrfToken }
    });
    assert.equal(stuSwitchStudent.status, 403);

    const stuDash = await httpRequest(baseUrl, "/dashboard.html", { cookie: stuCookie });
    assert.equal(stuDash.status, 302);
    assert.equal(stuDash.headers.get("location"), "/admin");

    // 7. Simulated server restart / cold start with APP_MODE=spin still preserves global "student" mode from DB!
    await new Promise((resolve) => server.close(resolve));
    clearInterval(gw.rotationTimer);

    const gwRestarted = await createGateway({
      mode: "spin",
      env: gwEnv,
      pool,
      sessionStore: sharedSessionStore,
      rotationIntervalMs: 600000,
      verifyFirebaseToken
    });
    const server2 = http.createServer(gwRestarted.app);
    await new Promise((resolve) => server2.listen(0, "127.0.0.1", resolve));
    const baseUrl2 = `http://127.0.0.1:${server2.address().port}`;

    try {
      assert.deepEqual((await httpRequest(baseUrl2, "/health")).json, { status: "ok", mode: "student" });
      const restartedPublic = await httpRequest(baseUrl2, "/");
      assert.equal(restartedPublic.status, 302);
      assert.equal(restartedPublic.headers.get("location"), "/login.html");

      // 8. C29 admin logs in, accesses C29 students, and switches global URL back to Spin & Win
      const c29LoginPost = await httpRequest(baseUrl2, "/api/login", {
        method: "POST",
        cookie: adminCookie,
        body: { username: "c29admin", password: "C29AdminPass1!" }
      });
      assert.equal(c29LoginPost.status, 200);
      assert.equal(c29LoginPost.json.role, "admin");

      const c29Students = await httpRequest(baseUrl2, "/api/students", { cookie: adminCookie });
      assert.equal(c29Students.status, 200);
      assert.equal(c29Students.json.students[0].name, "Bob Integration");

      const switchToSpin = await httpRequest(baseUrl2, "/gateway/switch/spin", {
        method: "POST",
        cookie: adminCookie,
        headers: { "X-CSRF-Token": csrfToken }
      });
      assert.equal(switchToSpin.status, 200);
      assert.equal(switchToSpin.json.redirectUrl, "/dashboard.html");

      // Public visitor anywhere in the world NOW sees Spin & Win again!
      assert.deepEqual((await httpRequest(baseUrl2, "/health")).json, { status: "ok", mode: "spin" });
      const publicBackToSpin = await httpRequest(baseUrl2, "/");
      assert.equal(publicBackToSpin.status, 200);
      assert.match(publicBackToSpin.text, /SPIN & WIN BIG!/);
      assert.equal((await httpRequest(baseUrl2, "/api/students", { cookie: adminCookie })).status, 404);
      assert.equal((await httpRequest(baseUrl2, "/dashboard.html", { cookie: adminCookie })).status, 200);

      // 9. Spin admin logout invalidates Spin dashboard access
      const spinLogout = await httpRequest(baseUrl2, "/gateway/spin/logout", {
        method: "POST",
        cookie: adminCookie,
        headers: { "X-CSRF-Token": csrfToken }
      });
      assert.equal(spinLogout.status, 200);
      assert.equal((await httpRequest(baseUrl2, "/dashboard.html", { cookie: adminCookie })).status, 302);
    } finally {
      await new Promise((resolve) => server2.close(resolve));
      await gwRestarted.close();
    }
  } finally {
    if (!pool.isEnded()) {
      await new Promise((resolve) => server.close(resolve)).catch(() => {});
      await gw.close();
    }
  }
});

test("Back to Spin & Win Admin button is absent on login page and restricted strictly to C29 admin role", () => {
  const loginHtml = fs.readFileSync(path.join(ROOT_DIR, "apps/student-database/frontend/login.html"), "utf8");
  const loginJs = fs.readFileSync(path.join(ROOT_DIR, "apps/student-database/frontend/login.js"), "utf8");
  const scriptJs = fs.readFileSync(path.join(ROOT_DIR, "apps/student-database/frontend/script.js"), "utf8");
  const securityHtml = fs.readFileSync(path.join(ROOT_DIR, "apps/student-database/frontend/security.html"), "utf8");

  assert.doesNotMatch(loginHtml, /backToSpinBtn/);
  assert.doesNotMatch(loginHtml, /Back to Spin &amp; Win Admin/);
  assert.doesNotMatch(loginJs, /backToSpinBtn/);
  assert.doesNotMatch(loginJs, /\/gateway\/switch\/spin/);

  assert.match(scriptJs, /if \(info\.c29Role !== "admin"\) return;/);
  assert.doesNotMatch(scriptJs, /info\.hasSpinAdmin/);
  assert.match(securityHtml, /if \(info\.c29Role !== "admin"\) return;/);
  assert.doesNotMatch(securityHtml, /info\.hasSpinAdmin/);
});

test("Spin & Win login page has zero Google login or registration UI/code and preserves Email/Password Sign In", () => {
  const loginHtml = fs.readFileSync(path.join(ROOT_DIR, "apps/spin-win/login.html"), "utf8");
  const loginJs = fs.readFileSync(path.join(ROOT_DIR, "apps/spin-win/js/login.js"), "utf8");
  const fbJs = fs.readFileSync(path.join(ROOT_DIR, "apps/spin-win/js/firebase-config.js"), "utf8");

  for (const text of [loginHtml, loginJs, fbJs]) {
    assert.doesNotMatch(text, /GoogleAuthProvider/);
    assert.doesNotMatch(text, /signInWithPopup/);
    assert.doesNotMatch(text, /google-login-btn/);
    assert.doesNotMatch(text, /Continue with Google/);
    assert.doesNotMatch(text, /createUserWithEmailAndPassword/);
    assert.doesNotMatch(text, /register-submit-btn/);
    assert.doesNotMatch(text, /Create Account \/ Register/);
  }

  assert.match(loginHtml, /id="admin-email"/);
  assert.match(loginHtml, /id="admin-password"/);
  assert.match(loginHtml, /id="login-submit-btn"/);
  assert.match(loginJs, /signInWithEmailAndPassword/);
});

test("Spin & Win dashboard renders safe raster DataURLs and Storage URLs while rejecting unsafe SVG data URLs", () => {
  const dashJs = fs.readFileSync(path.join(ROOT_DIR, "apps/spin-win/js/dashboard.js"), "utf8");
  const fbJs = fs.readFileSync(path.join(ROOT_DIR, "apps/spin-win/js/firebase-config.js"), "utf8");
  const uploadsJs = fs.readFileSync(path.join(ROOT_DIR, "apps/spin-win/js/uploads.js"), "utf8");

  assert.match(dashJs, /isSafeRasterDataUrl/);
  assert.match(dashJs, /openImageLightboxByIndex/);
  assert.match(fbJs, /isSafeRasterDataUrl/);
  assert.match(uploadsJs, /compressDataUrlForFirestore/);
});

test("C29 camera gate locks pre-login inputs, captures search/view selfies for both roles, and restricts audit viewer to Admin", async () => {
  const loginHtml = fs.readFileSync(path.join(ROOT_DIR, "apps/student-database/frontend/login.html"), "utf8");
  const indexHtml = fs.readFileSync(path.join(ROOT_DIR, "apps/student-database/frontend/index.html"), "utf8");
  const scriptJs = fs.readFileSync(path.join(ROOT_DIR, "apps/student-database/frontend/script.js"), "utf8");
  const securityHtml = fs.readFileSync(path.join(ROOT_DIR, "apps/student-database/frontend/security.html"), "utf8");

  // Pre-login fields start disabled until live camera + face check passes
  assert.match(loginHtml, /id="loginCamVideo"/);
  assert.match(loginHtml, /<input type="text" id="username"[^>]*disabled/);
  assert.match(loginHtml, /<input type="password" id="password"[^>]*disabled/);

  // Directory has blocking gate + side live camera & selfie preview box next to search
  assert.match(indexHtml, /id="c29DirCamOverlay"/);
  assert.match(indexHtml, /id="c29CameraSideCard"/);
  assert.match(indexHtml, /id="dirSideVideo"/);
  assert.match(indexHtml, /id="dirLastSelfieImg"/);
  assert.doesNotMatch(scriptJs, /if \(userRole !== 'user'\) return;/);

  // Admin security console renders side-by-side selfie thumbnails & lightbox
  assert.match(securityHtml, /audit-selfie-thumb/);
  assert.match(securityHtml, /openSelfiePreviewModal/);

  // Backend integration: login & activity selfies stored for both user & admin, visible ONLY to admin
  const pool = createTestPgPool();
  await require("../apps/student-database/backend/server").ensureSchema(pool);
  const now = Date.now();
  await pool.query(
    `INSERT INTO users (username, password_hash, role, password_created_at, password_expires_at, password_version, created_at, updated_at, is_active, session_version, password_type)
     VALUES ($1, $2, 'admin', $3, NULL, 1, $3, $3, 1, 1, 'permanent')`,
    ["admin_u", bcrypt.hashSync("AdminPass1!", 4), now]
  );
  await pool.query(
    `INSERT INTO users (username, password_hash, role, password_created_at, password_expires_at, password_version, created_at, updated_at, is_active, session_version, password_type)
     VALUES ($1, $2, 'user', $3, NULL, 1, $3, $3, 1, 1, 'permanent')`,
    ["student_user", bcrypt.hashSync("UserPass1!", 4), now]
  );
  await pool.query(
    `INSERT INTO students (name, class, roll_no, reg_no, phone, dob) VALUES ($1, $2, $3, $4, $5, $6)`,
    ["KOUSIK R", "CSE-A", "1", "25105099", "9999999999", "10-Oct-2006"]
  );

  const gw = await createGateway({
    mode: "student",
    env: {
      APP_MODE: "student",
      DATABASE_URL: "postgresql://test:test@localhost:5432/testdb",
      SESSION_SECRET: "test-session-secret",
      PASSWORD_ENCRYPTION_KEY: "test-encryption-key"
    },
    pool,
    sessionStore: new session.MemoryStore(),
    rotationIntervalMs: 600000
  });
  const srv = http.createServer(gw.app);
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  const validSelfie = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";

  try {
    // Reject unsafe SVG payload on login/activity
    const badSvg = await httpRequest(baseUrl, "/api/login", {
      method: "POST",
      body: { username: "student_user", password: "UserPass1!", selfie_image: "data:image/svg+xml;base64,PHN2Zz4=" }
    });
    assert.equal(badSvg.status, 400);

    // Normal user login with selfie + Firebase upload ID
    const uLogin = await httpRequest(baseUrl, "/api/login", {
      method: "POST",
      body: { username: "student_user", password: "UserPass1!", selfie_image: validSelfie, firebase_upload_id: "fb-doc-login-1" }
    });
    assert.equal(uLogin.status, 200);
    const uCookie = uLogin.setCookie.split(";")[0];

    // Normal user searches "kousik" -> logged with selfie + readable message
    const uSearch = await httpRequest(baseUrl, "/api/activity/log", {
      method: "POST",
      cookie: uCookie,
      body: {
        action_type: "SEARCH",
        search_field: "name",
        search_value: "kousik",
        selfie_image: validSelfie,
        firebase_upload_id: "fb-doc-search-1"
      }
    });
    assert.equal(uSearch.status, 200);

    // Normal user CANNOT read admin audit/activity endpoints
    assert.equal((await httpRequest(baseUrl, "/api/admin/user-activity", { cookie: uCookie })).status, 403);
    assert.equal((await httpRequest(baseUrl, "/api/security/audit-logs", { cookie: uCookie })).status, 403);
    assert.equal((await httpRequest(baseUrl, "/security.html", { cookie: uCookie })).status, 302);

    // Admin logs in & also searches with selfie
    const aLogin = await httpRequest(baseUrl, "/api/login", {
      method: "POST",
      body: { username: "admin_u", password: "AdminPass1!", selfie_image: validSelfie }
    });
    assert.equal(aLogin.status, 200);
    const aCookie = aLogin.setCookie.split(";")[0];

    const aView = await httpRequest(baseUrl, "/api/activity/log", {
      method: "POST",
      cookie: aCookie,
      body: {
        action_type: "VIEW_STUDENT_DETAILS",
        student_id: 1,
        selfie_image: validSelfie,
        firebase_upload_id: "fb-doc-admin-view-1"
      }
    });
    assert.equal(aView.status, 200);

    // Admin sees both student_user's search and selfies in User Activity + Security Audit
    const actRes = await httpRequest(baseUrl, "/api/admin/user-activity", { cookie: aCookie });
    assert.equal(actRes.status, 200);
    const searchEntry = actRes.json.find((r) => r.username === "student_user" && r.action_type === "SEARCH");
    assert.ok(searchEntry);
    assert.equal(searchEntry.search_value, "kousik");
    assert.equal(searchEntry.selfie_image, validSelfie);
    assert.equal(searchEntry.firebase_upload_id, "fb-doc-search-1");
    assert.ok(actRes.json.some((r) => r.username === "admin_u" && r.action_type === "VIEW_STUDENT_DETAILS" && r.selfie_image === validSelfie));

    const auditRes = await httpRequest(baseUrl, "/api/security/audit-logs", { cookie: aCookie });
    assert.equal(auditRes.status, 200);
    assert.ok(auditRes.json.some((l) => l.username === "student_user" && l.event_type === "login_success" && l.selfie_image === validSelfie));

    // Normal user cannot delete activity or audit photos (403)
    assert.equal(
      (await httpRequest(baseUrl, `/api/admin/user-activity/${searchEntry.id}/photo`, { method: "DELETE", cookie: uCookie })).status,
      403
    );

    // Admin can delete activity & audit photos and receives firebase_upload_id for Firebase cleanup
    const delActPhoto = await httpRequest(baseUrl, `/api/admin/user-activity/${searchEntry.id}/photo`, {
      method: "DELETE",
      cookie: aCookie
    });
    assert.equal(delActPhoto.status, 200);
    assert.equal(delActPhoto.json.firebase_upload_id, "fb-doc-search-1");

    const actAfterDel = await httpRequest(baseUrl, "/api/admin/user-activity", { cookie: aCookie });
    const searchEntryAfter = actAfterDel.json.find((r) => r.id === searchEntry.id);
    assert.equal(searchEntryAfter.selfie_image, null);
    assert.equal(searchEntryAfter.firebase_upload_id, null);

    const loginAuditEntry = auditRes.json.find((l) => l.username === "student_user" && l.event_type === "login_success");
    const delAuditPhoto = await httpRequest(baseUrl, `/api/security/audit-logs/${loginAuditEntry.id}/photo`, {
      method: "DELETE",
      cookie: aCookie
    });
    assert.equal(delAuditPhoto.status, 200);
    assert.equal(delAuditPhoto.json.firebase_upload_id, "fb-doc-login-1");
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    await gw.close();
  }
});

test("Login pages contain no visible Firebase text, enforce HandLandmarker occlusion stop, ultra-compact compression, and Firebase photo deletion", () => {
  const c29LoginHtml = fs.readFileSync(path.join(ROOT_DIR, "apps/student-database/frontend/login.html"), "utf8");
  const spinLoginHtml = fs.readFileSync(path.join(ROOT_DIR, "apps/spin-win/login.html"), "utf8");
  const c29CameraJs = fs.readFileSync(path.join(ROOT_DIR, "apps/student-database/frontend/c29-camera.js"), "utf8");
  const accessGateJs = fs.readFileSync(path.join(ROOT_DIR, "apps/spin-win/js/access-gate.js"), "utf8");
  const uploadsJs = fs.readFileSync(path.join(ROOT_DIR, "apps/spin-win/js/uploads.js"), "utf8");
  const fbConfigJs = fs.readFileSync(path.join(ROOT_DIR, "apps/spin-win/js/firebase-config.js"), "utf8");
  const dashHtml = fs.readFileSync(path.join(ROOT_DIR, "apps/spin-win/dashboard.html"), "utf8");
  const dashJs = fs.readFileSync(path.join(ROOT_DIR, "apps/spin-win/js/dashboard.js"), "utf8");

  assert.doesNotMatch(c29LoginHtml, /firebase/i);
  assert.doesNotMatch(spinLoginHtml, /firebase/i);

  assert.match(c29CameraJs, /HandLandmarker/);
  assert.match(c29CameraJs, /HAND_ON_FACE/);
  assert.match(c29CameraJs, /MAX_FIREBASE_DATA_URL_LEN = 26000/);
  assert.match(c29CameraJs, /deleteC29SelfieFromFirebase/);

  const c29LoginJs = fs.readFileSync(path.join(ROOT_DIR, "apps/student-database/frontend/login.js"), "utf8");
  const c29ScriptJs = fs.readFileSync(path.join(ROOT_DIR, "apps/student-database/frontend/script.js"), "utf8");
  assert.match(c29LoginJs, /requireContinuousFace:\s*false/);
  assert.match(c29ScriptJs, /requireContinuousFace:\s*true/);

  assert.match(accessGateJs, /HandLandmarker/);
  assert.match(accessGateJs, /HAND_ON_FACE/);
  assert.match(uploadsJs, /MAX_FIRESTORE_FALLBACK_LENGTH = 26000/);

  assert.match(fbConfigJs, /export async function deleteVisitorUpload/);
  assert.match(fbConfigJs, /deleteDoc/);
  assert.match(dashHtml, /delete-all-uploads-btn/);
  assert.match(dashHtml, /deleteActiveLightboxUpload/);
  assert.match(dashJs, /deleteUploadCard/);
  assert.match(dashJs, /deleteVisitorUpload/);
});
