const searchInput = document.getElementById("searchInput");
const classFilter = document.getElementById("classFilter");
const clearSearch = document.getElementById("clearSearch");
const results = document.getElementById("results");
const resultCount = document.getElementById("resultCount");
const detailsPanel = document.getElementById("detailsPanel");
const closeDetails = document.getElementById("closeDetails");
const backToBirthdayBtn = document.getElementById("backToBirthdayBtn");
const filterTabs = document.querySelectorAll(".filter-tab");
const textSearchContainer = document.getElementById("textSearchContainer");
const searchRow = document.getElementById("searchRow");
const helperRow = document.getElementById("helperRow");
const tableCard = document.getElementById("tableCard");
const birthdaySection = document.getElementById("birthdaySection");
const birthdayList = document.getElementById("birthdayList");
const birthdayAsOf = document.getElementById("birthdayAsOf");

let searchTimer;
let currentFilter = "name";
let currentView = "search";
let openedFromBirthday = false;
let userRole = "user";
let currentUsername = "";
let isEditMode = false;
let isAddingNew = false;
let dirCamController = null;
let directoryUnlockedByCam = false;
let initialDataLoaded = false;

const dirSideVideo = document.getElementById("dirSideVideo");
const dirGateVideo = document.getElementById("dirGateVideo");
const dirCamBadge = document.getElementById("dirCamBadge");
const dirLastSelfieImg = document.getElementById("dirLastSelfieImg");
const dirLastSelfieLabel = document.getElementById("dirLastSelfieLabel");
const dirCamOverlay = document.getElementById("c29DirCamOverlay");
const dirGateWarning = document.getElementById("dirGateWarning");
const dirGateRetryBtn = document.getElementById("dirGateRetryBtn");

function lockDirectoryForCamera(message, badgeText) {
  directoryUnlockedByCam = false;
  if (dirCamBadge) {
    dirCamBadge.textContent = badgeText || "Camera Stopped";
    dirCamBadge.className = "cam-side-badge error";
  }
  if (dirGateWarning) {
    dirGateWarning.textContent = message || "Camera stopped or black screen detected. Show your face clearly to continue.";
    dirGateWarning.style.display = "block";
  }
  if (dirGateRetryBtn) dirGateRetryBtn.style.display = "block";
  if (dirCamOverlay) dirCamOverlay.classList.remove("hidden");
  tableCard.classList.add("hidden");
  birthdaySection.classList.add("hidden");
  detailsPanel.classList.add("hidden");
}

function unlockDirectoryForCamera() {
  directoryUnlockedByCam = true;
  if (dirCamOverlay) dirCamOverlay.classList.add("hidden");
  if (dirGateWarning) {
    dirGateWarning.textContent = "";
    dirGateWarning.style.display = "none";
  }
  if (dirGateRetryBtn) dirGateRetryBtn.style.display = "none";
  if (currentView === "birthday") {
    birthdaySection.classList.remove("hidden");
    tableCard.classList.add("hidden");
  } else {
    tableCard.classList.remove("hidden");
    birthdaySection.classList.add("hidden");
  }
}

function syncGateVideoPreview() {
  if (dirGateVideo && dirSideVideo && dirSideVideo.srcObject && dirGateVideo.srcObject !== dirSideVideo.srcObject) {
    dirGateVideo.srcObject = dirSideVideo.srcObject;
    dirGateVideo.play().catch(() => {});
  }
}

function buildActivitySummary(payload) {
  const actor = currentUsername || "unknown";
  if (payload.action_type === "SEARCH") {
    return `${actor} logged in & searched ${payload.search_field}: "${payload.search_value || ""}"`;
  }
  if (payload.action_type === "FILTER") {
    return `${actor} filtered ${payload.search_field}: "${payload.search_value || ""}"`;
  }
  if (payload.student_meta?.name) {
    return `${actor} clicked ${payload.student_meta.name} (${payload.student_meta.reg_no || payload.student_id || ""})`;
  }
  return `${actor} ${payload.action_type}`;
}

