const dns = require('dns');
const originalLookup = dns.lookup;
dns.lookup = function(hostname, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = { family: 4 };
  } else {
    options = { ...options, family: 4 };
  }
  return originalLookup(hostname, options, callback);
};
require("dotenv").config();
const { DatabaseSync } = require("node:sqlite");
const path = require("path");
const { Client } = require("pg");

const dbPath = path.join(__dirname, "students.db");
const db = new DatabaseSync(dbPath);

const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  console.error("DATABASE_URL is not set.");
  process.exit(1);
}

const pgClient = new Client({
  connectionString: DATABASE_URL,
  ssl: DATABASE_URL.includes('localhost') ? false : { rejectUnauthorized: false }
});

async function migrate() {
  try {
    await pgClient.connect();
    console.log("Connected to PostgreSQL.");
    
    // Create tables in PostgreSQL
    await pgClient.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        username VARCHAR(255) UNIQUE NOT NULL,
        password_hash VARCHAR(255) NOT NULL,
        role VARCHAR(50) DEFAULT 'user',
        password_created_at BIGINT,
        password_expires_at BIGINT,
        password_version INTEGER DEFAULT 1,
        password_encrypted_current VARCHAR(255),
        created_at BIGINT,
        updated_at BIGINT,
        is_active INTEGER DEFAULT 1,
        session_version INTEGER DEFAULT 1,
        last_seen_at BIGINT,
        password_type VARCHAR(20) DEFAULT 'rotation'
      );
      ALTER TABLE users ADD COLUMN IF NOT EXISTS password_type VARCHAR(20) DEFAULT 'rotation';
      
      CREATE TABLE IF NOT EXISTS audit_logs (
        id SERIAL PRIMARY KEY,
        username VARCHAR(255),
        event_type VARCHAR(100),
        details TEXT,
        created_at BIGINT
      );

      CREATE TABLE IF NOT EXISTS security_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        password_rotation_enabled INTEGER DEFAULT 1,
        password_rotation_days INTEGER DEFAULT 7,
        updated_at BIGINT,
        updated_by VARCHAR(255)
      );

      CREATE TABLE IF NOT EXISTS user_activity_logs (
        id SERIAL PRIMARY KEY,
        username VARCHAR(255),
        user_id INTEGER,
        action_type VARCHAR(100),
        search_field VARCHAR(100),
        search_value VARCHAR(255),
        student_id INTEGER,
        student_name VARCHAR(255),
        registration_number VARCHAR(100),
        class_name VARCHAR(100),
        details TEXT,
        created_at BIGINT
      );
      
      CREATE TABLE IF NOT EXISTS students (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        class VARCHAR(100) NOT NULL,
        roll_no VARCHAR(100) NOT NULL,
        reg_no VARCHAR(100) NOT NULL,
        phone VARCHAR(100),
        email VARCHAR(255),
        course_name VARCHAR(255),
        parent_name VARCHAR(255),
        parent_phone VARCHAR(100),
        gender VARCHAR(50),
        dob VARCHAR(100),
        blood_group VARCHAR(50),
        address TEXT,
        source_class_sheet VARCHAR(255),
        source_detail_sheet VARCHAR(255)
      );
      
      CREATE TABLE IF NOT EXISTS session (
        sid varchar NOT NULL COLLATE "default",
        sess json NOT NULL,
        expire timestamp(6) NOT NULL,
        CONSTRAINT "session_pkey" PRIMARY KEY ("sid")
      );
      CREATE INDEX IF NOT EXISTS "IDX_session_expire" ON session ("expire");
      
      CREATE INDEX IF NOT EXISTS idx_ua_username ON user_activity_logs(username);
      CREATE INDEX IF NOT EXISTS idx_ua_created_at ON user_activity_logs(created_at);
      CREATE INDEX IF NOT EXISTS idx_ua_action_type ON user_activity_logs(action_type);
      CREATE INDEX IF NOT EXISTS idx_ua_student_id ON user_activity_logs(student_id);
      
      CREATE INDEX IF NOT EXISTS idx_students_name ON students(name);
      CREATE INDEX IF NOT EXISTS idx_students_class ON students(class);
      CREATE INDEX IF NOT EXISTS idx_students_roll_no ON students(roll_no);
      CREATE INDEX IF NOT EXISTS idx_students_reg_no ON students(reg_no);
      CREATE INDEX IF NOT EXISTS idx_students_phone ON students(phone);
    `);
    console.log("PostgreSQL tables created.");

    // Function to migrate a table
    async function migrateTable(tableName, idColumn = "id") {
      let sqliteRows = [];
      try {
         sqliteRows = db.prepare(`SELECT * FROM ${tableName}`).all();
      } catch (e) {
         console.log(`SQLite table ${tableName} not found or empty. Skipping.`);
         return { sqliteCount: 0, pgCount: 0 };
      }
      
      if (sqliteRows.length === 0) {
        return { sqliteCount: 0, pgCount: 0 };
      }
      
      console.log(`Migrating ${sqliteRows.length} rows for table ${tableName}...`);
      
      const columns = Object.keys(sqliteRows[0]);
      
      for (const row of sqliteRows) {
        const values = columns.map(c => row[c]);
        const placeholders = columns.map((_, i) => '$' + (i + 1)).join(', ');
        const query = `INSERT INTO ${tableName} (${columns.join(', ')}) VALUES (${placeholders}) ON CONFLICT (${idColumn}) DO NOTHING`;
        await pgClient.query(query, values);
      }
      
      const res = await pgClient.query(`SELECT COUNT(*) FROM ${tableName}`);
      const pgCount = parseInt(res.rows[0].count, 10);
      
      if (tableName !== 'security_settings') {
         const maxIdRes = await pgClient.query(`SELECT COALESCE(MAX(${idColumn}), 0) as max_id FROM ${tableName}`);
         const maxId = parseInt(maxIdRes.rows[0].max_id, 10);
         const seqName = `${tableName}_${idColumn}_seq`;
         try {
            await pgClient.query(`SELECT setval('${seqName}', ${maxId})`);
         } catch(e) {
            console.log("Failed to update sequence for", tableName, e.message);
         }
      }
      
      return { sqliteCount: sqliteRows.length, pgCount };
    }

    const studentsStats = await migrateTable('students');
    const usersStats = await migrateTable('users');
    const auditLogsStats = await migrateTable('audit_logs');
    const userActivityStats = await migrateTable('user_activity_logs');
    const securitySettingsStats = await migrateTable('security_settings', 'id');

    console.log("Migration Complete!");
    console.log("======================");
    console.log(`students: SQLite ${studentsStats.sqliteCount} -> Postgres ${studentsStats.pgCount}`);
    console.log(`users: SQLite ${usersStats.sqliteCount} -> Postgres ${usersStats.pgCount}`);
    console.log(`audit_logs: SQLite ${auditLogsStats.sqliteCount} -> Postgres ${auditLogsStats.pgCount}`);
    console.log(`user_activity_logs: SQLite ${userActivityStats.sqliteCount} -> Postgres ${userActivityStats.pgCount}`);
    console.log(`security_settings: SQLite ${securitySettingsStats.sqliteCount} -> Postgres ${securitySettingsStats.pgCount}`);

  } catch (err) {
    console.error("Migration failed:", err);
  } finally {
    await pgClient.end();
    db.close();
  }
}

migrate();
