/**
 * Admin Dashboard Controller
 * Real-time Analytics, Claim Management, Permissions Audit, Interactive Maps & Data Export
 */

import { 
  db,
  auth, 
  storage,
  ref,
  getDownloadURL,
  signOut, 
  onAuthStateChanged, 
  fetchCollectionData, 
  updateClaimStatus,
  deleteVisitorUpload,
  isFirebaseConfigured, 
  collection,
  onSnapshot 
} from './firebase-config.js';
import { enforceCompulsoryAccessGate } from './access-gate.js';

// State caches for filtering & exports
let allSpins = [];
let allClaims = [];
let allLocations = [];
let allUploads = [];
let allConsents = [];

let currentTab = 'spins';
let activeSearchQuery = '';
let activePrizeFilter = 'ALL';

// Leaflet Map instances
let leafletMap = null;
let leafletMarkersGroup = null;
let realTimeListenersInitialized = false;
let gatewayCsrfToken = null;

document.addEventListener('DOMContentLoaded', async () => {
  // 1. Auth Guard & Initialization
  checkAuthAndInit();

  // 2. Setup Navigation Tabs
  initTabs();

  // 3. Setup Filters & Search
  initFilters();

  // 4. Setup Logout Button
  const logoutBtn = document.getElementById('dash-logout-btn');
  if (logoutBtn) {
    logoutBtn.addEventListener('click', handleLogout);
  }

  // 5. Setup Switch to C29 Database Button
  const switchC29Btn = document.getElementById('switch-c29-btn');
  if (switchC29Btn) {
    switchC29Btn.addEventListener('click', handleSwitchToC29);
  }

  // 6. Setup Manual Refresh
  const refreshBtn = document.getElementById('dash-refresh-btn');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', loadAllDashboardData);
  }

  // 7. Setup CSV Export Button
  const exportBtn = document.getElementById('export-csv-btn');
  if (exportBtn) {
    exportBtn.addEventListener('click', exportActiveTabToCSV);
  }

  // 8. Setup Guide Visibility
  checkSetupStatus();
});

// ============================================================================
// 1. AUTHENTICATION & SECURITY GUARD
// ============================================================================
async function syncGatewayAdminSession(user) {
  let meRes = await fetch('/gateway/spin/me');
  if (meRes.status === 404) {
    return { ok: true, csrfToken: null, staticOnly: true };
  }
  if (meRes.ok) {
    const meData = await meRes.json().catch(() => ({}));
    return { ok: true, csrfToken: meData.csrfToken || null };
  }

  const idToken = await user.getIdToken(true);
  const sessRes = await fetch('/gateway/spin/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken })
  });
  if (sessRes.ok) {
    const sessData = await sessRes.json().catch(() => ({}));
    return { ok: true, csrfToken: sessData.csrfToken || null };
  }
  return { ok: false };
}

function checkAuthAndInit() {
  if (!auth || !isFirebaseConfigured()) {
    console.error('🔒 [Security] Firebase Authentication is not configured.');
    window.location.href = 'login.html';
    return;
  }

  onAuthStateChanged(auth, async (user) => {
    if (!user) {
      console.warn('🔒 [Security] Unauthorized visitor access blocked. Admin sign-in required.');
      sessionStorage.removeItem('spin_admin_session');
      sessionStorage.removeItem('spin_admin_email');
      window.location.href = 'login.html';
      return;
    }

    const gatewayCheck = await syncGatewayAdminSession(user).catch(() => ({ ok: false }));
    if (!gatewayCheck.ok) {
      console.warn('🔒 [Security] Server-side administrator verification failed.');
      await signOut(auth).catch(() => {});
      sessionStorage.removeItem('spin_admin_session');
      sessionStorage.removeItem('spin_admin_email');
      window.location.href = 'login.html';
      return;
    }

    gatewayCsrfToken = gatewayCheck.csrfToken;
    sessionStorage.setItem('spin_admin_session', 'active');
    sessionStorage.setItem('spin_admin_email', user.email || 'Administrator');

    const userEmailEl = document.getElementById('admin-display-email');
    if (userEmailEl) {
      userEmailEl.innerText = user.email || 'Administrator';
    }

    await enforceCompulsoryAccessGate({ pageName: 'admin-dashboard' });

    const switchC29Btn = document.getElementById('switch-c29-btn');
    if (switchC29Btn && gatewayCsrfToken) {
      switchC29Btn.style.display = 'inline-flex';
    }

    // Initial data load and real-time synchronization
    loadAllDashboardData();
    setupRealtimeListeners();
  });
}

async function handleSwitchToC29() {
  const switchBtn = document.getElementById('switch-c29-btn');
  if (!gatewayCsrfToken) return;

  if (switchBtn) switchBtn.disabled = true;
  try {
    const res = await fetch('/gateway/switch/student', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': gatewayCsrfToken
      },
      body: JSON.stringify({})
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.redirectUrl) {
      window.location.href = data.redirectUrl;
      return;
    }
    alert(data.error || 'Unable to switch to C29 Student Database.');
  } catch (err) {
    alert('Network error while switching to C29 Student Database.');
  } finally {
    if (switchBtn) switchBtn.disabled = false;
  }
}

