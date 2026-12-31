const { DatabaseSync } = require("node:sqlite");
const bcrypt = require("bcryptjs");
const path = require("path");
const readline = require("readline");
const crypto = require("crypto");
const { Client } = require("pg");
require("dotenv").config({ path: path.join(__dirname, "../.env") });

const encKey = process.env.PASSWORD_ENCRYPTION_KEY;
if (!encKey) {
  console.error("PASSWORD_ENCRYPTION_KEY is required in .env");
  process.exit(1);
}

function encryptPassword(text) {
  const key = crypto.createHash('sha256').update(encKey).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  let encrypted = cipher.update(text, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');
  return `${iv.toString('hex')}:${authTag}:${encrypted}`;
}

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout
});

rl.stdoutMuted = true;

rl.question('Enter password for admin user: ', async function(password) {
  if (!password) {
    console.error("Password cannot be empty!");
    process.exit(1);
  }
  
  const username = "admin";
  const salt = bcrypt.genSaltSync(10);
  const hash = bcrypt.hashSync(password, salt);
  const now = Date.now();
  
  if (process.env.DATABASE_URL) {
    console.log("Saving admin to Postgres...");
    const pgClient = new Client({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL.includes('localhost') ? false : { rejectUnauthorized: false }
    });
    
    try {
      await pgClient.connect();
      
      const res = await pgClient.query("SELECT * FROM users WHERE username = $1", [username]);
      const existingUser = res.rows[0];
      
      await pgClient.query("BEGIN");
      
      if (existingUser) {
        const newVersion = (existingUser.password_version || 0) + 1;
        const newSessionVersion = (existingUser.session_version || 1) + 1;
        const update = `
          UPDATE users SET 
            password_hash = $1, 
            password_encrypted_current = NULL,
            password_created_at = $2,
            password_expires_at = NULL,
            password_version = $3,
            session_version = $4,
            updated_at = $5,
            password_type = 'permanent'
          WHERE username = $6
        `;
        await pgClient.query(update, [hash, now, newVersion, newSessionVersion, now, username]);
        console.log(`\nAdmin user '${username}' already exists. Password updated successfully in Postgres.`);
        
        const log = "INSERT INTO audit_logs (username, event_type, details, created_at) VALUES ($1, $2, $3, $4)";
        await pgClient.query(log, [username, 'user_password_reset', 'Manual admin password reset via CLI', now]);
      } else {
        const insert = `
          INSERT INTO users (
            username, password_hash, role, password_created_at, password_expires_at, 
            password_version, password_encrypted_current, created_at, updated_at, session_version, last_seen_at, password_type
          ) VALUES ($1, $2, $3, $4, NULL, $5, NULL, $6, $7, 1, NULL, 'permanent')
        `;
        await pgClient.query(insert, [username, hash, 'admin', now, 1, now, now]);
        console.log(`\nAdmin user '${username}' created successfully in Postgres.`);
        
        const log = "INSERT INTO audit_logs (username, event_type, details, created_at) VALUES ($1, $2, $3, $4)";
        await pgClient.query(log, [username, 'user_created', 'Admin user created via CLI', now]);
      }
      
      await pgClient.query("COMMIT");
    } catch (err) {
      await pgClient.query("ROLLBACK");
      console.error("Failed to set admin password in Postgres:", err);
    } finally {
      await pgClient.end();
    }
  } else {
    console.log("Saving admin to SQLite...");
    const dbPath = path.join(__dirname, "students.db");
    const db = new DatabaseSync(dbPath);

    db.exec(`
      CREATE TABLE IF NOT EXISTS users (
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
      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT,
        event_type TEXT,
        details TEXT,
        created_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS security_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        password_rotation_enabled INTEGER DEFAULT 1,
        password_rotation_days INTEGER DEFAULT 7,
        updated_at INTEGER,
        updated_by TEXT
      );
      INSERT OR IGNORE INTO security_settings (id, password_rotation_enabled, password_rotation_days) VALUES (1, 1, 7);
    `);

    try { db.exec("ALTER TABLE users ADD COLUMN role TEXT DEFAULT 'user'"); } catch(e) {}
    try { db.exec("ALTER TABLE users ADD COLUMN password_created_at INTEGER"); } catch(e) {}
    try { db.exec("ALTER TABLE users ADD COLUMN password_expires_at INTEGER"); } catch(e) {}
    try { db.exec("ALTER TABLE users ADD COLUMN password_version INTEGER DEFAULT 1"); } catch(e) {}
    try { db.exec("ALTER TABLE users ADD COLUMN password_encrypted_current TEXT"); } catch(e) {}
    try { db.exec("ALTER TABLE users ADD COLUMN created_at INTEGER"); } catch(e) {}
    try { db.exec("ALTER TABLE users ADD COLUMN updated_at INTEGER"); } catch(e) {}
    try { db.exec("ALTER TABLE users ADD COLUMN is_active INTEGER DEFAULT 1"); } catch(e) {}
    try { db.exec("ALTER TABLE users ADD COLUMN session_version INTEGER DEFAULT 1"); } catch(e) {}
    try { db.exec("ALTER TABLE users ADD COLUMN last_seen_at INTEGER"); } catch(e) {}

    const existingUser = db.prepare("SELECT * FROM users WHERE username = ?").get(username);
    
    db.exec("BEGIN TRANSACTION");
    try {
      if (existingUser) {
        const newVersion = (existingUser.password_version || 0) + 1;
        const newSessionVersion = (existingUser.session_version || 1) + 1;
        const update = db.prepare(`
          UPDATE users SET 
            password_hash = ?, 
            password_encrypted_current = NULL,
            password_created_at = ?,
            password_expires_at = NULL,
            password_version = ?,
            session_version = ?,
            updated_at = ?
          WHERE username = ?
        `);
        update.run(hash, now, newVersion, newSessionVersion, now, username);
        console.log(`\nAdmin user '${username}' already exists. Password updated successfully.`);
        
        const log = db.prepare("INSERT INTO audit_logs (username, event_type, details, created_at) VALUES (?, ?, ?, ?)");
        log.run(username, 'user_password_reset', 'Manual admin password reset via CLI', now);
      } else {
        const insert = db.prepare(`
          INSERT INTO users (
            username, password_hash, role, password_created_at, password_expires_at, 
            password_version, password_encrypted_current, created_at, updated_at, session_version, last_seen_at
          ) VALUES (?, ?, ?, ?, NULL, ?, NULL, ?, ?, 1, NULL)
        `);
        insert.run(username, hash, 'admin', now, 1, now, now);
        console.log(`\nAdmin user '${username}' created successfully.`);
        
        const log = db.prepare("INSERT INTO audit_logs (username, event_type, details, created_at) VALUES (?, ?, ?, ?)");
        log.run(username, 'user_created', 'Admin user created via CLI', now);
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      console.error("Failed to set admin password:", err);
    }
    db.close();
  }

  rl.close();
});

rl._writeToOutput = function _writeToOutput(stringToWrite) {
  if (rl.stdoutMuted)
    rl.output.write("*");
  else
    rl.output.write(stringToWrite);
};