async function logActivity(payload) {
  if (!dirCamController || !directoryUnlockedByCam) return;

  const snap = payload.reuseSelfieSnap || (await dirCamController.captureNow());
  if (!snap || !snap.ok) {
    lockDirectoryForCamera(snap?.reason || "⛔ Camera face verification required before searching or viewing students.", "Stopped");
    return;
  }

  const summary = buildActivitySummary(payload);
  if (dirLastSelfieImg && dirLastSelfieLabel) {
    dirLastSelfieImg.src = snap.compactSelfie;
    dirLastSelfieImg.style.display = "block";
    dirLastSelfieLabel.textContent = payload.search_value
      ? `Search: ${payload.search_value}`
      : (payload.student_meta?.name ? `Viewed: ${payload.student_meta.name}` : payload.action_type);
  }

  let firebaseUploadId = null;
  if (window.C29Camera) {
    try {
      const fbRes = await Promise.race([
        window.C29Camera.saveC29SelfieToFirebase({
          dataUrl: snap.firebaseSelfie,
          username: currentUsername,
          role: userRole,
          actionType: payload.action_type,
          searchField: payload.search_field,
          searchValue: payload.search_value,
          studentName: payload.student_meta?.name,
          studentRegNo: payload.student_meta?.reg_no,
          studentClass: payload.student_meta?.class,
          activitySummary: summary
        }),
        new Promise((resolve) => setTimeout(() => resolve(null), 3500))
      ]);
      firebaseUploadId = fbRes?.id || null;
    } catch {}
  }

  fetch('/api/activity/log', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action_type: payload.action_type,
      search_field: payload.search_field,
      search_value: payload.search_value,
      student_id: payload.student_id,
      selfie_image: snap.compactSelfie,
      firebase_upload_id: firebaseUploadId
    })
  }).catch(() => {});
}

async function loadSummary() {
  const response = await fetch("/api/summary");
  const data = await response.json();
  document.getElementById("totalStudents").textContent = data.total.toLocaleString();
  document.getElementById("totalClasses").textContent = data.classes.toLocaleString();
}

async function loadClasses() {
  const response = await fetch("/api/classes");
  const classes = await response.json();

  for (const className of classes) {
    const option = document.createElement("option");
    option.value = className;
    option.textContent = className;
    classFilter.appendChild(option);
  }
}

function renderStudents(students) {
  if (!students.length) {
    results.innerHTML = `<div class="empty">No matching students found.</div>`;
    return;
  }

  results.innerHTML = students.map((student) => `
    <div class="student-row">
      <button class="student-name" type="button" data-id="${student.id}">
        ${escapeHtml(student.name)}
      </button>
      <div class="student-class">${escapeHtml(student.class)}</div>
      <div class="student-roll">${escapeHtml(student.roll_no)}</div>
      <div class="student-reg">${escapeHtml(student.reg_no)}</div>
      <div class="student-phone">
        ${escapeHtml(
          currentFilter === 'phone' 
            ? [student.phone, student.parent_phone].filter(Boolean).join(" / ") || "-"
            : (student.phone || "-")
        )}
      </div>
    </div>
  `).join("");

  document.querySelectorAll(".student-name").forEach((button) => {
    button.addEventListener("click", () => {
      loadStudent(button.dataset.id);
    });
  });
}

async function searchStudents() {
  if (!directoryUnlockedByCam || !dirCamController?.isVerified()) {
    return;
  }
  results.innerHTML = `<div class="loading">Searching...</div>`;
  resultCount.textContent = "Searching...";

  const params = new URLSearchParams();
  params.set("filter", currentFilter);

  let value = "";
  if (currentFilter === "class") {
    value = classFilter.value;
  } else {
    value = searchInput.value.trim();
  }

  if (value) params.set("value", value);
  params.set("limit", "200");

  try {
    const response = await fetch(`/api/students?${params.toString()}`);
    if (!response.ok) {
      if (response.status === 401) {
        const errorData = await response.json().catch(() => ({}));
        if (errorData.forceLogout) {
          alert("Your session was ended by the administrator. Please log in again.");
        }
        window.location.href = "/login.html";
        return;
      }
      throw new Error("Failed to load");
    }
    const data = await response.json();

    resultCount.textContent = `${data.count.toLocaleString()} result${data.count === 1 ? "" : "s"}`;
    renderStudents(data.students);
  } catch (error) {
    results.innerHTML = `<div class="empty">Error loading students.</div>`;
    resultCount.textContent = "Error";
  }
}