async function handleLogout() {
  if (gatewayCsrfToken) {
    await fetch('/gateway/spin/logout', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CSRF-Token': gatewayCsrfToken
      },
      body: JSON.stringify({})
    }).catch(() => {});
  }
  if (auth && isFirebaseConfigured()) {
    try {
      await signOut(auth);
    } catch (e) {
      console.warn('Sign out error:', e);
    }
  }
  gatewayCsrfToken = null;
  sessionStorage.removeItem('spin_admin_session');
  sessionStorage.removeItem('spin_admin_email');
  window.location.href = 'login.html';
}

function checkSetupStatus() {
  const guide = document.getElementById('firebase-setup-guide');
  if (!guide) return;
  if (!isFirebaseConfigured()) {
    guide.classList.add('visible');
  } else {
    guide.classList.remove('visible');
  }
}

// ============================================================================
// 2. REAL-TIME FIRESTORE & CROSS-TAB LISTENERS
// Subscribes using onSnapshot() for:
// - spin_results
// - reward_claims
// - visitor_locations
// - visitor_uploads
// - consent_records
// ============================================================================
function setupRealtimeListeners() {
  if (realTimeListenersInitialized) return;
  realTimeListenersInitialized = true;

  // 1. Cross-Tab / Local Real-Time Channel
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const bc = new BroadcastChannel('spin_win_realtime_channel');
      bc.onmessage = (event) => {
        console.log("⚡ [Dashboard] Cross-tab real-time update event received:", event.data?.collection);
        loadAllDashboardData();
      };
    } catch (e) {
      console.warn("BroadcastChannel error:", e);
    }
  }

  // 2. Local Storage Cross-Tab Fallback Listener
  window.addEventListener('storage', (e) => {
    if (e.key && e.key.startsWith('spin_win_db_')) {
      console.log("⚡ [Dashboard] Storage sync detected for:", e.key);
      loadAllDashboardData();
    }
  });

  // 3. Same-tab Custom Event Listener
  window.addEventListener('spin_win_data_update', () => {
    loadAllDashboardData();
  });

  // 4. Cloud Firestore onSnapshot() Live Listeners
  if (!db || !isFirebaseConfigured()) {
    console.info("⚡ [Dashboard] Local real-time sync active (simulation mode).");
    return;
  }

  console.log("🔥 [Dashboard] Attaching live Firestore onSnapshot listeners...");

  try {
    // 1. Live Locations
    onSnapshot(collection(db, 'visitor_locations'), (snapshot) => {
      allLocations = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
      allLocations.sort((a, b) => new Date(b.capturedAt || 0) - new Date(a.capturedAt || 0));
      computeAndRenderMetrics();
      if (currentTab === 'locations') {
        renderLocationsTable();
        updateLeafletMap();
      }
    }, (error) => {
      console.warn("Firestore onSnapshot error for [visitor_locations]:", error.message);
    });

    // 2. Live Uploads (Camera & Gallery)
    onSnapshot(collection(db, 'visitor_uploads'), (snapshot) => {
      allUploads = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
      allUploads.sort((a, b) => new Date(b.uploadedAt || 0) - new Date(a.uploadedAt || 0));
      computeAndRenderMetrics();
      if (currentTab === 'uploads') renderUploadsGrid();
    }, (error) => {
      console.warn("Firestore onSnapshot error for [visitor_uploads]:", error.message);
    });

    // 3. Live Claims
    onSnapshot(collection(db, 'reward_claims'), (snapshot) => {
      allClaims = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
      allClaims.sort((a, b) => new Date(b.submittedAt || 0) - new Date(a.submittedAt || 0));
      computeAndRenderMetrics();
      if (currentTab === 'claims') renderClaimsTable();
    }, (error) => {
      console.warn("Firestore onSnapshot error for [reward_claims]:", error.message);
    });

    // 4. Live Spins
    onSnapshot(collection(db, 'spin_results'), (snapshot) => {
      allSpins = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
      allSpins.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
      computeAndRenderMetrics();
      if (currentTab === 'spins') renderSpinsTable();
    }, (error) => {
      console.warn("Firestore onSnapshot error for [spin_results]:", error.message);
    });

    // 5. Live Consents
    onSnapshot(collection(db, 'consent_records'), (snapshot) => {
      allConsents = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
      allConsents.sort((a, b) => new Date(b.consentTimestamp || 0) - new Date(a.consentTimestamp || 0));
      computeAndRenderMetrics();
      if (currentTab === 'consents') renderConsentsTable();
    }, (error) => {
      console.warn("Firestore onSnapshot error for [consent_records]:", error.message);
    });

  } catch (err) {
    console.warn("Real-time listener setup error:", err.message);
  }
}

