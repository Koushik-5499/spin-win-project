# C29 Student Database

A simple, fast, and secure student database built with Node.js, Express, and PostgreSQL.
Features advanced role-based access control, automated password rotation, and secure encryption.

## Architecture

**Production Architecture (Render):**
Render → Node.js / Express → PostgreSQL

The live production source of truth is PostgreSQL.
`data/students.db` is retained as a local/reference database and migration source. It is NOT the live production database when `DATABASE_URL` is configured.

- **Backend**: Node.js, Express.js
- **Database**: PostgreSQL (Production) / built-in SQLite (Local Import/Testing fallback)
- **Frontend**: Vanilla HTML/CSS/JavaScript
- **Security**: bcryptjs for hashing, AES-256-GCM for password encryption, connect-pg-simple for persistent session management.

## Features

- **Two Roles**:
  - **USER**: Can search and view student details. Read-only access.
  - **ADMIN**: Can add, edit, and delete students. Can access Security settings.
- **Advanced Authentication**:
  - Secure bcrypt password hashing.
  - Automated password rotation configurable from 1 to 365 days (default 7 days).
  - Sessions automatically invalidated after password changes.
  - Audit logging of security and data events.
- **Admin Security Page**:
  - Change rotation period on the fly.
  - Securely reveal current automatically-generated password.
  - Reset admin password manually.
- **User Activity**:
  - Tracks search queries, class filters, and student detail views.
  - Heartbeat online monitoring.

## Environment Variables

Render needs these environment variables configured in production:

```env
DATABASE_URL=your_postgres_connection_string
SESSION_SECRET=replace_with_a_secure_random_value
PASSWORD_ENCRYPTION_KEY=replace_with_a_secure_32_byte_key
PASSWORD_ROTATION_ENABLED=true
PASSWORD_ROTATION_DAYS=7
```

**Security Notes**:
- `SESSION_SECRET` must be set to run the application.
- `PASSWORD_ENCRYPTION_KEY` is required for encrypting passwords for Admin reveal functionality. It can be any secure random string, the application will automatically derive a 256-bit key using SHA-256.
- NEVER put real secret values in `README.md`, GitHub, `package.json`, `server.js`, or any source file.

## Setup & Deployment

1. **Install Dependencies**:
   ```bash
   npm install
   ```

2. **Import Data** (Requires Excel files in `data/source/`):
   ```bash
   npm run import
   ```

3. **Create Admin User** (Will prompt securely for password):
   ```bash
   npm run create-admin
   ```

4. **Start Server**:
   ```bash
   npm start
   ```

5. **Migrate to PostgreSQL (One-Time Setup)**:
   ```bash
   npm run postgres
   ```
   **Note**: `npm run postgres` is a manual migration utility for moving the existing SQLite data into PostgreSQL. It must NOT run automatically during deployment.

## Production Database Requirement

In production, if `DATABASE_URL` exists, the application uses PostgreSQL. If `DATABASE_URL` is missing in production, the application will stop immediately with a configuration error. It will NOT fall back to `data/students.db` because Render's local filesystem is ephemeral and not suitable for persistent production data.