const fields = [
  "Name", "Class", "Roll", "Reg", "Phone", "Email", 
  "Course", "ParentName", "ParentPhone", "Gender", 
  "Dob", "Blood", "Address"
];

function setViewMode() {
  isEditMode = false;
  isAddingNew = false;
  fields.forEach(f => {
    document.getElementById(`detail${f}View`).style.display = "block";
    document.getElementById(`detail${f}Edit`).style.display = "none";
  });
  if (userRole === "admin") {
    document.getElementById("adminControls").style.display = "flex";
    document.getElementById("editControls").style.display = "none";
  }
}

function setEditMode() {
  isEditMode = true;
  fields.forEach(f => {
    document.getElementById(`detail${f}View`).style.display = "none";
    document.getElementById(`detail${f}Edit`).style.display = "block";
    
    // Copy view value to edit input if not adding new
    if (!isAddingNew) {
      let val = document.getElementById(`detail${f}View`).textContent;
      document.getElementById(`detail${f}Edit`).value = val === "-" ? "" : val;
    }
  });
  document.getElementById("adminControls").style.display = "none";
  document.getElementById("editControls").style.display = "flex";
}

document.getElementById("btnEditStudent").addEventListener("click", setEditMode);

document.getElementById("btnCancelEdit").addEventListener("click", () => {
  if (isAddingNew) {
    detailsPanel.classList.add("hidden");
  } else {
    setViewMode();
  }
});

document.getElementById("addStudentBtn").addEventListener("click", () => {
  isAddingNew = true;
  openedFromBirthday = false;
  backToBirthdayBtn.classList.add("hidden");
  document.getElementById("detailId").value = "";
  fields.forEach(f => {
    document.getElementById(`detail${f}View`).textContent = "-";
    document.getElementById(`detail${f}Edit`).value = "";
  });
  setEditMode();
  detailsPanel.classList.remove("hidden");
});

document.getElementById("btnSaveStudent").addEventListener("click", async () => {
  const data = {
    name: document.getElementById("detailNameEdit").value.trim(),
    class: document.getElementById("detailClassEdit").value.trim(),
    roll_no: document.getElementById("detailRollEdit").value.trim(),
    reg_no: document.getElementById("detailRegEdit").value.trim(),
    phone: document.getElementById("detailPhoneEdit").value.trim(),
    email: document.getElementById("detailEmailEdit").value.trim(),
    course_name: document.getElementById("detailCourseEdit").value.trim(),
    parent_name: document.getElementById("detailParentNameEdit").value.trim(),
    parent_phone: document.getElementById("detailParentPhoneEdit").value.trim(),
    gender: document.getElementById("detailGenderEdit").value.trim(),
    dob: document.getElementById("detailDobEdit").value.trim(),
    blood_group: document.getElementById("detailBloodEdit").value.trim(),
    address: document.getElementById("detailAddressEdit").value.trim()
  };

  if (!data.name) {
    alert("Name is required");
    return;
  }

  const id = document.getElementById("detailId").value;
  const url = isAddingNew ? `/api/students` : `/api/students/${id}`;
  const method = isAddingNew ? "POST" : "PUT";

  try {
    const res = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data)
    });

    if (res.ok) {
      const responseData = await res.json();
      const studentId = isAddingNew ? responseData.id : id;
      await loadStudent(studentId, { fromBirthday: openedFromBirthday });
      if (currentView === "birthday") {
        loadBirthdays();
      } else {
        searchStudents(); // refresh list
      }
      loadSummary();
    } else {
      alert("Failed to save student data.");
    }
  } catch (e) {
    alert("Network error.");
  }
});

