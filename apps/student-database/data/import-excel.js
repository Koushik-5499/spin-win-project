require("dotenv").config();
const XLSX = require("xlsx");
const { DatabaseSync } = require("node:sqlite");
const path = require("path");
const fs = require("fs");
const { Client } = require("pg");

const C29_FILE = process.env.C29_FILE || path.join(__dirname, "source", "C29 NAMELIST WITH REG NO.xlsx");
const DB_FILE = process.env.DB_FILE || path.join(__dirname, "source", "DB.xlsx");
const dataDir = __dirname;
const dbPath = path.join(dataDir, "students.db");

if (!fs.existsSync(C29_FILE)) {
  console.error(`C29 file not found: ${C29_FILE}`);
  process.exit(1);
}
if (!fs.existsSync(DB_FILE)) {
  console.error(`DB file not found: ${DB_FILE}`);
  process.exit(1);
}

const c29Workbook = XLSX.readFile(C29_FILE);
const dbWorkbook = XLSX.readFile(DB_FILE);

const c29Students = [];
const dbRecords = new Map();
let c29Conflicts = 0;
let duplicateDbRecords = 0;

let dbSheetsProcessed = 0;
for (const sheetName of dbWorkbook.SheetNames) {
  const sheet = dbWorkbook.Sheets[sheetName];
  const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "", raw: false });
  
  if (matrix.length === 0) continue;
  
  let headerIndex = -1;
  for (let i = 0; i < matrix.length; i++) {
    if (matrix[i].some(cell => String(cell).trim().toLowerCase().includes("institute student id"))) {
      headerIndex = i;
      break;
    }
  }
  
  if (headerIndex === -1) {
    console.warn(`Warning: Skipped DB sheet "${sheetName}" because it doesn't have a recognized header row (missing "Institute Student Id").`);
    continue;
  }
  
  dbSheetsProcessed++;
  const headerRow = matrix[headerIndex].map(cell => String(cell).trim().toLowerCase());
  
  const colIdx = {
    id: headerRow.findIndex(h => h.includes("institute student id")),
    name: headerRow.findIndex(h => h.includes("student full name") || h.includes("student name")),
    phone: headerRow.findIndex(h => h === "student phone number" || h.includes("phone number")),
    email: headerRow.findIndex(h => h.includes("mail id") || h.includes("email")),
    course: headerRow.findIndex(h => h.includes("course name")),
    parentName: headerRow.findIndex(h => h.includes("parent name")),
    parentPhone: headerRow.findIndex(h => h.includes("parent phone")),
    gender: headerRow.findIndex(h => h.includes("student gender") || h === "gender"),
    dob: headerRow.findIndex(h => h.includes("student dob") || h === "dob"),
    blood: headerRow.findIndex(h => h.includes("blood group")),
    address: headerRow.findIndex(h => h.includes("full address") || h === "address")
  };
  
  for (let i = headerIndex + 1; i < matrix.length; i++) {
    const row = matrix[i];
    const instituteId = colIdx.id !== -1 ? String(row[colIdx.id] || "").trim() : "";
    if (!instituteId) continue;
    
    const record = {
      phone: colIdx.phone !== -1 ? String(row[colIdx.phone] || "").trim() : "",
      email: colIdx.email !== -1 ? String(row[colIdx.email] || "").trim() : "",
      course: colIdx.course !== -1 ? String(row[colIdx.course] || "").trim() : "",
      parentName: colIdx.parentName !== -1 ? String(row[colIdx.parentName] || "").trim() : "",
      parentPhone: colIdx.parentPhone !== -1 ? String(row[colIdx.parentPhone] || "").trim() : "",
      gender: colIdx.gender !== -1 ? String(row[colIdx.gender] || "").trim() : "",
      dob: colIdx.dob !== -1 ? String(row[colIdx.dob] || "").trim() : "",
      blood: colIdx.blood !== -1 ? String(row[colIdx.blood] || "").trim() : "",
      address: colIdx.address !== -1 ? String(row[colIdx.address] || "").trim() : "",
      sourceSheet: sheetName
    };
    
    if (dbRecords.has(instituteId)) {
      duplicateDbRecords++;
      const existing = dbRecords.get(instituteId);
      for (const key in record) {
        if (!existing[key] && record[key]) {
          existing[key] = record[key];
        } else if (existing[key] && record[key] && existing[key] !== record[key] && key !== 'sourceSheet') {
          console.warn(`Conflict in DB for ${instituteId} in ${key}: ${existing[key]} vs ${record[key]}`);
        }
      }
    } else {
      dbRecords.set(instituteId, record);
    }
  }
}

