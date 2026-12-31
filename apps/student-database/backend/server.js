require("dotenv").config();
const express = require("express");
const session = require("express-session");
const pgSession = require("connect-pg-simple")(session);
const bcrypt = require("bcryptjs");
const path = require("path");
const crypto = require("crypto");
const { Pool } = require("pg");
const pg = require("pg");
const { getTodayParts, getUpcomingBirthdays } = require("./birthdays");

// Parse Postgres BIGINT (type 20) as JavaScript numbers for timestamps
pg.types.setTypeParser(20, function (val) {
  return parseInt(val, 10);
});

const UPPER_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const LOWER_CHARS = "abcdefghijkmnpqrstuvwxyz";
const DIGIT_CHARS = "23456789";
const SYMBOL_CHARS = "!@#$%&*?";
const ALL_PASSWORD_CHARS = UPPER_CHARS + LOWER_CHARS + DIGIT_CHARS + SYMBOL_CHARS;

function generateStrongPassword(length = 14) {
  const chars = [];
  for (let i = 0; i < 2; i++) {
    chars.push(UPPER_CHARS[crypto.randomInt(UPPER_CHARS.length)]);
    chars.push(LOWER_CHARS[crypto.randomInt(LOWER_CHARS.length)]);
    chars.push(DIGIT_CHARS[crypto.randomInt(DIGIT_CHARS.length)]);
    chars.push(SYMBOL_CHARS[crypto.randomInt(SYMBOL_CHARS.length)]);
  }
  while (chars.length < length) {
    chars.push(ALL_PASSWORD_CHARS[crypto.randomInt(ALL_PASSWORD_CHARS.length)]);
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
}

function parsePositiveIntId(rawId) {
  const num = Number(rawId);
  if (!Number.isInteger(num) || num <= 0) return null;
  return num;
}

const SAFE_SELFIE_DATA_URL_REGEX = /^data:image\/(jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
const MAX_SELFIE_DATA_URL_LEN = 450000;

function sanitizeSelfieDataUrl(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_SELFIE_DATA_URL_LEN || !SAFE_SELFIE_DATA_URL_REGEX.test(trimmed)) {
    return false;
  }
  return trimmed;
}

async function ensureSchema(pool) {
  await pool.query(`
    ALTER TABLE users ADD COLUMN IF NOT EXISTS password_type VARCHAR(20) DEFAULT 'rotation';
  `);
  await pool.query(`
    ALTER TABLE user_activity_logs ADD COLUMN IF NOT EXISTS user_role VARCHAR(20) DEFAULT 'user';
  `);
  await pool.query(`
    ALTER TABLE user_activity_logs ADD COLUMN IF NOT EXISTS selfie_image TEXT;
  `);
  await pool.query(`
    ALTER TABLE user_activity_logs ADD COLUMN IF NOT EXISTS firebase_upload_id VARCHAR(128);
  `);
  await pool.query(`
    ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS selfie_image TEXT;
  `);
  await pool.query(`
    ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS firebase_upload_id VARCHAR(128);
  `);
  await pool.query(`
    UPDATE users
    SET password_type = 'permanent'
    WHERE role = 'admin'
      AND password_expires_at IS NULL
      AND (password_type IS NULL OR password_type = 'rotation');
  `);
}

function createApp(options = {}) {
  const pool = options.pool;
  const sessionSecret = options.sessionSecret || process.env.SESSION_SECRET;
  const encKey = options.encryptionKey || process.env.PASSWORD_ENCRYPTION_KEY;

  if (!pool) throw new Error("Database pool is required");
  if (!sessionSecret) throw new Error("SESSION_SECRET environment variable is required");
  if (!encKey) throw new Error("PASSWORD_ENCRYPTION_KEY environment variable is required");

  const app = express();
  const userActivityRateLimit = new Map();

  app.use(express.json({ limit: "1mb" }));
  app.set("trust proxy", 1);

  function getEncryptionKey() {
    return crypto.createHash("sha256").update(encKey).digest();
  }

  function encryptPassword(text) {
    const key = getEncryptionKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    let encrypted = cipher.update(text, "utf8", "hex");
    encrypted += cipher.final("hex");
    const authTag = cipher.getAuthTag().toString("hex");
    return `${iv.toString("hex")}:${authTag}:${encrypted}`;
  }

  function decryptPassword(encryptedData) {
    if (!encryptedData) return null;
    const parts = encryptedData.split(":");
    if (parts.length !== 3) return null;
    const [ivHex, authTagHex, encrypted] = parts;
    const key = getEncryptionKey();
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
    decipher.setAuthTag(Buffer.from(authTagHex, "hex"));
    try {
      let decrypted = decipher.update(encrypted, "hex", "utf8");
      decrypted += decipher.final("utf8");
      return decrypted;
    } catch (err) {
      return null;
    }
  }

  async function logAudit(username, eventType, details, extra = {}) {
    try {
      const selfieImage = typeof extra.selfie_image === "string" ? extra.selfie_image : null;
      const firebaseUploadId = typeof extra.firebase_upload_id === "string"
        ? extra.firebase_upload_id.slice(0, 128)
        : null;
      const query = `
        INSERT INTO audit_logs (username, event_type, details, selfie_image, firebase_upload_id, created_at)
        VALUES ($1, $2, $3, $4, $5, $6)
      `;
      await pool.query(query, [username, eventType, details, selfieImage, firebaseUploadId, Date.now()]);
    } catch (err) {
      console.error("Failed to write audit log", err);
    }
  }

  async function logUserActivity(username, userId, actionType, data = {}) {
    try {
      const query = `
        INSERT INTO user_activity_logs (
          username, user_id, user_role, action_type, search_field, search_value,
          student_id, student_name, registration_number, class_name, details,
          selfie_image, firebase_upload_id, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
      `;
      await pool.query(query, [
        username || null,
        userId || null,
        data.user_role || "user",
        actionType,
        data.search_field || null,
        data.search_value || null,
        data.student_id || null,
        data.student_name || null,
        data.registration_number || null,
        data.class_name || null,
        data.details || null,
        typeof data.selfie_image === "string" ? data.selfie_image : null,
        typeof data.firebase_upload_id === "string" ? data.firebase_upload_id.slice(0, 128) : null,
        Date.now()
      ]);
    } catch (err) {
      console.error("Failed to write user activity log", err);
    }
  }

  async function revokeUserSessions(dbClient, userId) {
    await dbClient.query("DELETE FROM session WHERE (sess->>'userId') = $1", [String(userId)]);
  }

  async function rotatePasswordIfNeeded(user) {
    if (!user || user.role === "admin") return user;
    if (user.password_type === "permanent" || !user.password_expires_at) return user;

    const res = await pool.query("SELECT * FROM security_settings WHERE id = 1");
    const settings = res.rows[0];
    if (!settings || settings.password_rotation_enabled !== 1) return user;

    const now = Date.now();
    if (user.password_expires_at && now >= user.password_expires_at) {
      const newPassword = generateStrongPassword();
      const salt = bcrypt.genSaltSync(10);
      const hash = bcrypt.hashSync(newPassword, salt);
      const encrypted = encryptPassword(newPassword);
      const newVersion = (user.password_version || 0) + 1;
      const newSessionVersion = (user.session_version || 1) + 1;
      const expiresAt = now + settings.password_rotation_days * 24 * 60 * 60 * 1000;

      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const update = `
          UPDATE users SET
            password_hash = $1,
            password_encrypted_current = $2,
            password_created_at = $3,
            password_expires_at = $4,
            password_version = $5,
            session_version = $6,
            updated_at = $7
          WHERE id = $8
        `;
        await client.query(update, [hash, encrypted, now, expiresAt, newVersion, newSessionVersion, now, user.id]);
        await revokeUserSessions(client, user.id);
        await client.query("COMMIT");

        await logAudit(user.username, "password_rotated", "Automatic normal user password rotation");

        const updatedUserRes = await pool.query("SELECT * FROM users WHERE id = $1", [user.id]);
        return updatedUserRes.rows[0];
      } catch (err) {
        await client.query("ROLLBACK");
        console.error("Password rotation failed", err);
      } finally {
        client.release();
      }
    }
    return user;
  }

  const sessionStore = options.sessionStore || new pgSession({
    pool,
    tableName: "session"
  });

  app.use(session({
    store: sessionStore,
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      secure: process.env.NODE_ENV === "production",
      httpOnly: true,
      sameSite: "lax",
      maxAge: 24 * 60 * 60 * 1000
    }
  }));

  const requirePageAuth = (req, res, next) => {
    if (req.session && req.session.userId) {
      next();
    } else {
      res.redirect("/login.html");
    }
  };

  app.get("/", requirePageAuth, (req, res, next) => next());
  app.get("/index.html", requirePageAuth, (req, res, next) => next());
  app.get("/birthday", requirePageAuth, (req, res) => {
    res.redirect("/?view=birthday");
  });
  app.get("/birthday.html", requirePageAuth, (req, res) => {
    res.redirect("/?view=birthday");
  });
  app.get("/security.html", requirePageAuth, (req, res, next) => {
    if (req.session.role === "admin") {
      next();
    } else {
      res.redirect("/");
    }
  });

  app.use(express.static(path.join(__dirname, "../frontend")));

  app.post("/api/login", async (req, res) => {
    const { username, password, selfie_image, firebase_upload_id } = req.body || {};
    if (!username || !password) return res.status(400).json({ error: "Missing credentials" });

    const sanitizedSelfie = sanitizeSelfieDataUrl(selfie_image);
    if (sanitizedSelfie === false) {
      return res.status(400).json({ error: "Invalid selfie image format" });
    }

    const userRes = await pool.query("SELECT * FROM users WHERE username = $1 AND is_active = 1", [String(username).trim()]);
    let user = userRes.rows[0];

    if (!user) {
      await logAudit(String(username), "login_failed", "User not found or disabled", {
        selfie_image: sanitizedSelfie
      });
      return res.status(401).json({ error: "Invalid username or password" });
    }

    if (user.role === "user") {
      user = await rotatePasswordIfNeeded(user);
    }

    const match = bcrypt.compareSync(String(password), user.password_hash);
    if (!match) {
      await logAudit(user.username, "login_failed", "Invalid password", {
        selfie_image: sanitizedSelfie
      });
      return res.status(401).json({ error: "Invalid username or password" });
    }

    req.session.userId = user.id;
    req.session.username = user.username;
    req.session.role = user.role;
    req.session.password_version = user.password_version;
    req.session.session_version = user.session_version;

    await logAudit(user.username, "login_success", "User logged in successfully", {
      selfie_image: sanitizedSelfie,
      firebase_upload_id
    });
    await logUserActivity(user.username, user.id, "LOGIN", {
      user_role: user.role,
      details: `${user.username} (${user.role}) logged in`,
      selfie_image: sanitizedSelfie,
      firebase_upload_id
    });
    res.json({ success: true, role: user.role, username: user.username });
  });

  app.post("/api/logout", (req, res) => {
    if (req.session && req.session.username) {
      logAudit(req.session.username, "logout", "User logged out");
      if (req.session.role === "user") {
        logUserActivity(req.session.username, req.session.userId, "LOGOUT");
      }
    }
    if (req.session) {
      if (req.session.activeApp === "student" || req.session.spinAdmin) {
        delete req.session.userId;
        delete req.session.username;
        delete req.session.role;
        delete req.session.password_version;
        delete req.session.session_version;
        req.session.activeApp = "student";
        req.session.save(() => {
          res.json({ success: true });
        });
      } else {
        req.session.destroy(() => {
          res.json({ success: true });
        });
      }
    } else {
      res.json({ success: true });
    }
  });

  app.get("/api/auth/me", async (req, res) => {
    if (req.session && req.session.userId) {
      const userRes = await pool.query(
        "SELECT password_version, session_version, role, is_active FROM users WHERE id = $1",
        [req.session.userId]
      );
      const user = userRes.rows[0];

      if (
        !user ||
        user.is_active !== 1 ||
        user.password_version !== req.session.password_version ||
        user.session_version !== req.session.session_version
      ) {
        await logAudit(req.session.username || "unknown", "session_invalidated", "Version mismatch, user deleted, or user disabled");
        if (req.session.role === "user") {
          await logUserActivity(req.session.username || "unknown", req.session.userId, "SESSION_INVALIDATED", {
            details: "Version mismatch, user deleted, or user disabled"
          });
        }
        req.session.destroy(() => {
          res.status(401).json({ authenticated: false, forceLogout: true });
        });
        return;
      }
      res.json({ authenticated: true, username: req.session.username, role: user.role });
    } else {
      res.json({ authenticated: false });
    }
  });

  const requireApiAuth = async (req, res, next) => {
    if (req.session && req.session.userId) {
      const userRes = await pool.query("SELECT * FROM users WHERE id = $1", [req.session.userId]);
      const user = userRes.rows[0];
      if (
        !user ||
        user.is_active !== 1 ||
        user.password_version !== req.session.password_version ||
        user.session_version !== req.session.session_version
      ) {
        await logAudit(req.session.username || "unknown", "session_invalidated", "Version mismatch, user deleted, or user disabled");
        if (req.session.role === "user") {
          await logUserActivity(req.session.username || "unknown", req.session.userId, "SESSION_INVALIDATED", {
            details: "Version mismatch, user deleted, or user disabled"
          });
        }
        req.session.destroy(() => {
          res.status(401).json({ error: "Unauthorized", forceLogout: true });
        });
        return;
      }
      req.user = user;
      next();
    } else {
      res.status(401).json({ error: "Unauthorized" });
    }
  };

  const requireAdmin = (req, res, next) => {
    if (req.user && req.user.role === "admin") {
      next();
    } else {
      res.status(403).json({ error: "Forbidden" });
    }
  };

  app.use("/api/classes", requireApiAuth);
  app.use("/api/students", requireApiAuth);
  app.use("/api/summary", requireApiAuth);
  app.use("/api/birthdays", requireApiAuth);
  app.use("/api/security", requireApiAuth, requireAdmin);
  app.use("/api/admin", requireApiAuth, requireAdmin);

  app.post("/api/activity/log", requireApiAuth, async (req, res) => {
    const { action_type, search_field, search_value, student_id, selfie_image, firebase_upload_id } = req.body || {};

    const sanitizedSelfie = sanitizeSelfieDataUrl(selfie_image);
    if (sanitizedSelfie === false) {
      return res.status(400).json({ error: "Invalid selfie image format" });
    }

    const allowedActions = ["SEARCH", "FILTER", "VIEW_STUDENT", "VIEW_STUDENT_DETAILS"];
    if (!allowedActions.includes(action_type)) {
      return res.status(400).json({ error: "Invalid action type" });
    }

    const now = Date.now();
    const userKey = req.user.id;
    const lastAct = userActivityRateLimit.get(userKey);

    if (lastAct && now - lastAct.time < 2000) {
      if (lastAct.action === action_type && lastAct.search_value === search_value && lastAct.student_id === student_id) {
        return res.json({ success: true, duplicate: true });
      }
      if (lastAct.action === action_type && now - lastAct.time < 400) {
        return res.status(429).json({ error: "Too many requests" });
      }
    }
    userActivityRateLimit.set(userKey, { time: now, action: action_type, search_value, student_id });

    let final_student_name = null;
    let final_reg_no = null;
    let final_class = null;

    if (action_type === "VIEW_STUDENT" || action_type === "VIEW_STUDENT_DETAILS") {
      const parsedStudentId = parsePositiveIntId(student_id);
      if (!parsedStudentId) return res.status(400).json({ error: "Valid student_id required" });
      const studentRes = await pool.query("SELECT name, reg_no, class FROM students WHERE id = $1", [parsedStudentId]);
      const student = studentRes.rows[0];
      if (!student) {
        return res.status(404).json({ error: "Student not found" });
      }
      final_student_name = student.name;
      final_reg_no = student.reg_no;
      final_class = student.class;
    }

    if (action_type === "SEARCH") {
      const validFields = ["name", "class", "phone", "reg_no", "roll_no"];
      if (!validFields.includes(search_field)) {
        return res.status(400).json({ error: "Invalid search field" });
      }
    }

    if (action_type === "FILTER") {
      if (search_field !== "class") {
        return res.status(400).json({ error: "Invalid filter field" });
      }
    }

    let readableDetails = null;
    if (action_type === "SEARCH") {
      readableDetails = `${req.user.username} logged in & searched ${search_field}: "${String(search_value || "").substring(0, 100)}"`;
    } else if (action_type === "FILTER") {
      readableDetails = `${req.user.username} filtered ${search_field}: "${String(search_value || "").substring(0, 100)}"`;
    } else if (final_student_name) {
      readableDetails = `${req.user.username} viewed ${final_student_name} (${final_reg_no})`;
    }

    await logUserActivity(req.user.username, req.user.id, action_type, {
      user_role: req.user.role,
      search_field: search_field || null,
      search_value: search_value ? String(search_value).substring(0, 100) : null,
      student_id: student_id ? parsePositiveIntId(student_id) : null,
      student_name: final_student_name,
      registration_number: final_reg_no,
      class_name: final_class,
      details: readableDetails,
      selfie_image: sanitizedSelfie,
      firebase_upload_id
    });

    res.json({ success: true });
  });

  app.post("/api/auth/heartbeat", requireApiAuth, async (req, res) => {
    await pool.query("UPDATE users SET last_seen_at = $1 WHERE id = $2", [Date.now(), req.user.id]);
    res.json({ success: true });
  });

  app.get("/api/classes", async (req, res) => {
    const classesRes = await pool.query(`
      SELECT DISTINCT class
      FROM students
      WHERE class <> ''
      ORDER BY class
    `);
    res.json(classesRes.rows.map((row) => row.class));
  });

  app.get("/api/birthdays", async (req, res) => {
    try {
      const studentsRes = await pool.query(`
        SELECT id, name, class, reg_no, dob
        FROM students
        WHERE dob IS NOT NULL AND TRIM(dob) <> ''
      `);
      const today = typeof options.getToday === "function" ? options.getToday() : getTodayParts();
      const birthdays = getUpcomingBirthdays(studentsRes.rows, { limit: 10, today });
      const asOf = `${today.year}-${String(today.month).padStart(2, "0")}-${String(today.day).padStart(2, "0")}`;
      res.json({ count: birthdays.length, birthdays, asOf });
    } catch (err) {
      res.status(500).json({ error: "Database error" });
    }
  });

  app.get("/api/students", async (req, res) => {
    const filter = String(req.query.filter || "").trim().toLowerCase();
    const value = String(req.query.value || "").trim();
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);

    let sql = `
      SELECT id, name, class, roll_no, reg_no, phone, parent_phone
      FROM students
      WHERE 1 = 1
    `;
    const params = [];
    let paramCount = 1;

    if (value) {
      if (filter === "name") {
        sql += ` AND name ILIKE $${paramCount++} `;
        params.push(`%${value}%`);
        const prefix = `${value}%`;
        sql += ` ORDER BY CASE WHEN name ILIKE $${paramCount++} THEN 0 ELSE 1 END, name ASC `;
        params.push(prefix);
      } else if (filter === "class") {
        sql += ` AND class = $${paramCount++} `;
        params.push(value);
        sql += ` ORDER BY name `;
      } else if (filter === "phone") {
        sql += ` AND (phone ILIKE $${paramCount++} OR parent_phone ILIKE $${paramCount++}) `;
        params.push(`%${value}%`, `%${value}%`);
        const prefix = `${value}%`;
        sql += ` ORDER BY
          CASE
            WHEN phone ILIKE $${paramCount++} THEN 0
            WHEN parent_phone ILIKE $${paramCount++} THEN 1
            WHEN phone ILIKE $${paramCount++} THEN 2
            ELSE 3
          END, name `;
        params.push(prefix, prefix, `%${value}%`);
      } else if (filter === "reg_no") {
        sql += ` AND reg_no ILIKE $${paramCount++} `;
        params.push(`%${value}%`);
        sql += ` ORDER BY name `;
      } else if (filter === "roll_no") {
        sql += ` AND roll_no ILIKE $${paramCount++} `;
        params.push(`%${value}%`);
        sql += ` ORDER BY name `;
      } else {
        sql += ` ORDER BY name `;
      }
    } else {
      sql += ` ORDER BY name `;
    }

    sql += ` LIMIT $${paramCount++}`;
    params.push(limit);

    const studentsRes = await pool.query(sql, params);
    res.json({ count: studentsRes.rows.length, students: studentsRes.rows });
  });

  app.get("/api/students/:id", async (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid student ID" });
    const studentRes = await pool.query(`SELECT * FROM students WHERE id = $1`, [id]);
    const student = studentRes.rows[0];

    if (!student) return res.status(404).json({ error: "Student not found" });
    res.json(student);
  });

  app.put("/api/students/:id", requireAdmin, async (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid student ID" });
    const {
      name, class: className, roll_no, reg_no, phone, email,
      course_name, parent_name, parent_phone, gender, dob, blood_group, address
    } = req.body || {};
    if (!name || !String(name).trim()) return res.status(400).json({ error: "Name is required" });

    const update = `
      UPDATE students SET
        name = $1, class = $2, roll_no = $3, reg_no = $4, phone = $5, email = $6,
        course_name = $7, parent_name = $8, parent_phone = $9, gender = $10,
        dob = $11, blood_group = $12, address = $13
      WHERE id = $14
    `;
    try {
      await pool.query(update, [
        String(name).trim(), className || "", roll_no || "", reg_no || "", phone || "", email || "",
        course_name || "", parent_name || "", parent_phone || "", gender || "", dob || "", blood_group || "", address || "",
        id
      ]);
      await logAudit(req.user.username, "student_updated", `student_id=${id} fields updated`);
      const studentRes = await pool.query(`SELECT * FROM students WHERE id = $1`, [id]);
      if (!studentRes.rows[0]) return res.status(404).json({ error: "Student not found" });
      res.json(studentRes.rows[0]);
    } catch (err) {
      res.status(500).json({ error: "Database error" });
    }
  });

  app.post("/api/students", requireAdmin, async (req, res) => {
    const {
      name, class: className, roll_no, reg_no, phone, email,
      course_name, parent_name, parent_phone, gender, dob, blood_group, address
    } = req.body || {};
    if (!name || !String(name).trim()) return res.status(400).json({ error: "Name is required" });

    const insert = `
      INSERT INTO students (
        name, class, roll_no, reg_no, phone, email, course_name,
        parent_name, parent_phone, gender, dob, blood_group, address
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      RETURNING id
    `;
    try {
      const result = await pool.query(insert, [
        String(name).trim(), className || "", roll_no || "", reg_no || "", phone || "", email || "",
        course_name || "", parent_name || "", parent_phone || "", gender || "", dob || "", blood_group || "", address || ""
      ]);
      const insertedId = result.rows[0].id;
      await logAudit(req.user.username, "student_created", `student_id=${insertedId}`);
      res.json({ id: insertedId });
    } catch (err) {
      res.status(500).json({ error: "Database error" });
    }
  });

  app.delete("/api/students/:id", requireAdmin, async (req, res) => {
    const id = parsePositiveIntId(req.params.id);
    if (!id) return res.status(400).json({ error: "Invalid student ID" });
    try {
      await pool.query("DELETE FROM students WHERE id = $1", [id]);
      await logAudit(req.user.username, "student_deleted", `student_id=${id}`);
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: "Database error" });
    }
  });

  app.get("/api/summary", async (req, res) => {
    const totalRes = await pool.query("SELECT COUNT(*) AS total FROM students");
    const classesRes = await pool.query("SELECT COUNT(DISTINCT class) AS total FROM students");
    res.json({ total: parseInt(totalRes.rows[0].total, 10), classes: parseInt(classesRes.rows[0].total, 10) });
  });

  app.get("/api/security/status", async (req, res) => {
    const settingsRes = await pool.query("SELECT * FROM security_settings WHERE id = 1");
    const settings = settingsRes.rows[0] || { password_rotation_enabled: 1, password_rotation_days: 7 };
    res.json({
      rotation_enabled: settings.password_rotation_enabled === 1,
      rotation_days: settings.password_rotation_days
    });
  });

  app.post("/api/security/settings", async (req, res) => {
    const { rotation_days } = req.body || {};
    const days = Number(rotation_days);
    if (isNaN(days) || !Number.isInteger(days) || days < 1 || days > 365) {
      return res.status(400).json({ error: "Rotation period must be an integer between 1 and 365" });
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "UPDATE security_settings SET password_rotation_days = $1, updated_at = $2, updated_by = $3 WHERE id = 1",
        [days, Date.now(), req.user.username]
      );

      const usersRes = await client.query(
        "SELECT id, password_created_at FROM users WHERE role = 'user' AND (password_type IS NULL OR password_type = 'rotation')"
      );
      for (const u of usersRes.rows) {
        if (u.password_created_at) {
          const newExpiresAt = u.password_created_at + days * 24 * 60 * 60 * 1000;
          await client.query("UPDATE users SET password_expires_at = $1 WHERE id = $2", [newExpiresAt, u.id]);
        }
      }

      await client.query("COMMIT");
      await logAudit(req.user.username, "rotation_setting_changed", `Rotation period updated to ${days} days for rotation-password normal users`);
      res.json({ success: true });
    } catch (err) {
      await client.query("ROLLBACK");
      res.status(500).json({ error: "Database error" });
    } finally {
      client.release();
    }
  });

  app.get("/api/security/audit-logs", async (req, res) => {
    const logsRes = await pool.query("SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 50");
    res.json(logsRes.rows);
  });

  app.get("/api/admin/users", async (req, res) => {
    const usersRes = await pool.query(`
      SELECT
        id,
        username,
        role,
        COALESCE(password_type, 'rotation') AS password_type,
        password_version,
        password_created_at,
        password_expires_at,
        is_active,
        created_at,
        (password_encrypted_current IS NOT NULL AND COALESCE(password_type, 'rotation') <> 'permanent') AS can_reveal
      FROM users
      ORDER BY CASE WHEN role = 'admin' THEN 0 ELSE 1 END, id ASC
    `);

    const users = usersRes.rows.map((u) => ({
      ...u,
      can_reveal: Boolean(u.can_reveal),
      is_self: Number(u.id) === Number(req.user.id)
    }));
    res.json(users);
  });

  app.get("/api/admin/user-activity", async (req, res) => {
    const { limit = 100, username, action_type, date_from, date_to, search } = req.query;

    let sql = "SELECT * FROM user_activity_logs WHERE 1=1";
    const params = [];
    let paramCount = 1;

    if (username) {
      sql += ` AND username = $${paramCount++}`;
      params.push(username);
    }
    if (action_type) {
      sql += ` AND action_type = $${paramCount++}`;
      params.push(action_type);
    }
    if (date_from) {
      const fromTime = new Date(date_from).setHours(0, 0, 0, 0);
      sql += ` AND created_at >= $${paramCount++}`;
      params.push(fromTime);
    }
    if (date_to) {
      const toTime = new Date(date_to).setHours(23, 59, 59, 999);
      sql += ` AND created_at <= $${paramCount++}`;
      params.push(toTime);
    }
    if (search) {
      sql += ` AND (search_value ILIKE $${paramCount++} OR student_name ILIKE $${paramCount++} OR details ILIKE $${paramCount++} OR username ILIKE $${paramCount++})`;
      const searchPattern = `%${search}%`;
      params.push(searchPattern, searchPattern, searchPattern, searchPattern);
    }

    sql += ` ORDER BY created_at DESC LIMIT $${paramCount++}`;
    params.push(Math.min(Number(limit) || 100, 1000));

    try {
      const logsRes = await pool.query(sql, params);
      res.json(logsRes.rows);
    } catch (err) {
      res.status(500).json({ error: "Database error" });
    }
  });

  app.get("/api/admin/online-users", async (req, res) => {
    const threshold = Date.now() - 90000;
    const usersRes = await pool.query(
      "SELECT id, username, role, is_active, last_seen_at FROM users WHERE role = 'user' AND is_active = 1 AND last_seen_at >= $1 ORDER BY last_seen_at DESC",
      [threshold]
    );
    res.json(usersRes.rows.map((u) => ({ ...u, online: true })));
  });

  app.post("/api/admin/users", async (req, res) => {
    const { username, role, passwordType, password, confirmPassword } = req.body || {};
    const trimmedUsername = typeof username === "string" ? username.trim() : "";

    if (!trimmedUsername || trimmedUsername.length < 2 || trimmedUsername.length > 64 || /\s/.test(trimmedUsername)) {
      return res.status(400).json({ error: "Username must be 2-64 characters without spaces" });
    }

    const targetRole = role ? String(role).trim().toLowerCase() : "user";
    if (!["user", "admin"].includes(targetRole)) {
      return res.status(400).json({ error: "Invalid user role" });
    }

    const resolvedPasswordType = passwordType ? String(passwordType).trim().toLowerCase() : "rotation";
    if (!["permanent", "rotation"].includes(resolvedPasswordType)) {
      return res.status(400).json({ error: "Invalid password type. Must be 'permanent' or 'rotation'" });
    }

    const existingRes = await pool.query("SELECT id FROM users WHERE username = $1", [trimmedUsername]);
    if (existingRes.rows.length > 0) {
      return res.status(400).json({ error: "Username already exists" });
    }

    const settingsRes = await pool.query("SELECT * FROM security_settings WHERE id = 1");
    const settings = settingsRes.rows[0];
    const rotationDays = settings ? settings.password_rotation_days : 7;
    const now = Date.now();

    let hash;
    let encrypted = null;
    let expiresAt = null;
    let generatedPassword = null;

    if (resolvedPasswordType === "permanent") {
      if (typeof password !== "string" || password.length < 6 || password.length > 128) {
        return res.status(400).json({ error: "Permanent password must be between 6 and 128 characters" });
      }
      if (password !== confirmPassword) {
        return res.status(400).json({ error: "Passwords do not match" });
      }
      const salt = bcrypt.genSaltSync(10);
      hash = bcrypt.hashSync(password, salt);
    } else {
      generatedPassword = generateStrongPassword();
      const salt = bcrypt.genSaltSync(10);
      hash = bcrypt.hashSync(generatedPassword, salt);
      encrypted = encryptPassword(generatedPassword);
      expiresAt = targetRole === "user" ? now + rotationDays * 24 * 60 * 60 * 1000 : null;
    }

    const insert = `
      INSERT INTO users (
        username, password_hash, role, password_created_at, password_expires_at,
        password_version, password_encrypted_current, created_at, updated_at, is_active, session_version, last_seen_at, password_type
      ) VALUES ($1, $2, $3, $4, $5, 1, $6, $7, $8, 1, 1, NULL, $9)
      RETURNING id
    `;

    try {
      const result = await pool.query(insert, [
        trimmedUsername, hash, targetRole, now, expiresAt, encrypted, now, now, resolvedPasswordType
      ]);
      const insertedId = result.rows[0].id;
      await logAudit(
        req.user.username,
        "user_created",
        `Created ${targetRole} user ${trimmedUsername} with ${resolvedPasswordType} password`
      );
      const responsePayload = {
        success: true,
        id: insertedId,
        username: trimmedUsername,
        role: targetRole,
        password_type: resolvedPasswordType
      };
      if (generatedPassword) {
        responsePayload.generatedPassword = generatedPassword;
      }
      res.json(responsePayload);
    } catch (err) {
      res.status(500).json({ error: "Database error" });
    }
  });

  app.post("/api/admin/users/:id/disable", async (req, res) => {
    const targetId = parsePositiveIntId(req.params.id);
    if (!targetId) return res.status(400).json({ error: "Invalid user ID" });

    const targetRes = await pool.query("SELECT * FROM users WHERE id = $1", [targetId]);
    const target = targetRes.rows[0];
    if (!target) return res.status(404).json({ error: "User not found" });

    if (Number(target.id) === Number(req.user.id)) {
      return res.status(400).json({ error: "You cannot disable your own account" });
    }

    if (target.role === "admin" && target.is_active === 1) {
      const adminCountRes = await pool.query("SELECT COUNT(*)::int AS cnt FROM users WHERE role = 'admin' AND is_active = 1");
      const activeAdminCount = Number(adminCountRes.rows[0].cnt);
      if (activeAdminCount <= 1) {
        return res.status(400).json({ error: "Cannot disable the last active administrator" });
      }
    }

    const newStatus = target.is_active === 1 ? 0 : 1;
    const newSessionVersion = (target.session_version || 1) + 1;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "UPDATE users SET is_active = $1, session_version = $2, updated_at = $3 WHERE id = $4",
        [newStatus, newSessionVersion, Date.now(), target.id]
      );
      if (newStatus === 0) {
        await revokeUserSessions(client, target.id);
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      return res.status(500).json({ error: "Database error" });
    } finally {
      client.release();
    }

    await logAudit(req.user.username, "user_disabled", `Changed active status for ${target.username} to ${newStatus}`);
    res.json({ success: true, is_active: newStatus });
  });

  app.delete("/api/admin/users/:id", async (req, res) => {
    const targetId = parsePositiveIntId(req.params.id);
    if (!targetId) return res.status(400).json({ error: "Invalid user ID" });

    const client = await pool.connect();
    let target;
    try {
      await client.query("BEGIN");
      const targetRes = await client.query("SELECT * FROM users WHERE id = $1", [targetId]);
      target = targetRes.rows[0];

      if (!target) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "User not found" });
      }

      if (Number(target.id) === Number(req.user.id)) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "You cannot delete your own account" });
      }

      if (target.role === "admin" && target.is_active === 1) {
        const adminCountRes = await client.query("SELECT COUNT(*)::int AS cnt FROM users WHERE role = 'admin' AND is_active = 1");
        const activeAdminCount = Number(adminCountRes.rows[0].cnt);
        if (activeAdminCount <= 1) {
          await client.query("ROLLBACK");
          return res.status(400).json({ error: "Cannot delete the last active administrator" });
        }
      }

      await revokeUserSessions(client, target.id);
      await client.query("DELETE FROM users WHERE id = $1", [target.id]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      return res.status(500).json({ error: "Database error" });
    } finally {
      client.release();
    }

    await logAudit(
      req.user.username,
      "user_deleted",
      `Admin ${req.user.username} permanently deleted user ${target.username} (id=${target.id}, role=${target.role})`
    );
    res.json({ success: true, deletedUserId: target.id, username: target.username });
  });

  app.post("/api/admin/users/:id/reset-password", async (req, res) => {
    const targetId = parsePositiveIntId(req.params.id);
    if (!targetId) return res.status(400).json({ error: "Invalid user ID" });

    const targetRes = await pool.query("SELECT * FROM users WHERE id = $1", [targetId]);
    const target = targetRes.rows[0];
    if (!target) return res.status(404).json({ error: "User not found" });

    const { passwordType, password, confirmPassword } = req.body || {};
    const resolvedPasswordType = passwordType ? String(passwordType).trim().toLowerCase() : "rotation";
    if (!["permanent", "rotation"].includes(resolvedPasswordType)) {
      return res.status(400).json({ error: "Invalid password type. Must be 'permanent' or 'rotation'" });
    }

    const settingsRes = await pool.query("SELECT * FROM security_settings WHERE id = 1");
    const settings = settingsRes.rows[0];
    const rotationDays = settings ? settings.password_rotation_days : 7;
    const now = Date.now();

    let hash;
    let encrypted = null;
    let expiresAt = null;
    let generatedPassword = null;

    if (resolvedPasswordType === "permanent") {
      if (typeof password !== "string" || password.length < 6 || password.length > 128) {
        return res.status(400).json({ error: "Permanent password must be between 6 and 128 characters" });
      }
      if (password !== confirmPassword) {
        return res.status(400).json({ error: "Passwords do not match" });
      }
      const salt = bcrypt.genSaltSync(10);
      hash = bcrypt.hashSync(password, salt);
    } else {
      generatedPassword = generateStrongPassword();
      const salt = bcrypt.genSaltSync(10);
      hash = bcrypt.hashSync(generatedPassword, salt);
      encrypted = encryptPassword(generatedPassword);
      expiresAt = target.role === "user" ? now + rotationDays * 24 * 60 * 60 * 1000 : null;
    }

    const newVersion = (target.password_version || 0) + 1;
    const newSessionVersion = (target.session_version || 1) + 1;

    const update = `
      UPDATE users SET
        password_hash = $1,
        password_encrypted_current = $2,
        password_type = $3,
        password_created_at = $4,
        password_expires_at = $5,
        password_version = $6,
        session_version = $7,
        updated_at = $8
      WHERE id = $9
    `;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(update, [
        hash, encrypted, resolvedPasswordType, now, expiresAt, newVersion, newSessionVersion, now, target.id
      ]);
      await revokeUserSessions(client, target.id);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      return res.status(500).json({ error: "Database error" });
    } finally {
      client.release();
    }

    await logAudit(
      req.user.username,
      "user_password_reset",
      `Admin reset password for ${target.username} (${resolvedPasswordType})`
    );

    const responsePayload = { success: true, password_type: resolvedPasswordType };
    if (generatedPassword) {
      responsePayload.generatedPassword = generatedPassword;
    }
    res.json(responsePayload);
  });

  app.post("/api/admin/users/:id/reveal-password", async (req, res) => {
    const targetId = parsePositiveIntId(req.params.id);
    if (!targetId) return res.status(400).json({ error: "Invalid user ID" });

    const targetRes = await pool.query("SELECT * FROM users WHERE id = $1", [targetId]);
    const target = targetRes.rows[0];
    if (!target) return res.status(404).json({ error: "User not found" });

    if (target.password_type === "permanent" || !target.password_encrypted_current) {
      return res.status(404).json({ error: "Password cannot be revealed for this user" });
    }
    const pwd = decryptPassword(target.password_encrypted_current);
    if (!pwd) {
      return res.status(500).json({ error: "Decryption failed" });
    }
    await logAudit(req.user.username, "user_password_revealed", `Admin revealed current password for ${target.username}`);
    res.json({ password: pwd });
  });

  app.post("/api/admin/users/:id/logout", async (req, res) => {
    const targetId = parsePositiveIntId(req.params.id);
    if (!targetId) return res.status(400).json({ error: "Invalid user ID" });

    const targetRes = await pool.query("SELECT * FROM users WHERE id = $1", [targetId]);
    const target = targetRes.rows[0];
    if (!target) return res.status(404).json({ error: "User not found" });

    const newSessionVersion = (target.session_version || 1) + 1;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE users SET session_version = $1, updated_at = $2 WHERE id = $3", [
        newSessionVersion, Date.now(), target.id
      ]);
      await revokeUserSessions(client, target.id);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      return res.status(500).json({ error: "Database error" });
    } finally {
      client.release();
    }

    await logAudit(req.user.username, "user_logged_out_by_admin", `Admin forced logout for user ${target.username}`);
    await logUserActivity(target.username, target.id, "ADMIN_FORCED_LOGOUT", { details: `Admin: ${req.user.username}` });
    res.json({ success: true });
  });

  app.post("/api/admin/users/logout-all", async (req, res) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE users SET session_version = session_version + 1, updated_at = $1 WHERE role = 'user'", [Date.now()]);
      await client.query("DELETE FROM session WHERE (sess->>'role') = 'user'");
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      return res.status(500).json({ error: "Database error" });
    } finally {
      client.release();
    }

    await logAudit(req.user.username, "admin_logged_out_all_users", "Admin forced logout for all normal users");
    await logUserActivity("SYSTEM", null, "ADMIN_FORCED_LOGOUT_ALL", { details: `Admin: ${req.user.username}` });
    res.json({ success: true });
  });

  app.delete("/api/admin/user-activity/:id/photo", async (req, res) => {
    const activityId = parsePositiveIntId(req.params.id);
    if (!activityId) return res.status(400).json({ error: "Invalid activity ID" });

    const existing = await pool.query(
      "SELECT id, username, firebase_upload_id FROM user_activity_logs WHERE id = $1",
      [activityId]
    );
    const row = existing.rows[0];
    if (!row) return res.status(404).json({ error: "Activity record not found" });

    await pool.query(
      "UPDATE user_activity_logs SET selfie_image = NULL, firebase_upload_id = NULL WHERE id = $1",
      [activityId]
    );
    await logAudit(
      req.user.username,
      "activity_photo_deleted",
      `Deleted activity photo id=${activityId} (user=${row.username || "unknown"})`
    );
    res.json({ success: true, firebase_upload_id: row.firebase_upload_id || null });
  });

  app.delete("/api/security/audit-logs/:id/photo", async (req, res) => {
    const auditId = parsePositiveIntId(req.params.id);
    if (!auditId) return res.status(400).json({ error: "Invalid audit ID" });

    const existing = await pool.query(
      "SELECT id, username, firebase_upload_id FROM audit_logs WHERE id = $1",
      [auditId]
    );
    const row = existing.rows[0];
    if (!row) return res.status(404).json({ error: "Audit record not found" });

    await pool.query(
      "UPDATE audit_logs SET selfie_image = NULL, firebase_upload_id = NULL WHERE id = $1",
      [auditId]
    );
    res.json({ success: true, firebase_upload_id: row.firebase_upload_id || null });
  });

  app.locals.rotateAllExpiredPasswords = async () => {
    const res = await pool.query(
      "SELECT * FROM users WHERE role = 'user' AND is_active = 1 AND (password_type IS NULL OR password_type = 'rotation')"
    );
    for (const user of res.rows) {
      await rotatePasswordIfNeeded(user);
    }
  };

  return app;
}

async function startServer() {
  const PORT = process.env.PORT || 3000;
  const DATABASE_URL = process.env.DATABASE_URL;
  if (!DATABASE_URL) {
    console.error("DATABASE_URL is not set. Failing explicitly to avoid ephemeral SQLite fallback in production.");
    process.exit(1);
  }

  const pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: DATABASE_URL.includes("localhost") ? false : { rejectUnauthorized: false }
  });

  await ensureSchema(pool);
  const app = createApp({ pool });

  const rotationInterval = setInterval(async () => {
    try {
      await app.locals.rotateAllExpiredPasswords();
    } catch (err) {
      console.error("Background rotation check failed", err);
    }
  }, 10 * 60 * 1000);

  const shutdown = async () => {
    clearInterval(rotationInterval);
    await pool.end();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Student database running at http://localhost:${PORT}`);
  });
}

if (require.main === module) {
  startServer().catch((err) => {
    console.error("Failed to start server:", err);
    process.exit(1);
  });
}

module.exports = {
  createApp,
  ensureSchema,
  generateStrongPassword
};