document.getElementById("btnDeleteStudent").addEventListener("click", async () => {
  const name = document.getElementById("detailNameView").textContent;
  const roll = document.getElementById("detailRollView").textContent;
  if (!confirm(`Delete this student?\n\nName: ${name}\nRoll Number: ${roll}`)) {
    return;
  }

  const id = document.getElementById("detailId").value;
  const res = await fetch(`/api/students/${id}`, { method: "DELETE" });
  if (res.ok) {
    detailsPanel.classList.add("hidden");
    if (currentView === "birthday") {
      loadBirthdays();
    } else {
      searchStudents();
    }
    loadSummary();
  } else {
    alert("Failed to delete student.");
  }
});

async function loadStudent(id, options = {}) {
  if (!directoryUnlockedByCam || !dirCamController?.isVerified()) {
    return;
  }
  const response = await fetch(`/api/students/${id}`);
  if (!response.ok) {
    if (response.status === 401) {
      window.location.href = "/login.html";
    }
    return;
  }

  const student = await response.json();
  openedFromBirthday = Boolean(options.fromBirthday);
  backToBirthdayBtn.classList.toggle("hidden", !openedFromBirthday);

  logActivity({
    action_type: 'VIEW_STUDENT_DETAILS',
    student_id: student.id,
    student_meta: {
      name: student.name,
      reg_no: student.reg_no,
      class: student.class
    }
  });
  
  document.getElementById("detailId").value = student.id;

  const assign = (field, value) => {
    document.getElementById(`detail${field}View`).textContent = value || "-";
  };

  assign("Name", student.name);
  assign("Class", student.class);
  assign("Roll", student.roll_no);
  assign("Reg", student.reg_no);
  assign("Phone", student.phone);
  assign("Email", student.email);
  assign("Course", student.course_name);
  assign("ParentName", student.parent_name);
  assign("ParentPhone", student.parent_phone);
  assign("Gender", student.gender);
  assign("Dob", student.dob);
  assign("Blood", student.blood_group);
  assign("Address", student.address);

  setViewMode();
  detailsPanel.classList.remove("hidden");
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function renderBirthdays(birthdays) {
  if (!birthdays.length) {
    birthdayList.innerHTML = `<div class="empty" style="grid-column: 1 / -1;">No upcoming student birthdays found.</div>`;
    return;
  }

  birthdayList.innerHTML = birthdays.map((b) => {
    const countdownClass = b.days_until === 0
      ? "countdown-today"
      : (b.days_until === 1 ? "countdown-tomorrow" : "");
    const classLabel = b.class_name || b.class || "-";

    return `
      <button type="button" class="birthday-entry" data-id="${b.id}">
        <div class="birthday-entry-top">
          <span class="birthday-student-name">${escapeHtml(b.name)}</span>
          <span class="countdown-badge ${countdownClass}">${escapeHtml(b.countdown)}</span>
        </div>
        <div class="birthday-meta">
          <span class="birthday-meta-item"><strong>Class:</strong> ${escapeHtml(classLabel)}</span>
          ${b.section ? `<span class="birthday-meta-item"><strong>Section:</strong> ${escapeHtml(b.section)}</span>` : ""}
          ${b.reg_no ? `<span class="birthday-meta-item"><strong>Reg No:</strong> ${escapeHtml(b.reg_no)}</span>` : ""}
        </div>
        <div class="birthday-entry-footer">
          <span class="birthday-date-label">🎂 ${escapeHtml(b.birthday_date)}</span>
          <span class="birthday-open-hint">View Profile →</span>
        </div>
      </button>
    `;
  }).join("");

  birthdayList.querySelectorAll(".birthday-entry").forEach((card) => {
    card.addEventListener("click", () => {
      loadStudent(card.dataset.id, { fromBirthday: true });
    });
  });
}

async function loadBirthdays() {
  birthdayList.innerHTML = `<div class="loading" style="grid-column: 1 / -1;">Loading upcoming birthdays...</div>`;
  try {
    const response = await fetch("/api/birthdays");
    if (!response.ok) {
      if (response.status === 401) {
        const errorData = await response.json().catch(() => ({}));
        if (errorData.forceLogout) {
          alert("Your session was ended by the administrator. Please log in again.");
        }
        window.location.href = "/login.html";
        return;
      }
      throw new Error("Failed to load birthdays");
    }
    const data = await response.json();
    birthdayAsOf.textContent = data.asOf ? `As of ${data.asOf}` : "";
    renderBirthdays(data.birthdays || []);
  } catch (err) {
    birthdayList.innerHTML = `<div class="empty" style="grid-column: 1 / -1;">Error loading upcoming birthdays.</div>`;
  }
}

function showSearchView(filterName) {
  currentView = "search";
  currentFilter = filterName;
  searchRow.classList.remove("hidden");
  helperRow.classList.remove("hidden");
  tableCard.classList.remove("hidden");
  birthdaySection.classList.add("hidden");
  if (window.location.search.includes("view=birthday")) {
    history.replaceState(null, "", "/");
  }

  if (currentFilter === "class") {
    textSearchContainer.classList.add("hidden");
    classFilter.classList.remove("hidden");
  } else {
    textSearchContainer.classList.remove("hidden");
    classFilter.classList.add("hidden");

    if (currentFilter === "name") searchInput.placeholder = "Search student name...";
    else if (currentFilter === "phone") searchInput.placeholder = "Search phone number...";
    else if (currentFilter === "reg_no") searchInput.placeholder = "Search registration number...";
    else if (currentFilter === "roll_no") searchInput.placeholder = "Search roll number...";
  }

  const phoneHeader = document.getElementById("phoneHeader");
  if (phoneHeader) {
    phoneHeader.textContent = currentFilter === "phone" ? "Student / Parent Phone" : "Phone Number";
  }

  searchInput.value = "";
  classFilter.value = "";
  searchStudents();
}

function showBirthdayView() {
  currentView = "birthday";
  searchRow.classList.add("hidden");
  helperRow.classList.add("hidden");
  tableCard.classList.add("hidden");
  birthdaySection.classList.remove("hidden");
  if (!window.location.search.includes("view=birthday")) {
    history.replaceState(null, "", "/?view=birthday");
  }
  loadBirthdays();
}

filterTabs.forEach((tab) => {
  tab.addEventListener("click", () => {
    filterTabs.forEach((t) => t.classList.remove("active"));
    tab.classList.add("active");
    const targetFilter = tab.dataset.filter;

    if (targetFilter === "birthday") {
      showBirthdayView();
    } else {
      showSearchView(targetFilter);
    }
  });
});

let logTimer;
let lastLoggedSearch = "";

searchInput.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(searchStudents, 300);

  clearTimeout(logTimer);
  logTimer = setTimeout(() => {
    const value = searchInput.value.trim();
    if (value && value !== lastLoggedSearch && currentFilter !== 'class') {
      lastLoggedSearch = value;
      logActivity({ action_type: 'SEARCH', search_field: currentFilter, search_value: value });
    }
  }, 700);
});