let c29SheetsProcessed = 0;
const c29RollSet = new Map();

for (const sheetName of c29Workbook.SheetNames) {
  const sheet = c29Workbook.Sheets[sheetName];
  const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "", raw: false });
  
  if (matrix.length === 0) continue;
  
  const headerIndex = matrix.findIndex((row) =>
    row.some((cell) => String(cell).trim().toLowerCase() === "s no.")
  );

  if (headerIndex === -1) {
    console.warn(`Warning: Skipped C29 sheet "${sheetName}" because it doesn't have a recognized header row (missing "S No.").`);
    continue;
  }
  
  c29SheetsProcessed++;
  const headerRow = matrix[headerIndex].map(cell => String(cell).trim().toLowerCase());
  
  const sNoIdx = headerRow.findIndex(h => h === "s no.");
  const classIdx = headerRow.findIndex(h => h.includes("class"));
  const rollNoIdx = headerRow.findIndex(h => h.includes("roll"));
  const regNoIdx = headerRow.findIndex(h => h.includes("reg"));
  const nameIdx = headerRow.findIndex(h => h.includes("name") && !h.includes("parent"));

  for (const row of matrix.slice(headerIndex + 1)) {
    const rollNo = rollNoIdx !== -1 ? String(row[rollNoIdx] || "").trim() : "";
    const regNo = regNoIdx !== -1 ? String(row[regNoIdx] || "").trim() : "";
    const name = nameIdx !== -1 ? String(row[nameIdx] || "").trim() : "";
    const className = classIdx !== -1 ? String(row[classIdx] || "").trim() : "";
    
    if (!name && !rollNo) continue;
    
    if (rollNo && c29RollSet.has(rollNo)) {
      const existingReg = c29RollSet.get(rollNo);
      if (existingReg !== regNo) {
         console.warn(`CONFLICT: Roll Number ${rollNo} appears multiple times in C29 with different registration numbers (${existingReg} vs ${regNo}). Keeping separate.`);
         c29Conflicts++;
      } else {
         continue;
      }
    } else if (rollNo) {
      c29RollSet.set(rollNo, regNo);
    }
    
    c29Students.push({
      roll_no: rollNo,
      reg_no: regNo,
      name: name,
      class: className,
      source_class_sheet: sheetName
    });
  }
}

let matchedStudents = 0;
let unmatchedC29 = 0;

const finalStudents = [];

for (const student of c29Students) {
  if (student.roll_no && dbRecords.has(student.roll_no)) {
    matchedStudents++;
    const dbRecord = dbRecords.get(student.roll_no);
    finalStudents.push({ ...student, ...dbRecord });
    dbRecords.delete(student.roll_no);
  } else {
    unmatchedC29++;
    finalStudents.push({
      ...student,
      phone: "", email: "", course: "", parentName: "", parentPhone: "", gender: "", dob: "", blood: "", address: "", sourceSheet: ""
    });
  }
}

const unmatchedDb = dbRecords.size;

