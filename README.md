# Spin & Win + C29 Student Database — Unified Render Workspace

This workspace prepares the two-mode integration of **Spin & Win** and **C29 Student Database** into a single Render Web Service deployment (`https://spin-wheel.onrender.com`).

> **Current Phase:** Phase 2 (Backup & Git Preparation). Application source files and the shared Express gateway are not yet populated here; both upstream repositories remain untouched.

## Intended Workspace Layout

```text
spin-wheel-unified/
├── apps/
│   ├── spin-win/             # Unmodified Spin & Win static application (Firebase client)
│   └── student-database/     # Unmodified C29 Student Database app (Express + Neon PostgreSQL)
├── gateway/                  # (Planned Phase 3) Shared Express 5 mode-switching entrypoint
├── .gitignore                # Protects secrets, databases, spreadsheets, contacts, and logs
└── README.md                 # Architecture and integration plan
```

## Two-Mode Gateway Architecture (`APP_MODE`)

A single Express 5 gateway will select exactly one active application at runtime based on the `APP_MODE` environment variable:

1. **`APP_MODE=spin` (Default)**
   - Serves `apps/spin-win/` statically with `extensions: ['html']` (replicating Vercel `cleanUrls`).
   - Maps `GET /admin` to `apps/spin-win/login.html` (replicating Vercel rewrite).
   - Applies the security and permissions headers from Spin & Win's `vercel.json` (`Permissions-Policy: camera=(self), geolocation=(self)`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`).
   - Does **not** initialize PostgreSQL or C29 session middleware.

2. **`APP_MODE=student`**
   - Validates required PostgreSQL and security environment variables (`DATABASE_URL`, `SESSION_SECRET`, `PASSWORD_ENCRYPTION_KEY`).
   - Initializes `pg.Pool`, runs C29's idempotent `ensureSchema(pool)`, mounts `createApp({ pool })`, and starts the background password-rotation interval.
   - Preserves all C29 frontend routes, REST APIs, `connect-pg-simple` sessions, audit logs, and Neon PostgreSQL data without modification.

3. **Shared Health Endpoint**
   - `GET /health` will respond cleanly in both modes for Render health checks without touching the database or triggering C29 auth redirects.

## Source Repositories (Authoritative Baselines)

- **Spin & Win:** `/data/spin-win-project` (`main` @ `b482d3505e0d52e4621a255969429c9f1e6f0404`)
- **C29 Student Database:** `/data/C29-student-database-main` (`main` @ `e4229559e78b474fe935c597881f1d86cc2a84c9`)
