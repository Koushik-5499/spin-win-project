const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const {
  parseDob,
  getUpcomingBirthdays,
  formatCountdown,
  splitClassAndSection
} = require("../backend/birthdays");

test("parseDob supports all expected formats and rejects invalid dates", () => {
  assert.deepEqual(parseDob("18-Jan-2008"), { month: 1, day: 18 });
  assert.deepEqual(parseDob("29/Nov/2007"), { month: 11, day: 29 });
  assert.deepEqual(parseDob("02/03/2008"), { month: 3, day: 2 });
  assert.deepEqual(parseDob("29/02/2008"), { month: 2, day: 29 });
  assert.deepEqual(parseDob("2007-12-09"), { month: 12, day: 9 });
  assert.deepEqual(parseDob("25-012008"), { month: 1, day: 25 });
  assert.deepEqual(parseDob("18-032008"), { month: 3, day: 18 });

  assert.equal(parseDob(""), null);
  assert.equal(parseDob("   "), null);
  assert.equal(parseDob("31-Feb-2008"), null);
  assert.equal(parseDob("32/01/2008"), null);
  assert.equal(parseDob("not-a-date"), null);
});

test("parseDob parses every non-empty DOB in data/students.db", () => {
  const dbPath = path.join(__dirname, "../data/students.db");
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db.prepare("SELECT id, dob FROM students WHERE dob IS NOT NULL AND TRIM(dob) != ''").all();
    assert.ok(rows.length > 1000, "Expected > 1000 students with DOB");
    for (const row of rows) {
      const parsed = parseDob(row.dob);
      assert.ok(parsed, `Failed to parse DOB '${row.dob}' for student id=${row.id}`);
    }
  } finally {
    db.close();
  }
});

test("getUpcomingBirthdays returns max 10 sorted nearest to farthest, ignores birth year, and identifies Today/Tomorrow", () => {
  const students = [
    { id: 1, name: "Older Born 2001", class: "CSE-A", reg_no: "R1", dob: "15-Dec-2001" },
    { id: 2, name: "Today Student", class: "AIDS-B", reg_no: "R2", dob: "09-Dec-2008" },
    { id: 3, name: "Tomorrow Student", class: "ECE-A", reg_no: "R3", dob: "10/12/2007" },
    { id: 4, name: "Yesterday Rolled Over", class: "MECH", reg_no: "R4", dob: "08-Dec-2005" },
    { id: 5, name: "Younger Born 2009", class: "CSE-A", reg_no: "R5", dob: "12-Dec-2009" },
    { id: 6, name: "S6", class: "IT-A", reg_no: "R6", dob: "13-Dec-2007" },
    { id: 7, name: "S7", class: "IT-A", reg_no: "R7", dob: "14-Dec-2007" },
    { id: 8, name: "S8", class: "IT-A", reg_no: "R8", dob: "16-Dec-2007" },
    { id: 9, name: "S9", class: "IT-A", reg_no: "R9", dob: "17-Dec-2007" },
    { id: 10, name: "S10", class: "IT-A", reg_no: "R10", dob: "18-Dec-2007" },
    { id: 11, name: "S11", class: "IT-A", reg_no: "R11", dob: "19-Dec-2007" },
    { id: 12, name: "S12", class: "IT-A", reg_no: "R12", dob: "20-Dec-2007" }
  ];

  const result = getUpcomingBirthdays(students, {
    limit: 10,
    today: { year: 2026, month: 12, day: 9 }
  });

  assert.equal(result.length, 10);
  assert.equal(result[0].name, "Today Student");
  assert.equal(result[0].countdown, "Today");
  assert.equal(result[0].days_until, 0);
  assert.equal(result[0].class_name, "AIDS");
  assert.equal(result[0].section, "B");

  assert.equal(result[1].name, "Tomorrow Student");
  assert.equal(result[1].countdown, "Tomorrow");
  assert.equal(result[1].days_until, 1);

  assert.equal(result[2].name, "Younger Born 2009");
  assert.equal(result[2].days_until, 3);
  assert.equal(result[2].countdown, "In 3 days");

  assert.equal(result[3].name, "S6");
  assert.equal(result[4].name, "S7");
  assert.equal(result[5].name, "Older Born 2001");
  assert.equal(result[5].days_until, 6);

  // Yesterday's birthday (08 Dec) rolls to next year (364 days), so it is not in top 10
  assert.equal(result.some((s) => s.id === 4), false);
});

