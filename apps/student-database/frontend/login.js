const loginForm = document.getElementById("loginForm");
const usernameInput = document.getElementById("username");
const passwordInput = document.getElementById("password");
const togglePassword = document.getElementById("togglePassword");
const loginBtn = document.getElementById("loginBtn");
const errorMsg = document.getElementById("errorMsg");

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
  
  loginBtn.disabled = true;
  loginBtn.textContent = "Logging in...";
  errorMsg.textContent = "";
  
  try {
    const res = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password })
    });
    
    if (res.ok) {
      window.location.href = "/";
    } else {
      const data = await res.json();
      errorMsg.textContent = data.error || "Invalid credentials";
      loginBtn.disabled = false;
      loginBtn.textContent = "Login";
    }
  } catch (err) {
    errorMsg.textContent = "Network error. Please try again.";
    loginBtn.disabled = false;
    loginBtn.textContent = "Login";
  }
});

(async function initBackToSpinControl() {
  const backBtn = document.getElementById("backToSpinBtn");
  if (!backBtn) return;
  try {
    const res = await fetch("/gateway/session-info");
    if (!res.ok) return;
    const info = await res.json();
    if (!info.hasSpinAdmin) return;
    backBtn.style.display = "block";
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
        errorMsg.textContent = swData.error || "Unable to return to Spin & Win Admin.";
      } catch {
        errorMsg.textContent = "Network error while returning to Spin & Win Admin.";
      } finally {
        backBtn.disabled = false;
      }
    });
  } catch {}
})();