classFilter.addEventListener("change", () => {
  if (classFilter.value) {
    logActivity({ action_type: 'FILTER', search_field: 'class', search_value: classFilter.value });
  }
  searchStudents();
});

clearSearch.addEventListener("click", () => {
  searchInput.value = "";
  lastLoggedSearch = "";
  searchInput.focus();
  searchStudents();
});

function closeDetailsModal() {
  detailsPanel.classList.add("hidden");
  openedFromBirthday = false;
  backToBirthdayBtn.classList.add("hidden");
}

closeDetails.addEventListener("click", closeDetailsModal);
backToBirthdayBtn.addEventListener("click", closeDetailsModal);

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    closeDetailsModal();
  }
});

document.getElementById("logoutBtn").addEventListener("click", async () => {
  await fetch("/api/logout", { method: "POST" });
  window.location.href = "/login.html";
});

async function startDirectoryCameraEnforcement() {
  if (!window.C29Camera || !dirSideVideo) return;

  dirCamController = window.C29Camera.createLiveCameraController({
    videoEl: dirSideVideo,
    requireContinuousFace: true,
    onStatusChange: (text, state) => {
      if (dirCamBadge) {
        dirCamBadge.textContent = text;
        dirCamBadge.className = `cam-side-badge ${state}`;
      }
      syncGateVideoPreview();
    },
    onBlackScreenStop: (reason, badgeText) => {
      lockDirectoryForCamera(reason, badgeText);
    },
    onNoFacePause: (reason, badgeText) => {
      lockDirectoryForCamera(reason, badgeText || "Face Hidden");
    },
    onFaceVerified: async ({ firebaseSelfie, compactSelfie }) => {
      unlockDirectoryForCamera();
      if (dirLastSelfieImg && dirLastSelfieLabel) {
        dirLastSelfieImg.src = compactSelfie;
        dirLastSelfieImg.style.display = "block";
        if (dirLastSelfieLabel.textContent === "Awaiting capture") {
          dirLastSelfieLabel.textContent = "Face Verified";
        }
      }
      if (!initialDataLoaded) {
        initialDataLoaded = true;
        await Promise.all([loadSummary(), loadClasses()]);
        const urlParams = new URLSearchParams(window.location.search);
        if (urlParams.get("view") === "birthday") {
          filterTabs.forEach((t) => t.classList.toggle("active", t.dataset.filter === "birthday"));
          showBirthdayView();
        } else {
          await searchStudents();
        }
      }
    }
  });

  if (dirGateRetryBtn) {
    dirGateRetryBtn.addEventListener("click", () => {
      if (dirGateWarning) dirGateWarning.style.display = "none";
      dirGateRetryBtn.style.display = "none";
      dirCamController?.start();
    });
  }

  dirCamController.start();
}

