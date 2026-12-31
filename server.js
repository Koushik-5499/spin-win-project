require("dotenv").config({ quiet: true });
const crypto = require("crypto");
const express = require("express");
const session = require("express-session");
const path = require("path");
const { verifyFirebaseIdToken, isAuthorizedSpinAdmin } = require("./gateway/firebase-auth");

const SPIN_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "X-XSS-Protection": "1; mode=block",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(self), geolocation=(self)"
};

const BLOCKED_SPIN_INTERNAL_PATHS = new Set([
  "/vercel.json",
  "/firebase.json",
  "/firestore.rules",
  "/storage.rules",
  "/readme.md"
]);

const SPIN_ADMIN_ASSET_PATHS = new Set([
  "/css/style.css",
  "/css/dashboard.css",
  "/js/firebase-config.js",
  "/js/access-gate.js",
  "/js/uploads.js",
  "/js/login.js",
  "/js/dashboard.js"
]);

/**
 * Resolve and validate APP_MODE.
 * Missing or empty defaults to "spin". Any value other than "spin" or "student" fails fast.
 */
function resolveAppMode(rawMode) {
  if (rawMode === undefined || rawMode === null || String(rawMode).trim() === "") {
    return "spin";
  }
  const normalized = String(rawMode).trim().toLowerCase();
  if (normalized === "spin" || normalized === "student") {
    return normalized;
  }
  throw new Error(`Invalid APP_MODE "${String(rawMode).trim()}". Expected "spin" or "student".`);
}

function hasStudentEnvConfig(env) {
  return ["DATABASE_URL", "SESSION_SECRET", "PASSWORD_ENCRYPTION_KEY"].every(
    (name) => env[name] && String(env[name]).trim() !== ""
  );
}

/**
 * Validate required C29 production environment variables without exposing their values.
 */
function validateStudentEnv(env) {
  const requiredVars = ["DATABASE_URL", "SESSION_SECRET", "PASSWORD_ENCRYPTION_KEY"];
  const missing = requiredVars.filter((name) => !env[name] || String(env[name]).trim() === "");
  if (missing.length > 0) {
    throw new Error(`Missing required environment variable(s) for APP_MODE=student: ${missing.join(", ")}`);
  }
}

function applySpinHeaders(res) {
  for (const [header, value] of Object.entries(SPIN_HEADERS)) {
    res.setHeader(header, value);
  }
}

function ensureCsrfToken(req) {
  if (!req.session) return null;
  if (!req.session.csrfToken) {
    req.session.csrfToken = crypto.randomBytes(32).toString("hex");
  }
  return req.session.csrfToken;
}