async function saveToPostgres() {
  const pgClient = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_URL.includes('localhost') ? false : { rejectUnauthorized: false }
  });
  await pgClient.connect();
  
  await pgClient.query(`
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
      source_detail_sheet VARCHAR(255),
      UNIQUE (roll_no, reg_no)
    );
    CREATE INDEX IF NOT EXISTS idx_students_name ON students(name);
    CREATE INDEX IF NOT EXISTS idx_students_class ON students(class);
    CREATE INDEX IF NOT EXISTS idx_students_roll_no ON students(roll_no);
    CREATE INDEX IF NOT EXISTS idx_students_reg_no ON students(reg_no);
    CREATE INDEX IF NOT EXISTS idx_students_phone ON students(phone);
  `);
  
  await pgClient.query("BEGIN");
  for (const s of finalStudents) {
    const insert = `
      INSERT INTO students (
        name, class, roll_no, reg_no, phone, email, course_name, 
        parent_name, parent_phone, gender, dob, blood_group, address, 
        source_class_sheet, source_detail_sheet
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15
      ) ON CONFLICT (roll_no, reg_no) DO NOTHING
    `;
    await pgClient.query(insert, [
      s.name, s.class, s.roll_no, s.reg_no, s.phone || "", s.email || "", s.course || "",
      s.parentName || "", s.parentPhone || "", s.gender || "", s.dob || "", s.blood || "",
      s.address || "", s.source_class_sheet || "", s.sourceSheet || ""
    ]);
  }
  await pgClient.query("COMMIT");
  await pgClient.end();
}

function saveToSQLite() {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    DROP TABLE IF EXISTS students;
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

    CREATE INDEX idx_students_name ON students(name);
    CREATE INDEX idx_students_class ON students(class);
    CREATE INDEX idx_students_roll_no ON students(roll_no);
    CREATE INDEX idx_students_reg_no ON students(reg_no);
    CREATE INDEX idx_students_phone ON students(phone);
  `);

  const insert = db.prepare(`
    INSERT INTO students (
      name, class, roll_no, reg_no, phone, email, course_name, 
      parent_name, parent_phone, gender, dob, blood_group, address, 
      source_class_sheet, source_detail_sheet
    ) VALUES (
      @name, @class, @roll_no, @reg_no, @phone, @email, @course, 
      @parentName, @parentPhone, @gender, @dob, @blood, @address, 
      @source_class_sheet, @sourceSheet
    )
  `);

  db.exec("BEGIN TRANSACTION");
  for (const s of finalStudents) {
    insert.run({
      name: s.name,
      class: s.class,
      roll_no: s.roll_no,
      reg_no: s.reg_no,
      phone: s.phone || "",
      email: s.email || "",
      course: s.course || "",
      parentName: s.parentName || "",
      parentPhone: s.parentPhone || "",
      gender: s.gender || "",
      dob: s.dob || "",
      blood: s.blood || "",
      address: s.address || "",
      source_class_sheet: s.source_class_sheet || "",
      sourceSheet: s.sourceSheet || ""
    });
  }
  db.exec("COMMIT");
  db.close();
}

async function main() {
  if (process.env.DATABASE_URL) {
    console.log("DATABASE_URL is set, saving to PostgreSQL...");
    await saveToPostgres();
  } else {
    console.log("No DATABASE_URL found, saving to SQLite...");
    saveToSQLite();
  }

  console.log(`
  ========================================
  STUDENT DATABASE IMPORT
  ========================================

  C29 sheets processed: ${c29SheetsProcessed}
  DB sheets processed: ${dbSheetsProcessed}

  C29 students: ${c29Students.length}
  DB detailed records: ${matchedStudents + unmatchedDb}

  Matched students: ${matchedStudents}
  Unmatched C29 students: ${unmatchedC29}
  Unmatched DB records: ${unmatchedDb}
  Duplicate DB records merged: ${duplicateDbRecords}
  C29 conflicts found: ${c29Conflicts}

  Final students in database: ${finalStudents.length}
  ========================================
  `);
}

main().catch(console.error);