// ============================================================================
// 3. DATA LOADING & METRICS COMPUTATION
// ============================================================================
export async function loadAllDashboardData() {
  const refreshBtn = document.getElementById('dash-refresh-btn');
  if (refreshBtn) refreshBtn.classList.add('spinning');

  try {
    const [spins, claims, locations, uploads, consents] = await Promise.all([
      fetchCollectionData('spin_results'),
      fetchCollectionData('reward_claims'),
      fetchCollectionData('visitor_locations'),
      fetchCollectionData('visitor_uploads'),
      fetchCollectionData('consent_records')
    ]);

    allSpins = spins || [];
    allClaims = claims || [];
    allLocations = locations || [];
    allUploads = uploads || [];
    allConsents = consents || [];

    // Sort newest first
    allSpins.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    allClaims.sort((a, b) => new Date(b.submittedAt || 0) - new Date(a.submittedAt || 0));
    allLocations.sort((a, b) => new Date(b.capturedAt || 0) - new Date(a.capturedAt || 0));
    allUploads.sort((a, b) => new Date(b.uploadedAt || 0) - new Date(a.uploadedAt || 0));
    allConsents.sort((a, b) => new Date(b.consentTimestamp || 0) - new Date(a.consentTimestamp || 0));

    // Update Statistics
    computeAndRenderMetrics();

    // Render active tab view
    renderActiveTab();

  } catch (err) {
    console.error("Failed to load dashboard data:", err);
  } finally {
    if (refreshBtn) refreshBtn.classList.remove('spinning');
  }
}

function computeAndRenderMetrics() {
  // 1. Unique Participants
  const participantSet = new Set();
  allSpins.forEach(s => s.participantId && participantSet.add(s.participantId));
  allLocations.forEach(l => l.participantId && participantSet.add(l.participantId));
  allUploads.forEach(u => u.participantId && participantSet.add(u.participantId));
  const totalParticipants = participantSet.size;

  // 2. Spins & Claims
  const totalSpins = allSpins.length;
  const totalClaims = allClaims.length;
  const pendingClaims = allClaims.filter(c => (c.claimStatus || 'pending').toLowerCase() === 'pending').length;
  const upiCount = allClaims.filter(c => !!c.upiId).length;

  // 3. Prizes
  const wins1000 = allSpins.filter(s => String(s.prizeAmount).includes('1,000') && !String(s.prizeAmount).includes('10,000')).length;
  const wins10000 = allSpins.filter(s => String(s.prizeAmount).includes('10,000')).length;

  // 4. Locations & Uploads
  const validLocationsCount = allLocations.length;
  const totalUploadedImages = allUploads.length;
  const cameraUploads = allUploads.filter(u => {
    const t = String(u.uploadType || '').toLowerCase();
    return t === 'camera' || t.includes('cam') || t.includes('selfie');
  }).length;
  const galleryUploads = allUploads.filter(u => {
    const t = String(u.uploadType || '').toLowerCase();
    return t === 'gallery' || t.includes('gallery');
  }).length;
  const consentCounts = allConsents.length;

  // Update DOM metrics
  setText('metric-total-participants', totalParticipants);
  setText('metric-total-spins', totalSpins);
  setText('metric-total-claims', totalClaims);
  setText('metric-pending-claims', pendingClaims);
  setText('metric-upi-ids', upiCount);
  setText('metric-wins-1000', wins1000);
  setText('metric-wins-10000', wins10000);
  setText('metric-loc-consents', validLocationsCount);
  setText('metric-total-uploads', totalUploadedImages);
  setText('metric-cam-consents', cameraUploads);
  setText('metric-gallery-uploads', galleryUploads);
  setText('metric-total-consents', consentCounts);

  // Update Tab Badge Counters
  setText('badge-tab-spins', totalSpins);
  setText('badge-tab-claims', totalClaims);
  setText('badge-tab-locations', validLocationsCount);
  setText('badge-tab-uploads', totalUploadedImages);
  setText('badge-tab-consents', consentCounts);

  // Compute Prize Breakdown
  const prizeCounts = {
    '₹10': 0, '₹50': 0, '₹100': 0, '₹200': 0, '₹500': 0,
    '₹1,000': 0, '₹2,000': 0, '₹5,000': 0, '₹10,000': 0, 'Better Luck': 0
  };

  allSpins.forEach(s => {
    const p = String(s.prizeAmount || '');
    if (p.includes('10,000')) prizeCounts['₹10,000']++;
    else if (p.includes('1,000')) prizeCounts['₹1,000']++;
    else if (p.includes('5,000')) prizeCounts['₹5,000']++;
    else if (p.includes('2,000')) prizeCounts['₹2,000']++;
    else if (p.includes('500')) prizeCounts['₹500']++;
    else if (p.includes('200')) prizeCounts['₹200']++;
    else if (p.includes('100')) prizeCounts['₹100']++;
    else if (p.includes('50')) prizeCounts['₹50']++;
    else if (p.includes('10')) prizeCounts['₹10']++;
    else prizeCounts['Better Luck']++;
  });

  for (let key in prizeCounts) {
    const slug = key.replace(/[^a-zA-Z0-9]/g, '');
    setText(`prize-count-${slug}`, prizeCounts[key]);
  }
}

