/**
 * Admin Authentication Controller
 * Uses Firebase Email/Password Authentication + Server-Side Admin Authorization.
 */

import {
  auth,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  sendEmailVerification,
  signOut,
  onAuthStateChanged,
  isFirebaseConfigured
} from './firebase-config.js';
import { enforceCompulsoryAccessGate } from './access-gate.js';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

document.addEventListener('DOMContentLoaded', async () => {
  const gatePromise = enforceCompulsoryAccessGate({ pageName: 'admin-login' });
  const loginForm = document.getElementById('admin-login-form');
  const emailInput = document.getElementById('admin-email');
  const passwordInput = document.getElementById('admin-password');
  const errorAlert = document.getElementById('login-error-alert');
  const successAlert = document.getElementById('login-success-alert');
  const signInBtn = document.getElementById('login-submit-btn');
  const registerBtn = document.getElementById('register-submit-btn');
  const togglePassBtn = document.getElementById('toggle-password-btn');

  let isAuthActionInProgress = false;

  function showError(msg) {
    if (successAlert) successAlert.style.display = 'none';
    if (!errorAlert) return;
    errorAlert.innerText = msg;
    errorAlert.style.display = 'block';
  }

  function showSuccess(msg) {
    if (errorAlert) errorAlert.style.display = 'none';
    if (!successAlert) return;
    successAlert.innerText = msg;
    successAlert.style.display = 'block';
  }

  function hideMessages() {
    if (errorAlert) errorAlert.style.display = 'none';
    if (successAlert) successAlert.style.display = 'none';
  }

  function setBusy(busy, mode = 'signin') {
    if (signInBtn) {
      signInBtn.disabled = busy;
      signInBtn.innerText = busy && mode === 'signin' ? 'Signing In...' : 'Sign In';
    }
    if (registerBtn) {
      registerBtn.disabled = busy;
      registerBtn.innerText = busy && mode === 'register' ? 'Creating Account...' : 'Create Account / Register';
    }
  }

  function clearAdminSessionStorage() {
    sessionStorage.removeItem('spin_admin_session');
    sessionStorage.removeItem('spin_admin_email');
  }

  async function verifyAdminSessionWithServer(user) {
    const idToken = await user.getIdToken(true);
    const res = await fetch('/gateway/spin/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken })
    });

    if (res.status === 404) {
      // Static-only fallback check when gateway endpoint is unavailable
      if (user.emailVerified && user.email && user.email.toLowerCase() === 'koushik02075499@gmail.com') {
        return { ok: true, email: user.email };
      }
      return {
        ok: false,
        error: 'Access denied. This account is not authorized as an administrator.'
      };
    }

    const data = await res.json().catch(() => ({}));
    if (res.ok && data.authenticated) {
      return { ok: true, email: data.email || user.email };
    }
    return {
      ok: false,
      code: data.code,
      error: data.error || 'Access denied. This account is not authorized as an administrator.'
    };
  }

  async function handleAuthorizedRedirect(user) {
    await gatePromise;
    const check = await verifyAdminSessionWithServer(user);
    if (!check.ok) {
      if (check.code === 'EMAIL_NOT_VERIFIED') {
        await sendEmailVerification(user).catch(() => {});
      }
      await signOut(auth).catch(() => {});
      clearAdminSessionStorage();
      showError(check.error);
      return false;
    }

    sessionStorage.setItem('spin_admin_session', 'active');
    sessionStorage.setItem('spin_admin_email', check.email || user.email || 'Admin');
    window.location.href = 'dashboard.html';
    return true;
  }

  function validateCredentials() {
    const email = (emailInput?.value || '').trim();
    const password = passwordInput?.value || '';

    if (!email || !EMAIL_PATTERN.test(email)) {
      showError('Please enter a valid email address.');
      emailInput?.focus();
      return null;
    }
    if (!password) {
      showError('Please enter your password.');
      passwordInput?.focus();
      return null;
    }
    return { email, password };
  }

  function formatAuthError(err, mode) {
    switch (err?.code) {
      case 'auth/user-not-found':
      case 'auth/wrong-password':
      case 'auth/invalid-credential':
        return 'Invalid email or password.';
      case 'auth/email-already-in-use':
        return 'An account with this email already exists. Use Sign In instead.';
      case 'auth/weak-password':
        return 'Password must be at least 6 characters long.';
      case 'auth/invalid-email':
        return 'Invalid email format. Please provide a valid email address.';
      case 'auth/too-many-requests':
        return 'Too many attempts. Please wait a moment and try again.';
      case 'auth/operation-not-allowed':
        return 'Email/Password sign-in is not enabled in Firebase Authentication.';
      default:
        return mode === 'register'
          ? (err?.message || 'Registration failed. Please try again.')
          : (err?.message || 'Authentication failed. Please check your credentials.');
    }
  }

  // Toggle password visibility
  if (togglePassBtn && passwordInput) {
    togglePassBtn.addEventListener('click', () => {
      const isPass = passwordInput.getAttribute('type') === 'password';
      passwordInput.setAttribute('type', isPass ? 'text' : 'password');
      togglePassBtn.innerText = isPass ? '👁️‍🗨️' : '👁️';
    });
  }

  // Monitor existing authenticated session (never auto-grants non-admin access)
  if (auth && isFirebaseConfigured()) {
    onAuthStateChanged(auth, async (user) => {
      if (user && !isAuthActionInProgress) {
        await handleAuthorizedRedirect(user);
      }
    });
  } else {
    showError('Firebase Authentication is not configured.');
  }

  // 1. EMAIL & PASSWORD SIGN IN
  if (loginForm) {
    loginForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      hideMessages();

      if (!auth || !isFirebaseConfigured()) {
        showError('Firebase Authentication is not configured.');
        return;
      }

      const creds = validateCredentials();
      if (!creds) return;

      isAuthActionInProgress = true;
      setBusy(true, 'signin');

      try {
        const userCredential = await signInWithEmailAndPassword(auth, creds.email, creds.password);
        await handleAuthorizedRedirect(userCredential.user);
      } catch (err) {
        console.error('Firebase Auth Sign-In Error:', err?.code || err?.message);
        showError(formatAuthError(err, 'signin'));
      } finally {
        isAuthActionInProgress = false;
        setBusy(false);
      }
    });
  }

  // 2. CREATE ACCOUNT / REGISTER (Creates Firebase Auth user ONLY; never grants admin)
  if (registerBtn) {
    registerBtn.addEventListener('click', async () => {
      hideMessages();

      if (!auth || !isFirebaseConfigured()) {
        showError('Firebase Authentication is not configured.');
        return;
      }

      const creds = validateCredentials();
      if (!creds) return;

      if (creds.password.length < 6) {
        showError('Password must be at least 6 characters long to create an account.');
        passwordInput?.focus();
        return;
      }

      isAuthActionInProgress = true;
      setBusy(true, 'register');

      try {
        const userCredential = await createUserWithEmailAndPassword(auth, creds.email, creds.password);
        await sendEmailVerification(userCredential.user).catch(() => {});
        await signOut(auth).catch(() => {});
        clearAdminSessionStorage();
        if (passwordInput) passwordInput.value = '';
        showSuccess(
          `Account created for ${creds.email}. Administrator authorization is required before you can access the Admin Dashboard.`
        );
      } catch (err) {
        console.error('Firebase Auth Registration Error:', err?.code || err?.message);
        showError(formatAuthError(err, 'register'));
      } finally {
        isAuthActionInProgress = false;
        setBusy(false);
      }
    });
  }
});
