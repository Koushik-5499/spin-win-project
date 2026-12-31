require("dotenv").config({ quiet: true });
const express = require("express");
const path = require("path");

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

/**
 * Build the Spin & Win static Express router without loading C29 or PostgreSQL.
 */
function configureSpinMode(gatewayApp, spinDirectory) {
  gatewayApp.use((req, res, next) => {
    for (const [header, value] of Object.entries(SPIN_HEADERS)) {
      res.setHeader(header, value);
    }
    next();
  });

  // Never let /api/* fall through to static files in Spin mode.
  gatewayApp.use("/api", (req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  // Block internal config, rules, and repository documentation files.
  gatewayApp.use((req, res, next) => {
    if (BLOCKED_SPIN_INTERNAL_PATHS.has(req.path.toLowerCase())) {
      return res.status(404).json({ error: "Not found" });
    }
    next();
  });

  // Replicate Vercel rewrite: /admin -> /login (login.html)
  gatewayApp.get(["/admin", "/admin/"], (req, res) => {
    res.sendFile(path.join(spinDirectory, "login.html"));
  });

  gatewayApp.use(
    express.static(spinDirectory, {
      extensions: ["html"],
      redirect: false,
      dotfiles: "ignore"
    })
  );

  gatewayApp.use((req, res) => {
    res.status(404).json({ error: "Not found" });
  });
}

/**
 * Create and initialize the unified two-mode Express gateway.
 */
async function createGateway(options = {}) {
  const env = options.env || process.env;
  const mode = resolveAppMode(options.mode !== undefined ? options.mode : env.APP_MODE);

  const gatewayApp = express();
  gatewayApp.set("trust proxy", 1);
  gatewayApp.disable("x-powered-by");

  gatewayApp.get("/health", (req, res) => {
    res.status(200).json({ status: "ok", mode });
  });

  if (mode === "spin") {
    const spinDirectory = options.spinDirectory || path.join(__dirname, "apps", "spin-win");
    configureSpinMode(gatewayApp, spinDirectory);
    return {
      app: gatewayApp,
      mode,
      close: async () => {}
    };
  }

  validateStudentEnv(env);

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
  } catch (err) {
    if (ownsPool && typeof pool.end === "function") {
      await pool.end().catch(() => {});
    }
    throw err;
  }

  const studentApp = createApp({
    pool,
    sessionSecret: env.SESSION_SECRET,
    encryptionKey: env.PASSWORD_ENCRYPTION_KEY,
    sessionStore: options.sessionStore,
    getToday: options.getToday
  });

  gatewayApp.use(studentApp);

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

