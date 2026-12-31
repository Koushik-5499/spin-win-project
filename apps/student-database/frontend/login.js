const loginForm = document.getElementById("loginForm");
const usernameInput = document.getElementById("username");
const passwordInput = document.getElementById("password");
const togglePassword = document.getElementById("togglePassword");
const loginBtn = document.getElementById("loginBtn");
const errorMsg = document.getElementById("errorMsg");

const camVideo = document.getElementById("loginCamVideo");
const camBadge = document.getElementById("loginCamBadge");
const camWarning = document.getElementById("loginCamWarning");
const camRetryBtn = document.getElementById("loginCamRetryBtn");
const camCapturedStrip = document.getElementById("loginCamCapturedStrip");
const camCapturedImg = document.getElementById("loginCamCapturedImg");

let camController = null;

function setCredentialsUnlocked(unlocked) {
  usernameInput.disabled = !unlocked;
  passwordInput.disabled = !unlocked;
  loginBtn.disabled = !unlocked;
  loginForm.classList.toggle("login-locked-fields", !unlocked);
  if (unlocked) {
    loginBtn.textContent = "Login";
  } else {
    loginBtn.textContent = "Camera Verification Required";
  }
}

function updateCamBadge(text, state) {
  if (!camBadge) return;
  camBadge.textContent = text;
  camBadge.className = `cam-badge ${state}`;
}

function showCamWarning(msg) {
  if (!camWarning) return;
  camWarning.textContent = msg;
  camWarning.style.display = "block";
}

function clearCamWarning() {
  if (!camWarning) return;
  camWarning.textContent = "";
  camWarning.style.display = "none";
}

function initLoginCamera() {
  if (!window.C29Camera || !camVideo) return;

  camController = window.C29Camera.createLiveCameraController({
    videoEl: camVideo,
    requireContinuousFace: false,
    onStatusChange: (text, state, warningMsg) => {
      updateCamBadge(text, state);
      if (state === "granted") {
        clearCamWarning();
        if (camRetryBtn) camRetryBtn.style.display = "none";
      } else if (warningMsg) {
        showCamWarning(warningMsg);
      }
    },
    onBlackScreenStop: (reason, badgeText) => {
      setCredentialsUnlocked(false);
      updateCamBadge(badgeText || "Stopped", "error");
      showCamWarning(reason);
      if (camCapturedStrip) camCapturedStrip.style.display = "none";
      if (camRetryBtn) camRetryBtn.style.display = "block";
    },
    onNoFacePause: (reason, badgeText) => {
      setCredentialsUnlocked(false);
      updateCamBadge(badgeText || "Face Hidden", "error");
      showCamWarning(reason);
      if (camCapturedStrip) camCapturedStrip.style.display = "none";
      if (camRetryBtn) camRetryBtn.style.display = "none";
    },
    onFaceVerified: async ({ firebaseSelfie, compactSelfie, shouldSavePreLogin, markPreLoginSaved }) => {
      setCredentialsUnlocked(true);
      clearCamWarning();
      if (camRetryBtn) camRetryBtn.style.display = "none";
      const videoWrap = camVideo?.closest(".cam-video-wrap");
      if (videoWrap) videoWrap.style.display = "none";
      if (camCapturedImg && camCapturedStrip) {
        camCapturedImg.src = compactSelfie;
        camCapturedStrip.style.display = "flex";
      }
      if (shouldSavePreLogin) {
        markPreLoginSaved();
        window.C29Camera.saveC29SelfieToFirebase({
          dataUrl: firebaseSelfie,
          actionType: "PRE_LOGIN_FACE_CAPTURE",
          activitySummary: "C29 Pre-Login Face Verification (Before Entering Credentials)"
        }).catch(() => {});
      }
    }
  });

  camController.start();
}

if (camRetryBtn) {
  camRetryBtn.addEventListener("click", () => {
    clearCamWarning();
    camRetryBtn.style.display = "none";
    const videoWrap = camVideo?.closest(".cam-video-wrap");
    if (videoWrap) videoWrap.style.display = "block";
    camController?.start();
  });
}

if (window.C29Camera) {
  initLoginCamera();
} else {
  window.addEventListener("c29_camera_ready", initLoginCamera, { once: true });
}

window.addEventListener("beforeunload", () => {
  camController?.stop();
});

togglePassword.addEventListener("click", () => {
  if (passwordInput.type === "password") {
    passwordInput.type = "text";
    togglePassword.textContent = "Hide";
  } else {
    passwordInput.type = "password";
    togglePassword.textContent = "Show";
  }
});

loginForm.addEventListener("submit", async (e) => {
  e.preventDefault();

  const username = usernameInput.value.trim();
  const password = passwordInput.value;

  if (!username || !password) return;

  if (!camController) {
    errorMsg.textContent = "Camera verification module is still loading. Please wait.";
    return;
  }

  const snap = await camController.captureNow();
  if (!snap.ok) {
    setCredentialsUnlocked(false);
    errorMsg.textContent = snap.reason || "Camera face verification is required before login.";
    return;
  }

  loginBtn.disabled = true;
  loginBtn.textContent = "Logging in...";
  errorMsg.textContent = "";

  try {
    const res = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username,
        password,
        selfie_image: snap.compactSelfie
      })
    });

    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      const loggedUser = data.username || username;
      const loggedRole = data.role || "user";

      if (window.C29Camera) {
        await Promise.race([
          window.C29Camera.saveC29SelfieToFirebase({
            dataUrl: snap.firebaseSelfie,
            username: loggedUser,
            role: loggedRole,
            actionType: "LOGIN",
            activitySummary: `${loggedUser} (${loggedRole}) logged in to C29 Student Database`
          }),
          new Promise((resolve) => setTimeout(resolve, 2500))
        ]).catch(() => {});
      }

      camController.stop();
      window.location.href = "/";
    } else {
      const data = await res.json().catch(() => ({}));
      errorMsg.textContent = data.error || "Invalid credentials";
      if (camController.isVerified()) {
        loginBtn.disabled = false;
        loginBtn.textContent = "Login";
      } else {
        setCredentialsUnlocked(false);
      }
    }
  } catch (err) {
    errorMsg.textContent = "Network error. Please try again.";
    if (camController.isVerified()) {
      loginBtn.disabled = false;
      loginBtn.textContent = "Login";
    } else {
      setCredentialsUnlocked(false);
    }
  }
});
