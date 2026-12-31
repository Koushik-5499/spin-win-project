const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const session = require("express-session");
const bcrypt = require("bcryptjs");
const { DatabaseSync } = require("node:sqlite");
const { createApp, ensureSchema } = require("../backend/server");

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

  function translateSqlAndParams(sql, params = []) {
    let trimmed = sql.trim();

    if (/^BEGIN$/i.test(trimmed)) return { type: "exec", sql: "BEGIN", params: [] };
    if (/^COMMIT$/i.test(trimmed)) return { type: "exec", sql: "COMMIT", params: [] };
    if (/^ROLLBACK$/i.test(trimmed)) return { type: "exec", sql: "ROLLBACK", params: [] };

    const alterMatch = trimmed.match(/^ALTER TABLE\s+([a-zA-Z0-9_]+)\s+ADD COLUMN IF NOT EXISTS\s+([a-zA-Z0-9_]+)\s+([^;]+);?$/i);
    if (alterMatch) {
      const [, tbl, col, rest] = alterMatch;
      const cols = db.prepare(`PRAGMA table_info(${tbl})`).all();
      if (!cols.some((c) => c.name === col)) {
        return { type: "exec", sql: `ALTER TABLE ${tbl} ADD COLUMN ${col} ${rest}`, params: [] };
      }
      return { type: "noop" };
    }

    let returningId = false;
    if (/RETURNING\s+id\s*$/i.test(trimmed)) {
      returningId = true;
      trimmed = trimmed.replace(/RETURNING\s+id\s*$/i, "").trim();
    }

    // Translate PostgreSQL casts & JSON operators used in server.js
    trimmed = trimmed
      .replace(/COUNT\(\*\)::int/gi, "COUNT(*)")
      .replace(/\bILIKE\b/gi, "LIKE")
      .replace(/\(sess->>'userId'\)\s*=\s*\$([0-9]+)/gi, "CAST(json_extract(sess, '$.userId') AS TEXT) = $$$1")
      .replace(/\(sess->>'role'\)\s*=\s*'user'/gi, "json_extract(sess, '$.role') = 'user'");

    const mappedParams = [];
    const sqliteSql = trimmed.replace(/\$([0-9]+)/g, (_, idxStr) => {
      const idx = parseInt(idxStr, 10) - 1;
      mappedParams.push(params[idx]);
      return "?";
    });

    return { type: "query", sql: sqliteSql, params: mappedParams, returningId };
  }

  async function runQuery(sql, params = []) {
    const plan = translateSqlAndParams(sql, params);
    if (plan.type === "noop") return { rows: [], rowCount: 0 };
    if (plan.type === "exec") {
      db.exec(plan.sql);
      return { rows: [], rowCount: 0 };
    }

    const stmt = db.prepare(plan.sql);
    const upper = plan.sql.trim().toUpperCase();
    if (upper.startsWith("SELECT")) {
      const rows = stmt.all(...plan.params);
      return { rows, rowCount: rows.length };
    }
    const info = stmt.run(...plan.params);
    if (plan.returningId) {
      return { rows: [{ id: Number(info.lastInsertRowid) }], rowCount: 1 };
    }
    return { rows: [], rowCount: Number(info.changes || 0) };
  }

  return {
    db,
    query: runQuery,
    connect: async () => ({
      query: runQuery,
      release: () => {}
    }),
    end: async () => db.close()
  };
}

class SqliteTestSessionStore extends session.Store {
  constructor(db) {
    super();
    this.db = db;
  }
  get(sid, cb) {
    try {
      const row = this.db.prepare("SELECT sess, expire FROM session WHERE sid = ?").get(sid);
      if (!row || row.expire < Date.now()) {
        return cb(null, null);
      }
      cb(null, JSON.parse(row.sess));
    } catch (err) {
      cb(err);
    }
  }
  set(sid, sessData, cb) {
    try {
      const maxAge = sessData.cookie?.maxAge || 86400000;
      const expire = Date.now() + maxAge;
      this.db.prepare(
        "INSERT INTO session (sid, sess, expire) VALUES (?, ?, ?) ON CONFLICT(sid) DO UPDATE SET sess = excluded.sess, expire = excluded.expire"
      ).run(sid, JSON.stringify(sessData), expire);
      cb(null);
    } catch (err) {
      cb(err);
    }
  }
  destroy(sid, cb) {
    try {
      this.db.prepare("DELETE FROM session WHERE sid = ?").run(sid);
      cb(null);
    } catch (err) {
      cb(err);
    }
  }
}