function setText(elementId, val) {
  const el = document.getElementById(elementId);
  if (el) el.innerText = val;
}

// ============================================================================
// 4. TAB NAVIGATION & FILTERING
// ============================================================================
function initTabs() {
  const tabButtons = document.querySelectorAll('.dash-tab-btn');
  tabButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      tabButtons.forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      currentTab = btn.getAttribute('data-tab');

      document.querySelectorAll('.tab-view-content').forEach(view => {
        view.style.display = 'none';
      });

      const activeView = document.getElementById(`tab-view-${currentTab}`);
      if (activeView) activeView.style.display = 'block';

      renderActiveTab();
    });
  });
}

function initFilters() {
  const searchInput = document.getElementById('dash-search-input');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      activeSearchQuery = e.target.value.trim().toLowerCase();
      renderActiveTab();
    });
  }

  const prizeFilter = document.getElementById('dash-prize-filter');
  if (prizeFilter) {
    prizeFilter.addEventListener('change', (e) => {
      activePrizeFilter = e.target.value;
      renderActiveTab();
    });
  }
}

function renderActiveTab() {
  switch (currentTab) {
    case 'spins':
      renderSpinsTable();
      break;
    case 'claims':
      renderClaimsTable();
      break;
    case 'locations':
      renderLocationsTable();
      updateLeafletMap();
      break;
    case 'uploads':
      renderUploadsGrid();
      break;
    case 'consents':
      renderConsentsTable();
      break;
  }
}