function timingSafeMatch(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isValidSameOrigin(req) {
  const origin = req.get("origin");
  const host = req.get("host");
  if (!origin || !host) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function verifyCsrf(req) {
  if (!req.session || !req.session.csrfToken) return false;
  if (!isValidSameOrigin(req)) return false;
  const provided = req.get("x-csrf-token") || (req.body && req.body._csrf) || "";
  return timingSafeMatch(String(provided), req.session.csrfToken);
}

function saveSessionAsync(req) {
  return new Promise((resolve, reject) => {
    if (!req.session) return resolve();
    req.session.save((err) => (err ? reject(err) : resolve()));
  });
}

async function ensureGatewayState(pool, defaultMode) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS gateway_state (
      id INTEGER PRIMARY KEY,
      active_app TEXT NOT NULL,
      updated_at BIGINT,
      updated_by TEXT
    )
  `);
  const existing = await pool.query(`SELECT active_app FROM gateway_state WHERE id = 1`);
  if (existing.rows.length > 0) {
    const persisted = String(existing.rows[0].active_app || "").trim().toLowerCase();
    if (persisted === "spin" || persisted === "student") {
      return persisted;
    }
  }
  await pool.query(
    `INSERT INTO gateway_state (id, active_app, updated_at, updated_by)
     VALUES (1, $1, $2, $3)
     ON CONFLICT (id) DO UPDATE SET active_app = $1, updated_at = $2, updated_by = $3`,
    [defaultMode, Date.now(), "startup"]
  );
  return defaultMode;
}

/**
 * Build the Spin & Win static Express router without loading C29 or PostgreSQL.
 */
function buildSpinRouter(spinDirectory, options = {}) {
  const router = express.Router();
  const requireServerAdminSession = Boolean(options.requireServerAdminSession);

  router.use((req, res, next) => {
    applySpinHeaders(res);
    next();
  });

  // Never let /api/* fall through to static files in Spin mode.
  router.use("/api", (req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  // Block internal config, rules, and repository documentation files.
  router.use((req, res, next) => {
    if (BLOCKED_SPIN_INTERNAL_PATHS.has(req.path.toLowerCase())) {
      return res.status(404).json({ error: "Not found" });
    }
    next();
  });

  // Replicate Vercel rewrite: /admin -> login.html
  router.get(["/admin", "/admin/"], (req, res) => {
    res.sendFile(path.join(spinDirectory, "login.html"));
  });

  // Server-side guard for Spin & Win Admin Dashboard when session store is active
  router.get(["/dashboard", "/dashboard.html"], (req, res, next) => {
    if (requireServerAdminSession && (!req.session || !req.session.spinAdmin)) {
      return res.redirect("/admin");
    }
    next();
  });

  router.use(
    express.static(spinDirectory, {
      extensions: ["html"],
      redirect: false,
      dotfiles: "ignore"
    })
  );

  router.use((req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  return router;
}

/**
 * Mount authenticated server-side gateway & global application switching endpoints.
 */
function mountGatewayControlRoutes(gatewayApp, { env, verifyToken, gatewayState, setGlobalActiveApp }) {
  const jsonParser = express.json({ limit: "32kb" });

  gatewayApp.post("/gateway/spin/session", jsonParser, async (req, res) => {
    try {
      const idToken = req.body && req.body.idToken;
      if (!idToken || typeof idToken !== "string") {
        return res.status(400).json({ error: "Firebase ID token is required" });
      }

      const verified = await verifyToken(idToken);
      if (!verified || !verified.email) {
        return res.status(401).json({ error: "Invalid Firebase authentication token" });
      }

      if (!verified.emailVerified) {
        if (req.session && req.session.spinAdmin) {
          delete req.session.spinAdmin;
          await saveSessionAsync(req);
        }
        return res.status(403).json({
          error: "Email verification is required before accessing the Admin Dashboard.",
          code: "EMAIL_NOT_VERIFIED"
        });
      }

      if (!isAuthorizedSpinAdmin(verified, env)) {
        if (req.session && req.session.spinAdmin) {
          delete req.session.spinAdmin;
          await saveSessionAsync(req);
        }
        return res.status(403).json({
          error: "Access denied. This account is not authorized as an administrator.",
          code: "NOT_AUTHORIZED_ADMIN"
        });
      }

      req.session.spinAdmin = {
        uid: verified.uid,
        email: verified.email,
        verifiedAt: Date.now()
      };
      const csrfToken = ensureCsrfToken(req);
      await saveSessionAsync(req);

      return res.status(200).json({
        authenticated: true,
        email: verified.email,
        csrfToken,
        activeApp: gatewayState.activeApp
      });
    } catch (err) {
      return res.status(401).json({ error: err.message || "Authentication failed" });
    }
  });

  gatewayApp.get("/gateway/spin/me", (req, res) => {
    if (!req.session || !req.session.spinAdmin) {
      return res.status(401).json({ authenticated: false });
    }
    const csrfToken = ensureCsrfToken(req);
    return res.status(200).json({
      authenticated: true,
      email: req.session.spinAdmin.email,
      csrfToken,
      activeApp: gatewayState.activeApp
    });
  });

  gatewayApp.post("/gateway/spin/logout", jsonParser, async (req, res) => {
    if (!req.session || !req.session.spinAdmin) {
      return res.status(200).json({ success: true });
    }
    if (!verifyCsrf(req)) {
      return res.status(403).json({ error: "Invalid CSRF token" });
    }
    delete req.session.spinAdmin;
    await saveSessionAsync(req);
    return res.status(200).json({ success: true });
  });

  gatewayApp.get("/gateway/session-info", (req, res) => {
    const hasSpinAdmin = Boolean(req.session && req.session.spinAdmin);
    const c29Authenticated = Boolean(req.session && req.session.userId);
    if (!hasSpinAdmin && !c29Authenticated) {
      return res.status(401).json({ authenticated: false });
    }
    const csrfToken = ensureCsrfToken(req);
    return res.status(200).json({
      authenticated: true,
      hasSpinAdmin,
      spinAdminEmail: hasSpinAdmin ? req.session.spinAdmin.email : null,
      c29Authenticated,
      c29Role: c29Authenticated ? req.session.role || "user" : null,
      activeApp: gatewayState.activeApp,
      csrfToken
    });
  });

  gatewayApp.post("/gateway/switch/student", jsonParser, async (req, res) => {
    if (!req.session || (!req.session.spinAdmin && !req.session.userId)) {
      return res.status(401).json({ error: "Authentication required" });
    }
    if (!req.session.spinAdmin) {
      return res.status(403).json({ error: "Forbidden: Spin & Win administrator authentication required" });
    }
    if (!verifyCsrf(req)) {
      return res.status(403).json({ error: "Invalid CSRF token" });
    }

    await setGlobalActiveApp("student", req.session.spinAdmin.email || "spin-admin");
    return res.status(200).json({
      success: true,
      activeApp: "student",
      redirectUrl: req.session.userId ? "/" : "/login.html"
    });
  });

  gatewayApp.post("/gateway/switch/spin", jsonParser, async (req, res) => {
    const hasSpinAdmin = Boolean(req.session && req.session.spinAdmin);
    const isC29Admin = Boolean(req.session && req.session.userId && req.session.role === "admin");

    if (!req.session || (!hasSpinAdmin && !req.session.userId)) {
      return res.status(401).json({ error: "Authentication required" });
    }
    if (!isC29Admin) {
      return res.status(403).json({ error: "Forbidden: C29 administrator authentication required" });
    }
    if (!verifyCsrf(req)) {
      return res.status(403).json({ error: "Invalid CSRF token" });
    }

    await setGlobalActiveApp("spin", req.session.username || "c29-admin");
    return res.status(200).json({
      success: true,
      activeApp: "spin",
      redirectUrl: hasSpinAdmin ? "/dashboard.html" : "/admin"
    });
  });
}

/**
 * Create and initialize the unified Express gateway.
 * When C29 DB env vars (or options.pool) are present, both Spin & Win and C29 are
 * mounted simultaneously with server-side session routing and CSRF-protected switching.
 */
async function createGateway(options = {}) {
  const env = options.env || process.env;
  const mode = resolveAppMode(options.mode !== undefined ? options.mode : env.APP_MODE);
  const spinDirectory = options.spinDirectory || path.join(__dirname, "apps", "spin-win");
  const hasStudentConfig = Boolean(options.pool || hasStudentEnvConfig(env));

  if (mode === "student" && !hasStudentConfig) {
    validateStudentEnv(env);
  }

  const gatewayState = { activeApp: mode };

  const gatewayApp = express();
  gatewayApp.set("trust proxy", 1);
  gatewayApp.disable("x-powered-by");

  gatewayApp.get("/health", (req, res) => {
    res.status(200).json({ status: "ok", mode: gatewayState.activeApp });
  });

  // Spin-only standalone mode (when no C29 DB environment is configured)
  if (!hasStudentConfig) {
    gatewayApp.use(buildSpinRouter(spinDirectory, { requireServerAdminSession: false }));
    return {
      app: gatewayApp,
      mode,
      close: async () => {}
    };
  }

  if (mode === "student" || !options.pool) {
    validateStudentEnv(env);
  }

  const sessionSecret = options.sessionSecret || env.SESSION_SECRET;
  const encryptionKey = options.encryptionKey || env.PASSWORD_ENCRYPTION_KEY;

  const { createApp, ensureSchema } = require("./apps/student-database/backend/server");
  let pool = options.pool;
  let ownsPool = false;

  if (!pool) {
    const { Pool } = require("pg");
    const dbUrl = String(env.DATABASE_URL);
    pool = new Pool({
      connectionString: dbUrl,
      ssl: dbUrl.includes("localhost") ? false : { rejectUnauthorized: false }
    });
    pool.on("error", (err) => {
      console.error("PostgreSQL pool error:", err.message);
    });
    ownsPool = true;
  }

  try {
    await ensureSchema(pool);
    gatewayState.activeApp = await ensureGatewayState(pool, mode);
  } catch (err) {
    if (ownsPool && typeof pool.end === "function") {
      await pool.end().catch(() => {});
    }
    throw err;
  }

  const setGlobalActiveApp = async (nextApp, updatedBy) => {
    await pool.query(
      `INSERT INTO gateway_state (id, active_app, updated_at, updated_by)
       VALUES (1, $1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET active_app = $1, updated_at = $2, updated_by = $3`,
      [nextApp, Date.now(), String(updatedBy || "system")]
    );
    gatewayState.activeApp = nextApp;
  };

  const pgSession = require("connect-pg-simple")(session);
  const sessionStore =
    options.sessionStore ||
    new pgSession({
      pool,
      tableName: "session"
    });

  const sessionMiddleware = session({
    store: sessionStore,
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      secure: env.NODE_ENV === "production",
      httpOnly: true,
      sameSite: "lax",
      maxAge: 24 * 60 * 60 * 1000
    }
  });

  const studentApp = createApp({
    pool,
    sessionSecret,
    encryptionKey,
    sessionStore,
    getToday: options.getToday
  });

  const spinRouter = buildSpinRouter(spinDirectory, { requireServerAdminSession: true });
  const verifyToken =
    options.verifyFirebaseToken ||
    ((idToken) =>
      verifyFirebaseIdToken(idToken, {
        projectId: env.FIREBASE_PROJECT_ID
      }));

  // 1. Shared session middleware (used by gateway controls and reused by C29)
  gatewayApp.use(sessionMiddleware);

  // 2. Gateway authentication & global application switching endpoints
  mountGatewayControlRoutes(gatewayApp, { env, verifyToken, gatewayState, setGlobalActiveApp });

  // 3. Spin & Win Admin entrypoints and guarded dashboard (always reachable by authorized admins)
  gatewayApp.get(["/admin", "/admin/"], (req, res) => {
    applySpinHeaders(res);
    return res.sendFile(path.join(spinDirectory, "login.html"));
  });

  gatewayApp.get(["/dashboard", "/dashboard.html"], (req, res) => {
    applySpinHeaders(res);
    if (!req.session || !req.session.spinAdmin) {
      return res.redirect("/admin");
    }
    return res.sendFile(path.join(spinDirectory, "dashboard.html"));
  });

  gatewayApp.get(Array.from(SPIN_ADMIN_ASSET_PATHS), (req, res, next) => {
    applySpinHeaders(res);
    return res.sendFile(path.join(spinDirectory, req.path.slice(1)), (err) => {
      if (err) next();
    });
  });

  gatewayApp.use("/assets", (req, res, next) => {
    applySpinHeaders(res);
    return express.static(path.join(spinDirectory, "assets"), { dotfiles: "ignore" })(req, res, next);
  });

  // 4. Global persisted application routing between Spin & Win and C29 Student Database
  gatewayApp.use((req, res, next) => {
    if (gatewayState.activeApp === "student") {
      if (req.path === "/login") {
        return res.redirect("/login.html");
      }
      return studentApp(req, res, next);
    }
    return spinRouter(req, res, next);
  });

  const rotationIntervalMs = options.rotationIntervalMs ?? 10 * 60 * 1000;
  const rotationTimer = setInterval(async () => {
    try {
      await studentApp.locals.rotateAllExpiredPasswords();
    } catch (err) {
      console.error("Background rotation check failed:", err.message);
    }
  }, rotationIntervalMs);

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    clearInterval(rotationTimer);
    if (typeof pool.end === "function") {
      await pool.end();
    }
  };

  return {
    app: gatewayApp,
    mode,
    pool,
    rotationTimer,
    close
  };
}

async function startServer() {
  const port = Number(process.env.PORT || 3000);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`Invalid PORT "${process.env.PORT}".`);
  }

  const gateway = await createGateway();
  const httpServer = gateway.app.listen(port, "0.0.0.0", () => {
    console.log(`Unified gateway running in "${gateway.mode}" mode on port ${port}`);
  });

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down unified gateway (${gateway.mode} mode)...`);

    const forceTimer = setTimeout(() => {
      process.exit(1);
    }, 10000);
    forceTimer.unref();

    httpServer.close(async (closeErr) => {
      try {
        await gateway.close();
        clearTimeout(forceTimer);
        process.exit(closeErr ? 1 : 0);
      } catch (err) {
        console.error("Error during graceful shutdown:", err.message);
        clearTimeout(forceTimer);
        process.exit(1);
      }
    });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  return { httpServer, gateway };
}

if (require.main === module) {
  startServer().catch((err) => {
    console.error("Gateway startup failed:", err.message);
    process.exit(1);
  });
}

module.exports = {
  resolveAppMode,
  validateStudentEnv,
  createGateway,
  startServer
};
