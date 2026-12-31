const MONTH_MAP = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12
};

const MONTH_SHORT = [
  "", "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"
];

const MAX_DAYS_IN_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function isValidMonthDay(month, day) {
  if (!Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > MAX_DAYS_IN_MONTH[month]) return false;
  return true;
}

/**
 * Parse a student DOB string into { month, day } (1-based).
 * Birth year is intentionally ignored for sorting/recurrence.
 * Supports: DD-MMM-YYYY, DD/MMM/YYYY, DD/MM/YYYY, DD-MM-YYYY, YYYY-MM-DD, DD-MMYYYY.
 */
function parseDob(dobStr) {
  if (!dobStr || typeof dobStr !== "string") return null;
  const trimmed = dobStr.trim();
  if (!trimmed) return null;

  // DD-MMM-YYYY or DD/MMM/YYYY or DD MMM YYYY (e.g. 18-Jan-2008, 29/Nov/2007)
  let match = trimmed.match(/^(\d{1,2})[-\/\s]([A-Za-z]+)[-\/\s](\d{2,4})$/);
  if (match) {
    const day = parseInt(match[1], 10);
    const month = MONTH_MAP[match[2].toLowerCase()];
    if (month && isValidMonthDay(month, day)) {
      return { month, day };
    }
    return null;
  }

  // YYYY-MM-DD or YYYY/MM/DD
  match = trimmed.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})$/);
  if (match) {
    const month = parseInt(match[2], 10);
    const day = parseInt(match[3], 10);
    if (isValidMonthDay(month, day)) {
      return { month, day };
    }
    return null;
  }

  // DD/MM/YYYY or DD-MM-YYYY
  match = trimmed.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/);
  if (match) {
    const day = parseInt(match[1], 10);
    const month = parseInt(match[2], 10);
    if (isValidMonthDay(month, day)) {
      return { month, day };
    }
    return null;
  }

  // Compact DD-MMYYYY or DD/MMYYYY (e.g. 25-012008, 18-032008)
  match = trimmed.match(/^(\d{1,2})[-\/](\d{2})(\d{4})$/);
  if (match) {
    const day = parseInt(match[1], 10);
    const month = parseInt(match[2], 10);
    if (isValidMonthDay(month, day)) {
      return { month, day };
    }
    return null;
  }

  return null;
}

/**
 * Get current calendar date { year, month, day } in the configured timezone.
 */
function getTodayParts(timeZone = process.env.APP_TIMEZONE || "Asia/Kolkata", now = new Date()) {
  try {
    const formatted = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).format(now);
    const [year, month, day] = formatted.split("-").map((n) => parseInt(n, 10));
    if (year && month && day) {
      return { year, month, day };
    }
  } catch {
    // Fallback to UTC if an invalid timezone env var is supplied
  }
  return {
    year: now.getUTCFullYear(),
    month: now.getUTCMonth() + 1,
    day: now.getUTCDate()
  };
}

function resolveOccurrenceDay(month, day, year) {
  // Celebrate Feb 29 consistently on Feb 28 in non-leap years so it stays in February
  if (month === 2 && day === 29 && !isLeapYear(year)) {
    return 28;
  }
  return day;
}

function formatCountdown(daysUntil) {
  if (daysUntil === 0) return "Today";
  if (daysUntil === 1) return "Tomorrow";
  return `In ${daysUntil} days`;
}

function formatBirthdayDate(month, day) {
  const paddedDay = String(day).padStart(2, "0");
  return `${paddedDay} ${MONTH_SHORT[month]}`;
}

function splitClassAndSection(rawClass) {
  const value = String(rawClass || "").trim();
  if (!value) return { className: "", section: "" };
  const match = value.match(/^(.+?)-([A-Z])$/);
  if (match) {
    return { className: match[1].trim(), section: match[2] };
  }
  return { className: value, section: "" };
}

/**
 * Compute the next `limit` upcoming birthdays sorted from nearest to farthest.
 */
function getUpcomingBirthdays(students, options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 10;
  const today = options.today || getTodayParts();
  const todayUtc = Date.UTC(today.year, today.month - 1, today.day);

  const seenIds = new Set();
  const upcoming = [];

  for (const student of students || []) {
    if (!student || student.id == null) continue;
    if (seenIds.has(student.id)) continue;

    const parsed = parseDob(student.dob);
    if (!parsed) continue;

    seenIds.add(student.id);

    const { month, day } = parsed;
    const dayThisYear = resolveOccurrenceDay(month, day, today.year);
    const candidateThisYearUtc = Date.UTC(today.year, month - 1, dayThisYear);

    let targetYear = today.year;
    let targetUtc = candidateThisYearUtc;

    if (candidateThisYearUtc < todayUtc) {
      targetYear = today.year + 1;
      const dayNextYear = resolveOccurrenceDay(month, day, targetYear);
      targetUtc = Date.UTC(targetYear, month - 1, dayNextYear);
    }

    const daysUntil = Math.round((targetUtc - todayUtc) / 86400000);
    const { className, section } = splitClassAndSection(student.class);

    upcoming.push({
      id: student.id,
      name: student.name || "",
      class: student.class || "",
      class_name: className,
      section,
      reg_no: student.reg_no || "",
      birth_month: month,
      birth_day: day,
      birthday_date: formatBirthdayDate(month, day),
      days_until: daysUntil,
      countdown: formatCountdown(daysUntil)
    });
  }

  upcoming.sort((a, b) => {
    if (a.days_until !== b.days_until) return a.days_until - b.days_until;
    const nameCmp = a.name.localeCompare(b.name);
    if (nameCmp !== 0) return nameCmp;
    return a.id - b.id;
  });

  return upcoming.slice(0, limit);
}

module.exports = {
  parseDob,
  getTodayParts,
  getUpcomingBirthdays,
  formatCountdown,
  formatBirthdayDate,
  splitClassAndSection,
  isLeapYear
};