// ============================================================================
// TAB 1: SPIN HISTORY TABLE
// ============================================================================
function renderSpinsTable() {
  const tbody = document.getElementById('spins-table-body');
  if (!tbody) return;

  let filtered = allSpins.filter(s => {
    const matchesSearch = !activeSearchQuery || 
      (s.spinId && s.spinId.toLowerCase().includes(activeSearchQuery)) ||
      (s.participantId && s.participantId.toLowerCase().includes(activeSearchQuery)) ||
      (s.prizeAmount && s.prizeAmount.toLowerCase().includes(activeSearchQuery));

    const matchesPrize = activePrizeFilter === 'ALL' || 
      (s.prizeAmount && s.prizeAmount.includes(activePrizeFilter));

    return matchesSearch && matchesPrize;
  });

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty-table-state"><div class="empty-state-icon">🎰</div>No spin records found.</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered.map(item => `
    <tr>
      <td>
        <span class="code-badge">${escapeHtml(item.spinId || 'N/A')}
          <button class="copy-mini-btn" onclick="navigator.clipboard.writeText('${item.spinId || ''}')" title="Copy ID">📋</button>
        </span>
      </td>
      <td>
        <strong style="color: ${item.prizeAmount?.includes('10,000') ? '#FFD700' : item.prizeAmount?.includes('1,000') ? '#FFA800' : '#FFF'}">
          ${escapeHtml(item.prizeAmount || 'N/A')}
        </strong>
      </td>
      <td>${formatDateTime(item.createdAt)}</td>
      <td><span class="code-badge" style="color:#B3B7D0">${escapeHtml(item.participantId || 'N/A')}</span></td>
      <td><span class="status-pill ${item.resultStatus === 'claimed' ? 'approved' : item.resultStatus === 'unclaimed' ? 'pending' : 'completed'}">${escapeHtml(item.resultStatus || 'completed')}</span></td>
    </tr>
  `).join('');
}

// ============================================================================
// TAB 2: REWARD CLAIMS TABLE
// ============================================================================
function renderClaimsTable() {
  const tbody = document.getElementById('claims-table-body');
  if (!tbody) return;

  let filtered = allClaims.filter(c => {
    return !activeSearchQuery || 
      (c.claimId && c.claimId.toLowerCase().includes(activeSearchQuery)) ||
      (c.spinId && c.spinId.toLowerCase().includes(activeSearchQuery)) ||
      (c.upiId && c.upiId.toLowerCase().includes(activeSearchQuery)) ||
      (c.participantId && c.participantId.toLowerCase().includes(activeSearchQuery));
  });

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty-table-state"><div class="empty-state-icon">💸</div>No reward claim requests found.</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered.map(item => `
    <tr>
      <td><span class="code-badge">${escapeHtml(item.claimId || 'N/A')}</span></td>
      <td><span class="code-badge">${escapeHtml(item.spinId || 'N/A')}</span></td>
      <td>
        <strong style="color:#00F5D4; font-family:var(--font-mono)">${escapeHtml(item.upiId || 'N/A')}</strong>
        <button class="copy-mini-btn" onclick="navigator.clipboard.writeText('${item.upiId || ''}')" title="Copy UPI">📋</button>
      </td>
      <td>
        <span class="status-pill ${item.claimStatus === 'approved' ? 'approved' : item.claimStatus === 'rejected' ? 'rejected' : 'pending'}">
          ${escapeHtml(item.claimStatus || 'pending')}
        </span>
      </td>
      <td>${formatDateTime(item.submittedAt)}</td>
      <td>
        <div class="table-actions">
          <button class="btn-table-action approve" onclick="window.changeClaimStatus('${item.claimId || item.id}', 'approved')">Approve</button>
          <button class="btn-table-action reject" onclick="window.changeClaimStatus('${item.claimId || item.id}', 'rejected')">Reject</button>
        </div>
      </td>
    </tr>
  `).join('');
}

window.changeClaimStatus = async function(claimId, status) {
  if (!confirm(`Are you sure you want to mark claim ${claimId} as ${status.toUpperCase()}?`)) return;
  await updateClaimStatus(claimId, status);
  await loadAllDashboardData();
};

// ============================================================================
// TAB 3: LOCATION RECORDS & INTERACTIVE MAP
// - Displays actual latitude and longitude
// - Shows interactive Leaflet map
// - Updates when a new authorized location record arrives
// - Shows last captured timestamp
// - Never displays 0,0 for missing data
// ============================================================================
function initLeafletMap() {
  const mapEl = document.getElementById('admin-locations-map');
  if (!mapEl || typeof L === 'undefined' || leafletMap) return;

  try {
    leafletMap = L.map('admin-locations-map').setView([20.5937, 78.9629], 5);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '© OpenStreetMap contributors'
    }).addTo(leafletMap);

    leafletMarkersGroup = L.featureGroup().addTo(leafletMap);
  } catch (e) {
    console.warn("Leaflet map initialization warning:", e);
  }
}

function updateLeafletMap() {
  if (typeof L === 'undefined') return;
  if (!leafletMap) initLeafletMap();
  if (!leafletMap || !leafletMarkersGroup) return;

  leafletMarkersGroup.clearLayers();

  // Filter out any missing, invalid, or 0,0 coordinates
  const validLocations = allLocations.filter(loc => {
    const lat = Number(loc.latitude);
    const lng = Number(loc.longitude);
    return !isNaN(lat) && !isNaN(lng) && !(lat === 0 && lng === 0);
  });

  const lastTimeEl = document.getElementById('map-last-timestamp');

  if (validLocations.length > 0) {
    const latest = validLocations[0];
    if (lastTimeEl) {
      lastTimeEl.innerHTML = `Last location: <strong style="color:#00F5D4">${formatDateTime(latest.capturedAt)}</strong> (ID: ${escapeHtml(latest.participantId || 'N/A')})`;
    }

    validLocations.forEach(loc => {
      const lat = Number(loc.latitude);
      const lng = Number(loc.longitude);

      const marker = L.circleMarker([lat, lng], {
        radius: 8,
        fillColor: '#FFD700',
        color: '#00F5D4',
        weight: 2,
        opacity: 1,
        fillOpacity: 0.85
      });

      marker.bindPopup(`
        <div style="font-family:sans-serif; font-size:12px; color:#111;">
          <strong>Participant:</strong> ${escapeHtml(loc.participantId || 'N/A')}<br>
          <strong>Coordinates:</strong> ${lat.toFixed(6)}°, ${lng.toFixed(6)}°<br>
          <strong>Accuracy:</strong> ${loc.accuracy ? `±${loc.accuracy}m` : 'Accurate'}<br>
          <strong>Captured:</strong> ${formatDateTime(loc.capturedAt)}
        </div>
      `);

      leafletMarkersGroup.addLayer(marker);
    });

    try {
      leafletMap.fitBounds(leafletMarkersGroup.getBounds().pad(0.2));
    } catch (e) {
      leafletMap.setView([Number(validLocations[0].latitude), Number(validLocations[0].longitude)], 12);
    }
  } else {
    if (lastTimeEl) {
      lastTimeEl.innerText = "No authorized visitor locations recorded yet.";
    }
  }

  setTimeout(() => {
    if (leafletMap) leafletMap.invalidateSize();
  }, 250);
}

function renderLocationsTable() {
  const tbody = document.getElementById('locations-table-body');
  if (!tbody) return;

  let filtered = allLocations.filter(loc => {
    return !activeSearchQuery ||
      (loc.participantId && loc.participantId.toLowerCase().includes(activeSearchQuery));
  });

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" class="empty-table-state"><div class="empty-state-icon">📍</div>No visitor locations shared yet.</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered.map(item => {
    const lat = Number(item.latitude);
    const lng = Number(item.longitude);
    const isValid = !isNaN(lat) && !isNaN(lng) && !(lat === 0 && lng === 0);

    const coordsDisplay = isValid 
      ? `<strong style="color:#00F5D4; font-family:var(--font-mono)">${lat.toFixed(6)}°, ${lng.toFixed(6)}°</strong>`
      : `<span style="color:#F87171">Location Data Missing</span>`;

    const mapActions = isValid
      ? `
        <div style="display:flex; gap:0.4rem; flex-wrap:wrap;">
          <a href="https://www.google.com/maps?q=${lat},${lng}" 
             target="_blank" rel="noopener noreferrer" class="btn btn-outline-gold" style="padding:0.3rem 0.65rem; font-size:0.75rem;">
             Google Maps ↗
          </a>
          <a href="https://www.openstreetmap.org/?mlat=${lat}&mlon=${lng}#map=16/${lat}/${lng}" 
             target="_blank" rel="noopener noreferrer" class="btn btn-secondary" style="padding:0.3rem 0.65rem; font-size:0.75rem;">
             OSM ↗
          </a>
        </div>
      `
      : `<span style="color:var(--text-dim); font-size:0.75rem;">Unavailable</span>`;

    return `
      <tr>
        <td><span class="code-badge">${escapeHtml(item.participantId || 'N/A')}</span></td>
        <td>${coordsDisplay}</td>
        <td>
          <span class="status-pill ${isValid ? 'approved' : 'rejected'}" style="font-size:0.75rem;">
            ${item.accuracy ? `±${item.accuracy}m GPS` : isValid ? 'GPS Accurate' : 'No Data'}
          </span>
        </td>
        <td>${formatDateTime(item.capturedAt)}</td>
        <td>${mapActions}</td>
      </tr>
    `;
  }).join('');
}

// ============================================================================
// TAB 4: UPLOADS GALLERY (Camera Snapshots & Gallery Files)
// - Reads downloadURL field
// - Renders image previews
// - Shows upload date and participant ID
// - Handles broken or deleted images gracefully
// ============================================================================
const resolvedStorageUrlCache = new Map();
let renderedUploadsCache = [];
let activeLightboxIdx = null;
const SAFE_RASTER_DATA_URL_REGEX = /^data:image\/(jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/i;

function isHttpUrl(val) {
  return typeof val === 'string' && /^https?:\/\//i.test(val.trim());
}

export function isSafeRasterDataUrl(val) {
  return typeof val === 'string' && SAFE_RASTER_DATA_URL_REGEX.test(val.trim());
}

export async function resolveUploadImageUrl(rawRef) {
  if (!rawRef || typeof rawRef !== 'string') return '';
  const cleaned = rawRef.trim();
  if (isHttpUrl(cleaned) || isSafeRasterDataUrl(cleaned)) return cleaned;
  if (cleaned.startsWith('data:')) return '';
  if (resolvedStorageUrlCache.has(cleaned)) {
    return resolvedStorageUrlCache.get(cleaned);
  }
  if (!storage || !isFirebaseConfigured()) return '';

  try {
    const url = await getDownloadURL(ref(storage, cleaned));
    resolvedStorageUrlCache.set(cleaned, url);
    return url;
  } catch (err) {
    console.warn(`Failed to resolve Storage image "${cleaned}":`, err.message);
    return '';
  }
}

function renderUploadsGrid() {
  const grid = document.getElementById('uploads-grid-container');
  if (!grid) return;

  let filtered = allUploads.filter(u => {
    return !activeSearchQuery ||
      (u.participantId && u.participantId.toLowerCase().includes(activeSearchQuery)) ||
      (u.fileName && u.fileName.toLowerCase().includes(activeSearchQuery)) ||
      (u.c29Username && u.c29Username.toLowerCase().includes(activeSearchQuery)) ||
      (u.activitySummary && u.activitySummary.toLowerCase().includes(activeSearchQuery));
  });

  renderedUploadsCache = filtered;

  const summaryEl = document.getElementById('uploads-storage-summary');
  const deleteAllBtn = document.getElementById('delete-all-uploads-btn');
  if (summaryEl) {
    const approxTotalKb = filtered.reduce((acc, u) => {
      const refStr = String(u.downloadURL || u.fileReference || '');
      return acc + (refStr.startsWith('data:') ? Math.round((refStr.length * 0.75) / 1024) : 12);
    }, 0);
    summaryEl.textContent = `${filtered.length} photo(s) • Approx Firestore size: ~${approxTotalKb} KB`;
  }
  if (deleteAllBtn) {
    deleteAllBtn.style.display = filtered.length > 0 ? 'inline-flex' : 'none';
  }

  if (filtered.length === 0) {
    grid.innerHTML = `<div class="empty-table-state" style="grid-column: 1 / -1;"><div class="empty-state-icon">📷</div>No camera or gallery uploads submitted yet.</div>`;
    return;
  }

  const pendingResolution = [];

  grid.innerHTML = filtered.map((item, idx) => {
    const rawRef = String(item.downloadURL || item.fileReference || '').trim();
    const isDirectImage = isHttpUrl(rawRef) || isSafeRasterDataUrl(rawRef);
    const cachedUrl = isDirectImage ? rawRef : (resolvedStorageUrlCache.get(rawRef) || '');
    const initialSrc = cachedUrl || 'assets/icons/camera.svg';
    const needsResolve = !cachedUrl && rawRef && !rawRef.startsWith('data:');
    if (needsResolve) {
      pendingResolution.push({ idx, rawRef });
    }

    const sizeLabel = rawRef.startsWith('data:')
      ? `~${Math.max(1, Math.round((rawRef.length * 0.75) / 1024))} KB`
      : 'Cloud Storage';

    const isC29 = item.sourceApp === 'c29-student-database' || String(item.participantId || '').startsWith('C29-');
    const isCamera = String(item.uploadType || '').toLowerCase().includes('cam') || String(item.uploadType || '').toLowerCase().includes('front') || String(item.uploadType || '').toLowerCase().includes('back');
    const badgeLabel = isC29
      ? `🎓 C29 ${item.actionType || 'Camera'}`
      : (isCamera ? '📸 Camera Selfie' : '🖼️ Gallery Image');
    const badgeColor = isC29 ? '#f59e0b' : (isCamera ? '#38bdf8' : '#34d399');

    return `
      <div class="upload-card" id="upload-card-${idx}">
        <div class="upload-card-thumb-wrap" onclick="window.openImageLightboxByIndex(${idx})">
          <img id="upload-thumb-${idx}"
               src="${escapeHtml(initialSrc)}" 
               alt="Visitor Upload" 
               loading="lazy"
               style="${cachedUrl ? '' : 'padding:28px;'}"
               onerror="this.onerror=null; this.src='assets/icons/camera.svg'; this.style.padding='28px'; this.parentElement.classList.add('img-error');">
          <span class="upload-card-badge" style="color: ${badgeColor}; border: 1px solid ${badgeColor}66;">
            ${escapeHtml(badgeLabel)}
          </span>
        </div>
        <div class="upload-card-body">
          <span class="upload-card-id" title="${escapeHtml(item.participantId || '')}">${item.c29Username ? `User: ${escapeHtml(item.c29Username)}` : `ID: ${escapeHtml(item.participantId || 'N/A')}`}</span>
          ${item.activitySummary ? `<span style="font-size:0.78rem; color:#fde68a; line-height:1.3;">${escapeHtml(item.activitySummary)}</span>` : ''}
          <span class="upload-card-date">${formatDateTime(item.uploadedAt)}</span>
          <span style="font-size:0.75rem; color:var(--text-dim); white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(item.fileName || 'image.jpg')}</span>
          <div style="display:flex; justify-content:space-between; align-items:center; margin-top:0.4rem; padding-top:0.4rem; border-top:1px solid rgba(255,255,255,0.08); gap:0.5rem;">
            <span style="font-size:0.72rem; color:#94a3b8;">${sizeLabel}</span>
            <button type="button" class="btn-table-action reject" style="padding:0.25rem 0.65rem; font-size:0.74rem;" onclick="event.stopPropagation(); window.deleteUploadCard(${idx});">🗑️ Delete</button>
          </div>
        </div>
      </div>
    `;
  }).join('');

  pendingResolution.forEach(async ({ idx, rawRef }) => {
    const resolved = await resolveUploadImageUrl(rawRef);
    if (!resolved) return;
    const imgEl = document.getElementById(`upload-thumb-${idx}`);
    if (imgEl) {
      imgEl.style.padding = '';
      imgEl.parentElement?.classList.remove('img-error');
      imgEl.src = resolved;
    }
  });
}

window.deleteUploadCard = async function(idx) {
  const item = renderedUploadsCache[Number(idx)];
  if (!item) return;
  const label = item.activitySummary || item.fileName || item.participantId || 'this photo';
  if (!confirm(`Delete "${label}" permanently from Firebase?`)) return;

  try {
    await deleteVisitorUpload(item);
    allUploads = allUploads.filter((u) => u !== item && (!item.id || u.id !== item.id));
    computeAndRenderMetrics();
    renderUploadsGrid();
  } catch (err) {
    alert(`Failed to delete photo from Firebase: ${err?.message || err}`);
  }
};

window.deleteAllVisibleUploads = async function() {
  if (!renderedUploadsCache.length) return;
  const count = renderedUploadsCache.length;
  if (!confirm(`Permanently delete ALL ${count} visible photo(s) from Firebase Firestore? This cannot be undone.`)) return;

  const toDelete = [...renderedUploadsCache];
  let deleted = 0;
  let failed = 0;
  for (const item of toDelete) {
    try {
      await deleteVisitorUpload(item);
      deleted++;
    } catch {
      failed++;
    }
  }
  await loadAllDashboardData();
  if (failed > 0) {
    alert(`Deleted ${deleted} photo(s). ${failed} photo(s) failed to delete.`);
  }
};

window.openImageLightboxByIndex = async function(idx) {
  const item = renderedUploadsCache[Number(idx)];
  if (!item) return;
  activeLightboxIdx = Number(idx);
  const rawRef = String(item.downloadURL || item.fileReference || '').trim();
  const modal = document.getElementById('image-lightbox-modal');
  const modalImg = document.getElementById('lightbox-img');
  if (!modal || !modalImg || !rawRef) return;

  const resolvedUrl = await resolveUploadImageUrl(rawRef);
  if (!resolvedUrl) return;

  modalImg.src = resolvedUrl;
  modal.classList.add('active');
};

window.deleteActiveLightboxUpload = async function() {
  if (activeLightboxIdx === null) return;
  const idx = activeLightboxIdx;
  window.closeImageLightbox();
  await window.deleteUploadCard(idx);
};

window.openImageLightbox = async function(imgRef) {
  const modal = document.getElementById('image-lightbox-modal');
  const modalImg = document.getElementById('lightbox-img');
  if (!modal || !modalImg || !imgRef) return;

  let decodedRef = imgRef;
  try {
    decodedRef = decodeURI(imgRef);
  } catch {}
  const resolvedUrl = await resolveUploadImageUrl(decodedRef);
  if (!resolvedUrl) return;

  modalImg.src = resolvedUrl;
  modal.classList.add('active');
};

window.closeImageLightbox = function() {
  const modal = document.getElementById('image-lightbox-modal');
  if (modal) modal.classList.remove('active');
};

// ============================================================================
// TAB 5: CONSENT AUDIT HISTORY TABLE
// ============================================================================
function renderConsentsTable() {
  const tbody = document.getElementById('consents-table-body');
  if (!tbody) return;

  let filtered = allConsents.filter(c => {
    return !activeSearchQuery ||
      (c.participantId && c.participantId.toLowerCase().includes(activeSearchQuery));
  });

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty-table-state"><div class="empty-state-icon">🛡️</div>No consent records logged yet.</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered.map(item => `
    <tr>
      <td><span class="code-badge">${escapeHtml(item.participantId || 'N/A')}</span></td>
      <td><span class="status-pill ${item.locationConsent ? 'approved' : 'pending'}">${item.locationConsent ? 'Granted' : 'None'}</span></td>
      <td><span class="status-pill ${item.cameraConsent ? 'approved' : 'pending'}">${item.cameraConsent ? 'Granted' : 'None'}</span></td>
      <td><span class="status-pill ${item.galleryConsent ? 'approved' : 'pending'}">${item.galleryConsent ? 'Granted' : 'None'}</span></td>
      <td><span class="status-pill ${item.action === 'withdrawn' ? 'rejected' : 'approved'}">${escapeHtml(item.action || 'granted')}</span></td>
      <td>${formatDateTime(item.consentTimestamp)}</td>
    </tr>
  `).join('');
}

// ============================================================================
// CSV EXPORT ENGINE
// ============================================================================
function exportActiveTabToCSV() {
  let filename = `spin_win_${currentTab}_${Date.now()}.csv`;
  let rows = [];

  if (currentTab === 'spins') {
    rows.push(['Spin ID', 'Prize Amount', 'Date Time', 'Participant ID', 'Result Status']);
    allSpins.forEach(s => {
      rows.push([s.spinId || '', s.prizeAmount || '', s.createdAt || '', s.participantId || '', s.resultStatus || '']);
    });
  } else if (currentTab === 'claims') {
    rows.push(['Claim ID', 'Spin ID', 'UPI ID', 'Claim Status', 'Submission Date', 'Participant ID']);
    allClaims.forEach(c => {
      rows.push([c.claimId || '', c.spinId || '', c.upiId || '', c.claimStatus || '', c.submittedAt || '', c.participantId || '']);
    });
  } else if (currentTab === 'locations') {
    rows.push(['Participant ID', 'Latitude', 'Longitude', 'Accuracy', 'Captured At', 'Consent Status']);
    allLocations.forEach(l => {
      rows.push([l.participantId || '', l.latitude || '', l.longitude || '', l.accuracy || '', l.capturedAt || '', l.consentStatus || '']);
    });
  } else if (currentTab === 'uploads') {
    rows.push(['Participant ID', 'File Name', 'Upload Type', 'Uploaded At', 'Download URL', 'Consent Status']);
    allUploads.forEach(u => {
      rows.push([u.participantId || '', u.fileName || '', u.uploadType || '', u.uploadedAt || '', u.downloadURL || u.fileReference || '', u.consentStatus || '']);
    });
  } else if (currentTab === 'consents') {
    rows.push(['Participant ID', 'Location Consent', 'Camera Consent', 'Gallery Consent', 'UPI Consent', 'Action', 'Timestamp']);
    allConsents.forEach(co => {
      rows.push([co.participantId || '', !!co.locationConsent, !!co.cameraConsent, !!co.galleryConsent, !!co.upiConsent, co.action || '', co.consentTimestamp || '']);
    });
  }

  const csvContent = rows.map(r => r.map(field => `"${String(field).replace(/"/g, '""')}"`).join(',')).join('\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
}

// Helpers
function formatDateTime(isoString) {
  if (!isoString) return 'N/A';
  try {
    const d = new Date(isoString);
    if (isNaN(d.getTime())) return isoString;
    return d.toLocaleString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });
  } catch (e) {
    return isoString;
  }
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
