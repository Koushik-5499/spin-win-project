# Spin & Win + C29 Student Database — Unified Render Service

Unified Node.js + Express 5 gateway serving either **Spin & Win** (`APP_MODE=spin`, default) or **C29 Student Database** (`APP_MODE=student`) from a single Render Web Service (`https://spin-wheel.onrender.com`).

## Workspace Structure

```text
spin-wheel-unified/
├── server.js                 # Unified APP_MODE Express 5 gateway & /health endpoint
├── package.json              # Root dependencies & Node >=22.5.0 engine requirement
├── package-lock.json         # Root lockfile
├── .env.example              # Environment variable template (no real secrets)
├── .gitignore                # Protects .env, node_modules, databases, Excel/CSV/VCF PII, logs
├── apps/
│   ├── spin-win/             # Spin & Win static client + Firebase upload/dashboard hardening
│   └── student-database/     # Preserved C29 Student Database (Express 5 + Neon PostgreSQL)
├── firebase-security/        # Hardened Firestore & Storage rules + emulator test suites
└── tests/
    └── gateway.test.js       # Unified gateway mode, routing, and isolation tests
```

## Two-Mode Behavior (`APP_MODE`)

| `APP_MODE` | Active Application | Database Requirement |
| :--- | :--- | :--- |
| `spin` (or empty/unset) | Spin & Win (`apps/spin-win/`) | None (does not load C29 or PostgreSQL) |
| `student` | C29 Student Database (`apps/student-database/`) | Requires `DATABASE_URL`, `SESSION_SECRET`, `PASSWORD_ENCRYPTION_KEY` |
| Any other value | Fails fast on startup (exit code `1`) | — |

- **Shared Health Check:** `GET /health` returns `200 {"status":"ok","mode":"<spin|student>"}` in both modes without authentication or database access.
- **Spin Mode Routing:** Serves `apps/spin-win/` with HTML extension resolution (`cleanUrls`), maps `GET /admin` to `login.html`, applies `vercel.json` security/permissions headers (`Permissions-Policy: camera=(self), geolocation=(self)`), and returns `404` JSON on `/api/*`.
- **Student Mode Routing:** Validates required C29 environment variables, runs `ensureSchema(pool)`, mounts `createApp({ pool })` with `trust proxy = 1`, and starts the 10-minute password-rotation background interval with graceful `SIGINT`/`SIGTERM` shutdown.

## Render Web Service Settings

- **Runtime:** Node.js (`>=22.5.0`)
- **Build Command:** `npm install`
- **Start Command:** `npm start`
- **Health Check Path:** `/health`
- **Environment Variables (`spin` mode):**
  - `APP_MODE=spin`
  - `NODE_ENV=production`
- **Environment Variables (`student` mode):**
  - `APP_MODE=student`
  - `NODE_ENV=production`
  - `DATABASE_URL` (Neon PostgreSQL connection string)
  - `SESSION_SECRET`
  - `PASSWORD_ENCRYPTION_KEY`
  - Optional: `PASSWORD_ROTATION_ENABLED`, `PASSWORD_ROTATION_DAYS`, `APP_TIMEZONE`

## Local Verification

```bash
npm test
```

## Source Baselines

- **Spin & Win:** `/data/spin-win-project` (`main` @ `b482d3505e0d52e4621a255969429c9f1e6f0404`, with Phase 5.2 upload hardening in `apps/spin-win/js/`)
- **C29 Student Database:** `/data/C29-student-database-main` (`main` @ `e4229559e78b474fe935c597881f1d86cc2a84c9`, unmodified)