test("December-to-January year transition sorts next-year January birthdays right after December", () => {
  const students = [
    { id: 1, name: "Mid Dec Past", class: "CSE-A", reg_no: "1", dob: "15-Dec-2007" },
    { id: 2, name: "Dec 30", class: "CSE-A", reg_no: "2", dob: "30-Dec-2007" },
    { id: 3, name: "Dec 31", class: "CSE-A", reg_no: "3", dob: "31-Dec-2007" },
    { id: 4, name: "Jan 01", class: "CSE-A", reg_no: "4", dob: "01-Jan-2008" },
    { id: 5, name: "Jan 05", class: "CSE-A", reg_no: "5", dob: "05/01/2006" }
  ];

  const result = getUpcomingBirthdays(students, {
    limit: 10,
    today: { year: 2026, month: 12, day: 29 }
  });

  assert.deepEqual(
    result.map((r) => [r.name, r.days_until, r.countdown]),
    [
      ["Dec 30", 1, "Tomorrow"],
      ["Dec 31", 2, "In 2 days"],
      ["Jan 01", 3, "In 3 days"],
      ["Jan 05", 7, "In 7 days"],
      ["Mid Dec Past", 351, "In 351 days"]
    ]
  );
});

test("Leap-year birthdays (29 Feb) are handled consistently in leap and non-leap years", () => {
  const students = [
    { id: 1, name: "Leap Student", class: "AIML-A", reg_no: "L1", dob: "29/02/2008" },
    { id: 2, name: "Mar 1 Student", class: "AIML-A", reg_no: "M1", dob: "01/03/2008" }
  ];

  // Non-leap year 2026 on Feb 28 -> Leap Student is celebrated on Feb 28 ("Today"), Mar 1 is "Tomorrow"
  const nonLeap = getUpcomingBirthdays(students, {
    today: { year: 2026, month: 2, day: 28 }
  });
  assert.equal(nonLeap[0].name, "Leap Student");
  assert.equal(nonLeap[0].countdown, "Today");
  assert.equal(nonLeap[1].name, "Mar 1 Student");
  assert.equal(nonLeap[1].countdown, "Tomorrow");

  // Leap year 2028 on Feb 28 -> Leap Student is "Tomorrow" (Feb 29), Mar 1 is "In 2 days"
  const leap = getUpcomingBirthdays(students, {
    today: { year: 2028, month: 2, day: 28 }
  });
  assert.equal(leap[0].name, "Leap Student");
  assert.equal(leap[0].countdown, "Tomorrow");
  assert.equal(leap[1].name, "Mar 1 Student");
  assert.equal(leap[1].countdown, "In 2 days");
});

test("Duplicate student IDs are never displayed twice and empty input returns empty array", () => {
  const dupes = [
    { id: 10, name: "Same Student", class: "AGRI", reg_no: "25101", dob: "09-Dec-2007" },
    { id: 10, name: "Same Student", class: "AGRI", reg_no: "25101", dob: "09-Dec-2007" }
  ];
  const res = getUpcomingBirthdays(dupes, { today: { year: 2026, month: 12, day: 9 } });
  assert.equal(res.length, 1);
  assert.deepEqual(getUpcomingBirthdays([], { today: { year: 2026, month: 12, day: 9 } }), []);
});

test("formatCountdown and splitClassAndSection handle edge cases", () => {
  assert.equal(formatCountdown(0), "Today");
  assert.equal(formatCountdown(1), "Tomorrow");
  assert.equal(formatCountdown(12), "In 12 days");

  assert.deepEqual(splitClassAndSection("AIDS-A"), { className: "AIDS", section: "A" });
  assert.deepEqual(splitClassAndSection("CSE-INT"), { className: "CSE-INT", section: "" });
  assert.deepEqual(splitClassAndSection("MECHATRONICS"), { className: "MECHATRONICS", section: "" });
});