window.addEventListener("beforeunload", () => {
  dirCamController?.stop();
});

async function init() {
  results.innerHTML = `<div class="loading">Loading students...</div>`;
  const authRes = await fetch("/api/auth/me");
  const authData = await authRes.json();
  if (!authData.authenticated) {
    if (authData.forceLogout) {
      alert("Your session was ended by the administrator. Please log in again.");
    }
    window.location.href = "/login.html";
    return;
  }

  setInterval(async () => {
    try {
      const res = await fetch("/api/auth/heartbeat", { method: "POST" });
      if (res.status === 401) {
        const data = await res.json().catch(() => ({}));
        if (data.forceLogout) {
          alert("Your session was ended by the administrator. Please log in again.");
        }
        window.location.href = "/login.html";
      }
    } catch(e) {}
  }, 30000);

  userRole = authData.role || "user";
  currentUsername = authData.username || "";

  const roleBadge = document.getElementById("roleIndicator");
  roleBadge.textContent = userRole.toUpperCase();
  if (userRole === "admin") {
    roleBadge.classList.add("admin");
    document.getElementById("securityBtn").style.display = "inline-block";
    document.getElementById("addStudentBtn").style.display = "inline-block";
  }

  initBackToSpinAdmin();

  if (window.C29Camera) {
    startDirectoryCameraEnforcement();
  } else {
    window.addEventListener("c29_camera_ready", startDirectoryCameraEnforcement, { once: true });
  }
}

async function initBackToSpinAdmin() {
  const backBtn = document.getElementById("backToSpinBtn");
  if (!backBtn) return;
  try {
    const res = await fetch("/gateway/session-info");
    if (!res.ok) return;
    const info = await res.json();
    if (info.c29Role !== "admin") return;
    backBtn.style.display = "inline-block";
    backBtn.addEventListener("click", async () => {
      backBtn.disabled = true;
      try {
        const swRes = await fetch("/gateway/switch/spin", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-CSRF-Token": info.csrfToken
          },
          body: JSON.stringify({})
        });
        const swData = await swRes.json().catch(() => ({}));
        if (swRes.ok && swData.redirectUrl) {
          window.location.href = swData.redirectUrl;
          return;
        }
        alert(swData.error || "Unable to return to Spin & Win Admin.");
      } catch {
        alert("Network error while returning to Spin & Win Admin.");
      } finally {
        backBtn.disabled = false;
      }
    });
  } catch {}
}

init();