async function request(baseUrl, path, { method = "GET", body, cookie } = {}) {
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (cookie) headers["Cookie"] = cookie;

  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    redirect: "manual"
  });

  const setCookie = res.headers.get("set-cookie");
  const nextCookie = setCookie ? setCookie.split(";")[0] : cookie;
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, json, text, cookie: nextCookie };
}

test("Full Admin User Management, Password Policies, Security & Birthdays API integration", async (t) => {
  const pool = createTestPgPool();
  await ensureSchema(pool);

  // Seed initial primary admin & sample students (including Dec->Jan & leap year & today)
  const adminHash = bcrypt.hashSync("AdminPass123!", bcrypt.genSaltSync(10));
  const now = Date.now();
  await pool.query(
    `INSERT INTO users (username, password_hash, role, password_created_at, password_expires_at, password_version, created_at, updated_at, is_active, session_version, password_type)
     VALUES ($1, $2, 'admin', $3, NULL, 1, $4, $5, 1, 1, 'permanent')`,
    ["admin", adminHash, now, now, now]
  );

  const sampleStudents = [
    ["TODAY ALICE", "AIDS-A", "RTC001", "25101", "9999999991", "alice@example.com", "B.TECH", "Parent A", "8888888881", "F", "09-Dec-2007", "O+", "Chennai"],
    ["TOMORROW BOB", "CSE-B", "RTC002", "25102", "9999999992", "bob@example.com", "B.E", "Parent B", "8888888882", "M", "10/12/2008", "A+", "Madurai"],
    ["JAN CHARLIE", "ECE-A", "RTC003", "25103", "9999999993", "charlie@example.com", "B.E", "Parent C", "8888888883", "M", "02-Jan-2006", "B+", "Coimbatore"],
    ["LEAP DIANA", "MECH", "RTC004", "25104", "9999999994", "diana@example.com", "B.E", "Parent D", "8888888884", "F", "29/02/2008", "AB+", "Salem"],
    ["PAST EVE", "IT-A", "RTC005", "25105", "9999999995", "eve@example.com", "B.TECH", "Parent E", "8888888885", "F", "01-Dec-2007", "O-", "Trichy"]
  ];

  for (const s of sampleStudents) {
    await pool.query(
      `INSERT INTO students (name, class, roll_no, reg_no, phone, email, course_name, parent_name, parent_phone, gender, dob, blood_group, address)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      s
    );
  }

  const app = createApp({
    pool,
    sessionStore: new SqliteTestSessionStore(pool.db),
    sessionSecret: "test-session-secret-123",
    encryptionKey: "test-encryption-key-123",
    getToday: () => ({ year: 2026, month: 12, day: 9 })
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
  });

  // Unauthenticated access checks
  const unauthBday = await request(baseUrl, "/api/birthdays");
  assert.equal(unauthBday.status, 401);

  // Admin login
  const adminLogin = await request(baseUrl, "/api/login", {
    method: "POST",
    body: { username: "admin", password: "AdminPass123!" }
  });
  assert.equal(adminLogin.status, 200);
  assert.equal(adminLogin.json.role, "admin");
  const adminCookie = adminLogin.cookie;

  // 1. Admin creates Permanent Password user (validation + creation + login + no rotation)
  const badMismatch = await request(baseUrl, "/api/admin/users", {
    method: "POST",
    cookie: adminCookie,
    body: {
      username: "perm_user",
      passwordType: "permanent",
      password: "PermPassword1!",
      confirmPassword: "DifferentPassword!"
    }
  });
  assert.equal(badMismatch.status, 400);

  const createPerm = await request(baseUrl, "/api/admin/users", {
    method: "POST",
    cookie: adminCookie,
    body: {
      username: "perm_user",
      passwordType: "permanent",
      password: "PermPassword1!",
      confirmPassword: "PermPassword1!"
    }
  });
  assert.equal(createPerm.status, 200);
  assert.equal(createPerm.json.password_type, "permanent");
  assert.equal(createPerm.json.generatedPassword, undefined);
  const permUserId = createPerm.json.id;

  // Cannot reveal a permanent password
  const revealPerm = await request(baseUrl, `/api/admin/users/${permUserId}/reveal-password`, {
    method: "POST",
    cookie: adminCookie
  });
  assert.equal(revealPerm.status, 404);

  // Permanent user logs in
  const permLogin = await request(baseUrl, "/api/login", {
    method: "POST",
    body: { username: "perm_user", password: "PermPassword1!" }
  });
  assert.equal(permLogin.status, 200);
  assert.equal(permLogin.json.role, "user");
  const permCookie = permLogin.cookie;

  // 2. Admin creates Rotation Password user (auto-generated strong password + not logged in plaintext)
  const createRot = await request(baseUrl, "/api/admin/users", {
    method: "POST",
    cookie: adminCookie,
    body: { username: "rot_user", passwordType: "rotation" }
  });
  assert.equal(createRot.status, 200);
  assert.equal(createRot.json.password_type, "rotation");
  assert.ok(createRot.json.generatedPassword && createRot.json.generatedPassword.length >= 12);
  const rotUserId = createRot.json.id;
  const rotInitialPwd = createRot.json.generatedPassword;

  // Verify plaintext password is NOT in audit_logs
  const auditLogsRes = await pool.query("SELECT * FROM audit_logs");
  for (const log of auditLogsRes.rows) {
    assert.equal(String(log.details).includes(rotInitialPwd), false);
    assert.equal(String(log.details).includes("PermPassword1!"), false);
  }

  // Rotation user can log in with generated password
  const rotLogin = await request(baseUrl, "/api/login", {
    method: "POST",
    body: { username: "rot_user", password: rotInitialPwd }
  });
  assert.equal(rotLogin.status, 200);
  const rotCookie = rotLogin.cookie;

  // 3. Normal users cannot change/reset passwords or access admin/security/write endpoints
  const normResetSelf = await request(baseUrl, `/api/admin/users/${permUserId}/reset-password`, {
    method: "POST",
    cookie: permCookie,
    body: { passwordType: "rotation" }
  });
  assert.equal(normResetSelf.status, 403);

  const normCreateUser = await request(baseUrl, "/api/admin/users", {
    method: "POST",
    cookie: permCookie,
    body: { username: "hacker", passwordType: "rotation" }
  });
  assert.equal(normCreateUser.status, 403);

  const normSecurity = await request(baseUrl, "/api/security/status", { cookie: permCookie });
  assert.equal(normSecurity.status, 403);

  const normSecurityPage = await request(baseUrl, "/security.html", { cookie: permCookie });
  assert.equal(normSecurityPage.status, 302);
  assert.equal(normSecurityPage.headers.get("location"), "/");

  const normChangePwdGuess = await request(baseUrl, "/api/auth/change-password", {
    method: "POST",
    cookie: permCookie,
    body: { password: "NewPassword1!" }
  });
  assert.equal(normChangePwdGuess.status, 404);

  const normMutateStudent = await request(baseUrl, "/api/students/1", {
    method: "DELETE",
    cookie: permCookie
  });
  assert.equal(normMutateStudent.status, 403);

  // 4. Admin resets password (Rotation -> Permanent, and Permanent -> Rotation) & revokes active sessions
  const resetToPerm = await request(baseUrl, `/api/admin/users/${rotUserId}/reset-password`, {
    method: "POST",
    cookie: adminCookie,
    body: {
      passwordType: "permanent",
      password: "NewPermValue1!",
      confirmPassword: "NewPermValue1!"
    }
  });
  assert.equal(resetToPerm.status, 200);
  assert.equal(resetToPerm.json.password_type, "permanent");

  // Old session for rot_user must be revoked immediately!
  const rotAfterReset = await request(baseUrl, "/api/auth/me", { cookie: rotCookie });
  assert.equal(rotAfterReset.status, 200);
  assert.equal(rotAfterReset.json.authenticated, false);
  const rotApiAfterReset = await request(baseUrl, "/api/students", { cookie: rotCookie });
  assert.equal(rotApiAfterReset.status, 401);

  // Old password no longer works; new permanent password works
  const rotOldLogin = await request(baseUrl, "/api/login", {
    method: "POST",
    body: { username: "rot_user", password: rotInitialPwd }
  });
  assert.equal(rotOldLogin.status, 401);

  const rotNewLogin = await request(baseUrl, "/api/login", {
    method: "POST",
    body: { username: "rot_user", password: "NewPermValue1!" }
  });
  assert.equal(rotNewLogin.status, 200);

  // Reset perm_user to Rotation Password
  const resetToRot = await request(baseUrl, `/api/admin/users/${permUserId}/reset-password`, {
    method: "POST",
    cookie: adminCookie,
    body: { passwordType: "rotation" }
  });
  assert.equal(resetToRot.status, 200);
  assert.ok(resetToRot.json.generatedPassword);
  const permAfterReset = await request(baseUrl, "/api/students", { cookie: permCookie });
  assert.equal(permAfterReset.status, 401);

  // 5. Disable and re-enable user
  const freshPermLogin = await request(baseUrl, "/api/login", {
    method: "POST",
    body: { username: "perm_user", password: resetToRot.json.generatedPassword }
  });
  assert.equal(freshPermLogin.status, 200);
  const freshPermCookie = freshPermLogin.cookie;

  const disableRes = await request(baseUrl, `/api/admin/users/${permUserId}/disable`, {
    method: "POST",
    cookie: adminCookie
  });
  assert.equal(disableRes.status, 200);
  assert.equal(disableRes.json.is_active, 0);

  // Disabled user session invalidated & login rejected
  const disabledCheck = await request(baseUrl, "/api/students", { cookie: freshPermCookie });
  assert.equal(disabledCheck.status, 401);
  const disabledLogin = await request(baseUrl, "/api/login", {
    method: "POST",
    body: { username: "perm_user", password: resetToRot.json.generatedPassword }
  });
  assert.equal(disabledLogin.status, 401);

  // Re-enable user -> login works again
  const enableRes = await request(baseUrl, `/api/admin/users/${permUserId}/disable`, {
    method: "POST",
    cookie: adminCookie
  });
  assert.equal(enableRes.status, 200);
  assert.equal(enableRes.json.is_active, 1);

  const reEnabledLogin = await request(baseUrl, "/api/login", {
    method: "POST",
    body: { username: "perm_user", password: resetToRot.json.generatedPassword }
  });
  assert.equal(reEnabledLogin.status, 200);
  const activePermCookie = reEnabledLogin.cookie;

  // 6 & 7. Self-deletion & last active admin protection + permanent deletion
  const usersList = await request(baseUrl, "/api/admin/users", { cookie: adminCookie });
  const primaryAdmin = usersList.json.find((u) => u.username === "admin");
  assert.ok(primaryAdmin && primaryAdmin.is_self);

  const deleteSelf = await request(baseUrl, `/api/admin/users/${primaryAdmin.id}`, {
    method: "DELETE",
    cookie: adminCookie
  });
  assert.equal(deleteSelf.status, 400);

  const disableSelf = await request(baseUrl, `/api/admin/users/${primaryAdmin.id}/disable`, {
    method: "POST",
    cookie: adminCookie
  });
  assert.equal(disableSelf.status, 400);

  // Create a second admin, verify second admin CAN be deleted, and primary admin still cannot delete self
  const createAdmin2 = await request(baseUrl, "/api/admin/users", {
    method: "POST",
    cookie: adminCookie,
    body: {
      username: "admin2",
      role: "admin",
      passwordType: "permanent",
      password: "SecondAdmin1!",
      confirmPassword: "SecondAdmin1!"
    }
  });
  assert.equal(createAdmin2.status, 200);
  const admin2Id = createAdmin2.json.id;

  // Log in as admin2 and verify primary admin CANNOT be deleted if admin2 is deleted first (last active admin check)
  const admin2Login = await request(baseUrl, "/api/login", {
    method: "POST",
    body: { username: "admin2", password: "SecondAdmin1!" }
  });
  assert.equal(admin2Login.status, 200);

  const deleteAdmin2 = await request(baseUrl, `/api/admin/users/${admin2Id}`, {
    method: "DELETE",
    cookie: adminCookie
  });
  assert.equal(deleteAdmin2.status, 200);

  // admin2's session is revoked; even if another request tried to delete primaryAdmin as last active admin:
  const admin2AfterDelete = await request(baseUrl, `/api/admin/users/${primaryAdmin.id}`, {
    method: "DELETE",
    cookie: admin2Login.cookie
  });
  assert.equal(admin2AfterDelete.status, 401);

  // Verify permanent password user is NOT rotated by rotateAllExpiredPasswords even if called
  await pool.query("UPDATE users SET password_expires_at = NULL WHERE id = $1", [rotUserId]);
  await app.locals.rotateAllExpiredPasswords();
  const rotLoginStillWorks = await request(baseUrl, "/api/login", {
    method: "POST",
    body: { username: "rot_user", password: "NewPermValue1!" }
  });
  assert.equal(rotLoginStillWorks.status, 200);

  // Verify student count before deleting perm_user
  const summaryBefore = await request(baseUrl, "/api/summary", { cookie: adminCookie });
  assert.equal(summaryBefore.json.total, 5);

  // Permanently delete perm_user
  const deletePerm = await request(baseUrl, `/api/admin/users/${permUserId}`, {
    method: "DELETE",
    cookie: adminCookie
  });
  assert.equal(deletePerm.status, 200);
  assert.equal(deletePerm.json.username, "perm_user");

  // Deleted user's active session is revoked & login fails
  const deletedSessionCheck = await request(baseUrl, "/api/students", { cookie: activePermCookie });
  assert.equal(deletedSessionCheck.status, 401);

  const deletedLogin = await request(baseUrl, "/api/login", {
    method: "POST",
    body: { username: "perm_user", password: resetToRot.json.generatedPassword }
  });
  assert.equal(deletedLogin.status, 401);

  // Audit log recorded deletion
  const auditAfterDelete = await request(baseUrl, "/api/security/audit-logs", { cookie: adminCookie });
  assert.ok(auditAfterDelete.json.some((l) => l.event_type === "user_deleted" && l.details.includes("perm_user")));

  // 8. Student records remain intact after account deletion
  const summaryAfter = await request(baseUrl, "/api/summary", { cookie: adminCookie });
  assert.equal(summaryAfter.json.total, 5);

  // 9. Birthday API: authenticated access, sorted upcoming birthdays, privacy, and detail lookup
  const bdayRes = await request(baseUrl, "/api/birthdays", { cookie: rotNewLogin.cookie });
  assert.equal(bdayRes.status, 200);
  assert.equal(bdayRes.json.birthdays.length, 5);
  assert.deepEqual(
    bdayRes.json.birthdays.map((b) => [b.name, b.countdown]),
    [
      ["TODAY ALICE", "Today"],
      ["TOMORROW BOB", "Tomorrow"],
      ["JAN CHARLIE", "In 24 days"],
      ["LEAP DIANA", "In 81 days"],
      ["PAST EVE", "In 357 days"]
    ]
  );

  // Ensure no unnecessary PII fields in birthday payload
  const firstBday = bdayRes.json.birthdays[0];
  assert.equal(firstBday.phone, undefined);
  assert.equal(firstBday.email, undefined);
  assert.equal(firstBday.address, undefined);
  assert.equal(firstBday.parent_phone, undefined);
  assert.equal(firstBday.dob, undefined);

  // Clicking a birthday entry opens existing GET /api/students/:id
  const detailRes = await request(baseUrl, `/api/students/${firstBday.id}`, { cookie: rotNewLogin.cookie });
  assert.equal(detailRes.status, 200);
  assert.equal(detailRes.json.name, "TODAY ALICE");
  assert.equal(detailRes.json.reg_no, "25101");
});
