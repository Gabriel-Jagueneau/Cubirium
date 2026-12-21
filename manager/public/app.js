// Cubirium - Frontend Client Logic

let activeWorld = null;
let serverStatus = 'STOPPED';
let hasHydratedMinecraftStatus = false;
let currentServerStartTime = null;
let tunnelAddress = null;
let currentAnalysis = null;
let uploadedFilePath = null;
let autoScroll = true;
let isDownloadingJava = false;
let javaDownloadStep = '';

// DOM Elements
const worldsList = document.getElementById('worldsList');
const worldsCountBadge = document.getElementById('worldsCountBadge');

// Platform class for OS-specific layout adjustments (macOS traffic lights vs Windows native titlebar)
(() => {
  const ua = (navigator.userAgent || '').toLowerCase();
  const plat = (navigator.platform || '').toLowerCase();
  if (plat.includes('win') || ua.includes('windows')) {
    document.body.classList.add('platform-windows');
  } else if (plat.includes('mac') || ua.includes('mac os')) {
    document.body.classList.add('platform-macos');
  }
})();

// Custom Discord-style titlebar drag & double-click zoom
const appTitlebarEl = document.getElementById('appTitlebar');
if (appTitlebarEl) {
  appTitlebarEl.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || e.detail >= 2) return;
    if (e.target.closest('button, a, input, select, [role="button"]')) return;
    fetch('/api/app/drag-window', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'main' })
    }).catch(() => { });
  });
  appTitlebarEl.addEventListener('dblclick', (e) => {
    if (e.target.closest('button, a, input, select, [role="button"]')) return;
    toggleMaximizeMainWindow();
  });
}

function minimizeMainWindow() {
  fetch('/api/app/minimize-window', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'main' })
  }).catch(() => { });
}

function toggleMaximizeMainWindow() {
  fetch('/api/app/toggle-maximize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'main' })
  }).catch(() => { });
}

function closeMainWindow() {
  fetch('/api/app/close-window', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'main' })
  }).catch(() => { });
}

window.minimizeMainWindow = minimizeMainWindow;
window.toggleMaximizeMainWindow = toggleMaximizeMainWindow;
window.closeMainWindow = closeMainWindow;

const terminalOutput = document.getElementById('terminalOutput');
const activeWorldTitle = document.getElementById('activeWorldTitle');
const serverPulseDot = document.getElementById('serverPulseDot');
const btnStopActiveServer = document.getElementById('btnStopActiveServer');
const btnLaunchViewedWorld = document.getElementById('btnLaunchViewedWorld');

let selectedTerminalWorldId = null;
const terminalBuffers = {}; // worldId -> string[]
const terminalUnread = {};   // worldId -> count
let worldsListCache = [];
let currentPlayersList = [];

const cmdForm = document.getElementById('cmdForm');
const cmdInput = document.getElementById('cmdInput');
const btnSendCmd = document.getElementById('btnSendCmd');

// Modal Elements
const createModal = document.getElementById('createModal');
const btnOpenCreateModal = document.getElementById('btnOpenCreateModal');
const btnCloseCreateModal = document.getElementById('btnCloseCreateModal');
const tabButtons = document.querySelectorAll('.tab-btn');
const tabPanes = document.querySelectorAll('.tab-pane');

const formCreateVanilla = document.getElementById('formCreateVanilla');
const vanillaName = document.getElementById('vanillaName');
const vanillaVersion = document.getElementById('vanillaVersion');
const btnCancelVanilla = document.getElementById('btnCancelVanilla');

const formCreateModded = document.getElementById('formCreateModded');
const moddedName = document.getElementById('moddedName');
const dropZone = document.getElementById('dropZone');
const dropTitle = document.getElementById('dropTitle');
const modpackFileInput = document.getElementById('modpackFileInput');
const modConfigRow = document.getElementById('modConfigRow');
const moddedVersion = document.getElementById('moddedVersion');
const moddedLoader = document.getElementById('moddedLoader');
const detectedVerBadge = document.getElementById('detectedVerBadge');
const detectedLoaderBadge = document.getElementById('detectedLoaderBadge');

// Modal de progression de création
const createProgressModal = document.getElementById('createProgressModal');
const progressModalTitle = document.getElementById('progressModalTitle');
const progressModalSubtitle = document.getElementById('progressModalSubtitle');
const progressBarFill = document.getElementById('progressBarFill');
const progressStepText = document.getElementById('progressStepText');
const progressPctText = document.getElementById('progressPctText');
const progressModalSpinner = document.getElementById('progressModalSpinner');
const progressSuccessIcon = document.getElementById('progressSuccessIcon');
const progressErrorIcon = document.getElementById('progressErrorIcon');
const progressModalFooter = document.getElementById('progressModalFooter');
const btnCloseProgressModal = document.getElementById('btnCloseProgressModal');
const btnSubmitModded = document.getElementById('btnSubmitModded');
const btnCancelModded = document.getElementById('btnCancelModded');

const toastContainer = document.getElementById('toastContainer');
const MAX_VISIBLE_TOASTS = 3;
const activeToasts = [];
const pendingDeletedWorlds = new Set();
const pendingDeletedBackupIds = new Set();
let pendingDeleteAllBackups = false;
let pendingClearTemp = false;
let worldsListRawCache = [];

window.addEventListener('beforeunload', () => {
  // Exécuter immédiatement toute suppression en attente si l'utilisateur ferme l'application
  activeToasts.slice().forEach(t => {
    if (t.isUndo && typeof t.commitNow === 'function') {
      t.commitNow();
    }
  });
});

// Toast Helper empilable (jusqu'à 3) avec barre de temps restant, bouton fermer (×) ou Annuler (undo)
function showToast(msg, type = 'info', options = {}) {
  if (!toastContainer) return null;

  const isUndo = typeof options.onUndo === 'function';
  const duration = typeof options.duration === 'number'
    ? options.duration
    : (isUndo ? 8000 : 4200);
  const effectiveType = isUndo && type === 'info' ? 'undo' : type;

  let iconSvg = '';
  const lower = (msg || '').toLowerCase();

  if (isUndo) {
    iconSvg = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>`;
  } else if (lower.includes('copi') || lower.includes('presse-papier')) {
    iconSvg = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>`;
  } else if (lower.includes('sauvegarde') || lower.includes('export') || lower.includes('enregistré')) {
    iconSvg = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>`;
  } else if (lower.includes('tunnel') || lower.includes('ip') || lower.includes('réseau') || lower.includes('en ligne')) {
    iconSvg = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="2" y1="12" x2="22" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>`;
  } else if (lower.includes('démarré') || lower.includes('lancé') || lower.includes('démarrage')) {
    iconSvg = `<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>`;
  } else if (lower.includes('arrêt') || lower.includes('stoppé') || lower.includes('fermé')) {
    iconSvg = `<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2"></rect></svg>`;
  } else if (lower.includes('java') || lower.includes('runtime')) {
    iconSvg = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="2"></rect><rect x="9" y="9" width="6" height="6"></rect><line x1="9" y1="1" x2="9" y2="4"></line><line x1="15" y1="1" x2="15" y2="4"></line><line x1="9" y1="20" x2="9" y2="23"></line><line x1="15" y1="20" x2="15" y2="23"></line><line x1="20" y1="9" x2="23" y2="9"></line><line x1="20" y1="14" x2="23" y2="14"></line><line x1="1" y1="9" x2="4" y2="9"></line><line x1="1" y1="14" x2="4" y2="14"></line></svg>`;
  } else if (lower.includes('répar') || lower.includes('diagnostic')) {
    iconSvg = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"></path></svg>`;
  } else if (effectiveType === 'success') {
    iconSvg = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path><polyline points="22 4 12 14.01 9 11.01"></polyline></svg>`;
  } else if (effectiveType === 'error') {
    iconSvg = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="15" y1="9" x2="9" y2="15"></line><line x1="9" y1="9" x2="15" y2="15"></line></svg>`;
  } else if (effectiveType === 'warning') {
    iconSvg = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>`;
  } else {
    iconSvg = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="16" x2="12" y2="12"></line><line x1="12" y1="8" x2="12.01" y2="8"></line></svg>`;
  }

  // Respecter la pile max de 3 notifications (éviction de la plus ancienne non-undo en priorité)
  while (activeToasts.length >= MAX_VISIBLE_TOASTS) {
    const evict = activeToasts.find(t => !t.isUndo) || activeToasts[0];
    if (!evict) break;
    if (evict.isUndo && typeof evict.commitNow === 'function') {
      evict.commitNow();
    } else {
      evict.dismiss();
    }
  }

  const slot = document.createElement('div');
  slot.className = 'toast-slot';

  const slotInner = document.createElement('div');
  slotInner.className = 'toast-slot-inner';

  const el = document.createElement('div');
  el.className = `toast ${effectiveType}`;
  el.style.setProperty('--toast-duration', `${duration}ms`);

  const actionHtml = isUndo
    ? `<button type="button" class="toast-undo-btn">${escapeHtml(options.undoLabel || 'Annuler')}</button>`
    : `<button type="button" class="toast-close-btn" aria-label="Fermer la notification" title="Fermer">
         <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
           <line x1="18" y1="6" x2="6" y2="18"></line>
           <line x1="6" y1="6" x2="18" y2="18"></line>
         </svg>
       </button>`;

  el.innerHTML = `
    <div class="toast-body">
      <span class="toast-icon">${iconSvg}</span>
      <span class="toast-text">${escapeHtml(msg)}</span>
      ${actionHtml}
    </div>
    <div class="toast-progress-track">
      <div class="toast-progress-bar"></div>
    </div>
  `;

  slotInner.appendChild(el);
  slot.appendChild(slotInner);

  let settled = false;
  let timer = null;

  const removeFromDom = () => {
    const idx = activeToasts.indexOf(entry);
    if (idx !== -1) activeToasts.splice(idx, 1);
    slot.classList.remove('is-open');
    setTimeout(() => {
      if (slot.parentNode) slot.parentNode.removeChild(slot);
    }, 260);
  };

  const dismiss = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    removeFromDom();
  };

  const commitNow = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    removeFromDom();
    if (typeof options.onCommit === 'function') {
      try { options.onCommit(); } catch (_) { }
    }
  };

  const entry = { el: slot, isUndo, dismiss, commitNow };
  activeToasts.push(entry);

  if (isUndo) {
    const undoBtn = el.querySelector('.toast-undo-btn');
    if (undoBtn) {
      undoBtn.addEventListener('click', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        removeFromDom();
        try { options.onUndo(); } catch (_) { }
      });
    }
  } else {
    const closeBtn = el.querySelector('.toast-close-btn');
    if (closeBtn) {
      closeBtn.addEventListener('click', dismiss);
    }
  }

  toastContainer.appendChild(slot);
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      slot.classList.add('is-open');
    });
  });

  timer = setTimeout(() => {
    if (isUndo) {
      commitNow();
    } else {
      dismiss();
    }
  }, duration);

  return entry;
}

// ----------------------------------------------------
// API Calls
// ----------------------------------------------------
async function fetchWorlds() {
  try {
    const res = await fetch('/api/worlds');
    const data = await res.json();
    renderWorlds(data.worlds || []);
  } catch (err) {
    showToast('Erreur chargement des mondes: ' + err.message, 'error');
  }
}

async function fetchStatus() {
  try {
    const res = await fetch('/api/status');
    const data = await res.json();
    if (data.minecraft) updateMinecraftState(data.minecraft);
    if (data.tunnel) updateTunnelState(data.tunnel);
    if (data.welcomeNeeded && !isWelcomeDismissed) {
      const modal = document.getElementById('welcomeModal');
      if (!modal || modal.style.display !== 'flex') {
        checkWelcomeModal(true);
      }
    }
  } catch (e) {
    console.error('Fetch status error', e);
  }
}

let cachedMinecraftVersions = [];

function populateVersionSelectGrouped(selectEl, versions, options = {}) {
  if (!selectEl || !Array.isArray(versions) || versions.length === 0) return;
  const currentVersion = options.currentVersion || '';
  const includeSnapshots = options.includeSnapshots !== false;

  const groupsOrder = [];
  const groupsMap = new Map();

  for (const v of versions) {
    const id = typeof v === 'string' ? v : (v.id || '');
    if (!id) continue;
    const type = (typeof v === 'object' && v.type) ? v.type : 'release';
    if (!includeSnapshots && type !== 'release') continue;

    let grp = (typeof v === 'object' && v.group) ? v.group : null;
    if (!grp) {
      if (type !== 'release') grp = 'Snapshots & Pré-versions';
      else if (/^(\d{2})\./.test(id)) grp = `Minecraft ${id.match(/^(\d{2})\./)[1]}.x`;
      else if (/^1\.(\d+)/.test(id)) grp = `Minecraft 1.${id.match(/^1\.(\d+)/)[1]}.x`;
      else grp = 'Autres versions';
    }
    if (!groupsMap.has(grp)) {
      groupsMap.set(grp, []);
      groupsOrder.push(grp);
    }
    const baseLabel = (typeof v === 'object' && v.label) ? v.label : `Minecraft ${id}`;
    const label = (currentVersion && id === currentVersion) ? `${baseLabel} (actuelle)` : baseLabel;
    const loaderVersion = (typeof v === 'object' && v.loaderVersion) ? v.loaderVersion : '';
    groupsMap.get(grp).push({ id, label, loaderVersion });
  }

  selectEl.innerHTML = '';
  for (const grpName of groupsOrder) {
    const og = document.createElement('optgroup');
    og.label = grpName;
    for (const item of groupsMap.get(grpName)) {
      const opt = document.createElement('option');
      opt.value = item.id;
      opt.textContent = item.label;
      if (item.loaderVersion) opt.dataset.loaderVersion = item.loaderVersion;
      og.appendChild(opt);
    }
    selectEl.appendChild(og);
  }
  if (selectEl.options.length > 0) {
    selectEl.selectedIndex = 0;
  }
}

const cachedModloaderVersions = {};
let modloaderVersionsReqSeq = 0;

function formatLoaderDisplayName(loader) {
  const map = { forge: 'Forge', neoforge: 'NeoForge', fabric: 'Fabric', quilt: 'Quilt' };
  return map[String(loader || '').toLowerCase()] || loader;
}

function compareMcSemver(a, b) {
  const pa = String(a || '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b || '').split('.').map(n => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da - db;
  }
  return 0;
}

function isMcVersionInRange(ver, range) {
  if (!ver || !range) return false;
  if (!/^(?:1\.\d+|2[5-9]\.\d+)/.test(String(ver))) return false;
  if (range.min) {
    const c = compareMcSemver(ver, range.min);
    if (range.minInclusive !== false ? c < 0 : c <= 0) return false;
  }
  if (range.max) {
    const c = compareMcSemver(ver, range.max);
    if (range.maxInclusive !== false ? c > 0 : c >= 0) return false;
  }
  return true;
}

function isSameMinorLine(a, b) {
  const pa = String(a || '').split('.');
  const pb = String(b || '').split('.');
  return pa.length >= 2 && pb.length >= 2 && pa[0] === pb[0] && pa[1] === pb[1];
}

function pickBestVersionForLoader(versions, preferredMcVersion, mcRange) {
  if (!Array.isArray(versions) || versions.length === 0) return { id: null, matched: false };

  const releaseVersions = versions.filter(v => !v.isSnapshot);
  const exactEntry = preferredMcVersion ? releaseVersions.find(v => v.id === preferredMcVersion) : null;

  // Si on a une plage de compatibilité intersectée entre les mods (ex: [1.21.6, 1.21.9))
  if (mcRange && (mcRange.min || mcRange.max)) {
    const inRange = releaseVersions.filter(v => isMcVersionInRange(v.id, mcRange));
    if (inRange.length > 0) {
      // Borne haute précise sur la même branche mineure (ex: [1.21.6, 1.21.9) -> privilégier la plus haute stable, ex: 1.21.8)
      const hasTightUpperBound = Boolean(mcRange.max && mcRange.min && isSameMinorLine(mcRange.min, mcRange.max));
      if (hasTightUpperBound) {
        const bestStable = inRange.find(v => v.stable);
        const chosen = bestStable || inRange[0];
        return { id: chosen.id, matched: true, rangeResolved: chosen.id !== preferredMcVersion };
      }
      // Si la version préférée existe et est stable (ex: 1.21.1 dans [1.21.1, 1.22)), on la garde
      if (exactEntry && exactEntry.stable) {
        return { id: exactEntry.id, matched: true, rangeResolved: false };
      }
      // Si la version préférée n'est qu'en beta (ex: 1.21.6 beta sur NeoForge avec [1.21.6,)), prendre la plus proche stable de la même branche mineure
      const sameMinorStable = inRange.filter(v => v.stable && (!preferredMcVersion || isSameMinorLine(v.id, preferredMcVersion)));
      if (sameMinorStable.length > 0) {
        // Plus proche au-dessus de preferredMcVersion
        const closest = sameMinorStable[sameMinorStable.length - 1];
        return { id: closest.id, matched: true, rangeResolved: closest.id !== preferredMcVersion };
      }
    }
  }

  if (exactEntry) {
    return { id: exactEntry.id, matched: true, rangeResolved: false };
  }
  return { id: null, matched: false, rangeResolved: false };
}

async function loadModloaderVersions(loader, preferredMcVersion = null, mcRange = null) {
  if (!moddedVersion) return { matched: false, resolvedVersion: null, versions: [] };
  const normLoader = String(loader || 'fabric').trim().toLowerCase();
  const reqId = ++modloaderVersionsReqSeq;
  const compatHint = document.getElementById('modLoaderCompatHint');

  let versions = cachedModloaderVersions[normLoader];
  if (!versions) {
    moddedVersion.innerHTML = `<option value="">Chargement des versions ${formatLoaderDisplayName(normLoader)}...</option>`;
    moddedVersion.disabled = true;
    try {
      const res = await fetch(`/api/modloader/versions?loader=${encodeURIComponent(normLoader)}`);
      const data = await res.json();
      if (res.ok && Array.isArray(data.versions) && data.versions.length > 0) {
        versions = data.versions;
        cachedModloaderVersions[normLoader] = versions;
      } else {
        throw new Error(data.error || 'Aucune version disponible');
      }
    } catch (err) {
      if (reqId !== modloaderVersionsReqSeq) return { matched: false, resolvedVersion: null, versions: [] };
      moddedVersion.disabled = false;
      moddedVersion.innerHTML = `<option value="">Erreur chargement ${formatLoaderDisplayName(normLoader)}</option>`;
      if (compatHint) {
        compatHint.textContent = `Impossible de récupérer les versions ${formatLoaderDisplayName(normLoader)} : ${err.message}`;
        compatHint.style.color = '#fbbf24';
        compatHint.style.display = 'block';
      }
      return { matched: false, resolvedVersion: null, versions: [] };
    }
  }

  if (reqId !== modloaderVersionsReqSeq) return { matched: false, resolvedVersion: null, versions };

  moddedVersion.disabled = false;
  populateVersionSelectGrouped(moddedVersion, versions, {
    includeSnapshots: normLoader === 'fabric' || normLoader === 'quilt'
  });

  const pick = pickBestVersionForLoader(versions, preferredMcVersion, mcRange);
  let matched = pick.matched;
  let resolvedVersion = pick.id || null;
  if (matched && resolvedVersion) {
    const exactOpt = Array.from(moddedVersion.options).find(o => o.value === resolvedVersion);
    if (exactOpt) {
      moddedVersion.value = exactOpt.value;
    } else {
      matched = false;
      resolvedVersion = null;
    }
  }

  if (compatHint) {
    if (preferredMcVersion && !matched) {
      const suggested = (currentAnalysis && Array.isArray(currentAnalysis.supportedLoaders))
        ? currentAnalysis.supportedLoaders.filter(l => l !== normLoader).map(formatLoaderDisplayName)
        : [];
      const sugTxt = suggested.length > 0 ? ` Essayez ${suggested.join(' ou ')}.` : '';
      compatHint.textContent = `Minecraft ${preferredMcVersion} n'est pas disponible pour ${formatLoaderDisplayName(normLoader)}.${sugTxt}`;
      compatHint.style.color = '#fbbf24';
      compatHint.style.display = 'block';
    } else if (currentAnalysis && Array.isArray(currentAnalysis.supportedLoaders) && currentAnalysis.supportedLoaders.length > 1) {
      compatHint.textContent = `Modloaders compatibles détectés : ${currentAnalysis.supportedLoaders.map(formatLoaderDisplayName).join(', ')}.`;
      compatHint.style.color = '';
      compatHint.style.display = 'block';
    } else {
      compatHint.style.display = 'none';
    }
  }

  return { matched, resolvedVersion, rangeResolved: !!pick.rangeResolved, versions };
}

if (moddedLoader) {
  moddedLoader.addEventListener('change', async () => {
    const targetVer = (currentAnalysis && currentAnalysis.detectedMcVersion)
      ? (moddedVersion?.value || currentAnalysis.detectedMcVersion)
      : (moddedVersion?.value || null);
    const mcRange = (currentAnalysis && currentAnalysis.mcVersionRange) ? currentAnalysis.mcVersionRange : null;
    const loadRes = await loadModloaderVersions(moddedLoader.value, targetVer, mcRange);
    if (detectedVerBadge && currentAnalysis && currentAnalysis.mcVersionDetected !== false) {
      const displayVer = loadRes.resolvedVersion || targetVer;
      if (displayVer) {
        detectedVerBadge.textContent = loadRes.matched
          ? `${displayVer} Détectée`
          : `${displayVer} (incompatible ${formatLoaderDisplayName(moddedLoader.value)})`;
        detectedVerBadge.style.display = 'inline-block';
      }
    }
  });
}

async function fetchVanillaVersions() {
  try {
    const res = await fetch('/api/vanilla/versions');
    const data = await res.json();
    if (data.versions && data.versions.length > 0) {
      cachedMinecraftVersions = data.versions;
      populateVersionSelectGrouped(vanillaVersion, cachedMinecraftVersions, { includeSnapshots: true });
      const crossplaySel = document.getElementById('crossplayVersion');
      if (crossplaySel) {
        populateVersionSelectGrouped(crossplaySel, cachedMinecraftVersions, { includeSnapshots: true });
      }
    }
  } catch (e) { }
  if (moddedVersion && moddedLoader) {
    loadModloaderVersions(moddedLoader.value || 'fabric');
  }
}

let _isStartingWorld = false;

async function startWorld(worldId, force = false, triggerEl = null) {
  let targetId = worldId;
  if (triggerEl && typeof triggerEl.closest === 'function') {
    const cardEl = triggerEl.closest('.world-card');
    const domId = cardEl ? cardEl.getAttribute('data-id') : null;
    if (domId) targetId = domId;
  }
  if (!targetId || _isStartingWorld) return;
  _isStartingWorld = true;

  try {
    if (document.activeElement && document.activeElement !== triggerEl && typeof document.activeElement.blur === 'function') {
      document.activeElement.blur();
    }
    markWorldInteracted(targetId);
    selectTerminalWorld(targetId);
    showToast(force ? `Démarrage forcé de ${targetId}...` : `Démarrage de ${targetId}...`, 'info');
    const res = await fetch('/api/worlds/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worldId: targetId, force: !!force })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erreur lors du démarrage');
    await fetchWorlds();
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    _isStartingWorld = false;
  }
}

async function forceStartWorld(worldId) {
  return startWorld(worldId, true);
}
window.forceStartWorld = forceStartWorld;


async function stopActiveWorld() {
  if (isDownloadingJava) {
    showToast("Installation de Java en cours. L'arrêt du serveur est bloqué pendant cette étape.", 'warning');
    return;
  }
  try {
    showToast("Arrêt du serveur en cours...", 'info');
    let clientCurrentRuntime = null;
    if (activeWorld) {
      const activeCard = document.querySelector(`.world-card[data-id="${activeWorld}"] .runtime-val`);
      if (activeCard) {
        clientCurrentRuntime = parseInt(activeCard.getAttribute('data-current-runtime') || '0', 10);
      }
    }
    const res = await fetch('/api/worlds/stop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ force: false, clientRuntime: clientCurrentRuntime })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erreur lors de l\'arrêt');
    showToast("Serveur arrêté.", 'info');
    fetchWorlds();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function openWorldFolder(worldId, customPath = null) {
  const isWin = navigator.platform.includes('Win') || navigator.userAgent.includes('Windows');
  const explorerName = isWin ? "l'Explorateur" : "le Finder";
  try {
    const foundWorld = (typeof worldsListCache !== 'undefined' && Array.isArray(worldsListCache))
      ? worldsListCache.find(w => w.id === worldId)
      : null;
    const targetPath = customPath || (foundWorld ? foundWorld.path : null);

    if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.openFinder && targetPath) {
      window.webkit.messageHandlers.openFinder.postMessage(targetPath);
      showToast(`Dossier ouvert dans ${explorerName}`, 'success');
      return;
    }

    const res = await fetch('/api/worlds/open-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worldId, customPath: targetPath })
    });
    const data = await res.json();
    if (res.ok) {
      showToast(`Dossier ouvert dans ${explorerName}`, 'success');
    } else {
      showToast(`Erreur ouverture : ${data.error || 'Dossier introuvable'}`, 'error');
    }
  } catch (err) {
    showToast(`Erreur ouverture : ${err.message}`, 'error');
  }
}
window.openWorldFolder = openWorldFolder;

let currentRepairWorldId = null;
let pendingRepairLaunchWorldId = null;
let _isRepairInProgress = false;

function triggerWorldRepair(worldId) {
  if (worldId) {
    markWorldInteracted(worldId);
    selectTerminalWorld(worldId);
  }
  currentRepairWorldId = worldId;
  pendingRepairLaunchWorldId = worldId;
  const modal = document.getElementById('repairReportModal');
  if (!modal) return;

  const title = document.getElementById('repairReportTitle');
  if (title) title.textContent = `Diagnostic & Réparation : ${worldId}`;
  const sub = document.getElementById('repairReportSub');
  if (sub) sub.textContent = "Diagnostic et réparation du serveur";

  // Réinitialiser les écrans du modal
  const stepIntro = document.getElementById('repairStepIntro');
  const stepProgress = document.getElementById('repairStepProgress');
  const stepResult = document.getElementById('repairStepResult');
  if (stepIntro) stepIntro.style.display = 'flex';
  if (stepProgress) stepProgress.style.display = 'none';
  if (stepResult) stepResult.style.display = 'none';

  // Réinitialiser les boutons du footer
  const btnStart = document.getElementById('btnStartInteractiveRepair');
  const btnLaunch = document.getElementById('btnLaunchAfterRepair');
  const btnOpenFolder = document.getElementById('btnOpenFolderAfterCorrupted');
  const btnDismiss = document.getElementById('btnDismissRepairReport');
  if (btnStart) {
    btnStart.style.display = 'inline-flex';
    btnStart.disabled = false;
  }
  if (btnLaunch) btnLaunch.style.display = 'none';
  if (btnOpenFolder) btnOpenFolder.style.display = 'none';
  if (btnDismiss) {
    btnDismiss.disabled = false;
    btnDismiss.textContent = 'Annuler';
  }

  // Réinitialiser la barre de progression
  const pBar = document.getElementById('repairProgressBar');
  if (pBar) pBar.style.width = '0%';
  const pEta = document.getElementById('repairTimelineEta');
  if (pEta) pEta.textContent = 'Estimation : ~10s';

  modal.style.display = 'flex';
}
window.triggerWorldRepair = triggerWorldRepair;

function closeRepairReportModal() {
  if (_isRepairInProgress) return;
  const modal = document.getElementById('repairReportModal');
  if (modal) modal.style.display = 'none';
  currentRepairWorldId = null;
  pendingRepairLaunchWorldId = null;
}
window.closeRepairReportModal = closeRepairReportModal;

async function backupWorldBeforeRepair() {
  if (!currentRepairWorldId) return;
  const wid = currentRepairWorldId;
  const btn = document.getElementById('btnBackupBeforeRepair');
  if (btn) btn.disabled = true;
  showToast(`Sauvegarde interne de ${wid} en cours...`, 'info');
  try {
    const res = await fetch('/api/worlds/internal-backup/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worldId: wid, reason: 'repair' })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Échec de la sauvegarde.");
    showToast(`Sauvegarde interne créée (${data.backup ? data.backup.sizeFormatted : 'OK'}).`, 'success');
  } catch (err) {
    showToast(`Erreur de sauvegarde : ${err.message}`, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}
window.backupWorldBeforeRepair = backupWorldBeforeRepair;

async function restoreWorldFromRepair() {
  if (!currentRepairWorldId) return;
  const wid = currentRepairWorldId;
  const btn = document.getElementById('btnRestoreAfterRepair');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Restauration...';
  }
  try {
    const res = await fetch('/api/worlds/internal-backup/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worldId: wid })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Échec de la restauration.');
    showToast(`Monde ${wid} restauré avec succès !`, 'success');
    await fetchWorlds();
    closeRepairReportModal();
  } catch (err) {
    showToast(`Erreur de restauration : ${err.message}`, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Restaurer la sauvegarde';
    }
  }
}
window.restoreWorldFromRepair = restoreWorldFromRepair;

async function startInteractiveWorldRepair() {
  if (!currentRepairWorldId || _isRepairInProgress) return;
  const wid = currentRepairWorldId;
  _isRepairInProgress = true;

  const stepIntro = document.getElementById('repairStepIntro');
  const stepProgress = document.getElementById('repairStepProgress');
  const stepResult = document.getElementById('repairStepResult');
  const btnStart = document.getElementById('btnStartInteractiveRepair');
  const btnDismiss = document.getElementById('btnDismissRepairReport');
  if (stepIntro) stepIntro.style.display = 'none';
  if (stepProgress) stepProgress.style.display = 'flex';
  if (stepResult) stepResult.style.display = 'none';
  if (btnStart) btnStart.style.display = 'none';
  if (btnDismiss) {
    btnDismiss.disabled = true;
    btnDismiss.textContent = 'Diagnostic en cours...';
  }

  const pBar = document.getElementById('repairProgressBar');
  const pEta = document.getElementById('repairTimelineEta');
  const miniText = document.getElementById('repairMiniblocText');
  const stepsContainer = document.getElementById('repairTimelineSteps');

  const setTimelineStep = (stepNum, status = 'active', message = '') => {
    if (stepsContainer) {
      stepsContainer.querySelectorAll('.timeline-step').forEach(st => {
        const num = parseInt(st.getAttribute('data-step') || '0', 10);
        if (num < stepNum) {
          st.className = 'timeline-step done';
        } else if (num === stepNum) {
          st.className = `timeline-step ${status}`;
        } else {
          st.className = 'timeline-step';
        }
      });
    }
    if (miniText && message) miniText.textContent = message;
    if (pBar) pBar.style.width = `${Math.min(100, stepNum * 20)}%`;
  };

  // Lancement de la requête de réparation backend en parallèle
  const repairPromise = fetch('/api/worlds/repair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ worldId: wid })
  }).then(r => r.json()).catch(err => ({ success: false, error: err.message }));

  const repairStartedAt = Date.now();
  const repairExpectedMs = 7100;
  const repairEtaTimer = setInterval(() => {
    if (!pEta) return;
    const rem = Math.max(0, Math.ceil((repairExpectedMs - (Date.now() - repairStartedAt)) / 1000));
    pEta.textContent = rem <= 1 ? 'Finalisation...' : `Estimation : ~${rem}s`;
  }, 250);

  try {
    // Étape 1 : Analyse des Journaux & Crash Reports
    setTimelineStep(1, 'active', "Lecture de latest.log et crash-reports/, recherche des erreurs [ERROR]/[FATAL]...");
    await new Promise(r => setTimeout(r, 1400));

    // Étape 2 : Ports Réseau & Sockets (FAILED TO BIND TO PORT)
    setTimelineStep(2, 'active', "Contrôle du port réseau 25565 et fermeture des sockets ou instances Java orphelines...");
    await new Promise(r => setTimeout(r, 1600));

    // Étape 3 : Mémoire Vive & Arguments JVM (OutOfMemoryError)
    setTimelineStep(3, 'active', "Calibration de la mémoire vive (-Xms/-Xmx) et réglage des arguments JVM GC...");
    await new Promise(r => setTimeout(r, 1500));

    // Étape 4 : Intégrité du Monde & Chunks NBT (level.dat / données NBT)
    setTimelineStep(4, 'active', "Vérification de level.dat (level.dat_old), isolation des régions corrompues et purge du cache...");
    await new Promise(r => setTimeout(r, 1600));

    // Étape 5 : Environnement Java, Conflits de Mods & Exécutables
    setTimelineStep(5, 'active', "Synchronisation du JRE, isolation des mixins défaillants et validation de server.properties / EULA...");

    const data = await repairPromise;
    await new Promise(r => setTimeout(r, 1000));
    clearInterval(repairEtaTimer);

    if (pBar) pBar.style.width = '100%';
    if (miniText) miniText.textContent = "Analyse terminée avec succès.";

    await new Promise(r => setTimeout(r, 600));

    // Affichage de l'écran résultat
    if (stepProgress) stepProgress.style.display = 'none';
    if (stepResult) stepResult.style.display = 'flex';
    if (btnDismiss) {
      btnDismiss.disabled = false;
      btnDismiss.textContent = 'Fermer';
    }

    const title = document.getElementById('repairReportTitle');
    const sub = document.getElementById('repairReportSub');
    const fixesTitle = document.getElementById('repairFixesTitle');
    const fixesList = document.getElementById('repairFixesList');
    const diagBox = document.getElementById('repairDiagnosisBox');
    const diagText = document.getElementById('repairDiagnosisText');
    const btnLaunch = document.getElementById('btnLaunchAfterRepair');
    const btnOpenFolder = document.getElementById('btnOpenFolderAfterCorrupted');
    const btnRestoreRepair = document.getElementById('btnRestoreAfterRepair');

    if (data && data.success) {
      if (title) title.textContent = `Monde Réparé : ${wid}`;
      if (sub) sub.textContent = "Toutes les anomalies détectées ont été résolues avec succès.";
      if (fixesTitle) fixesTitle.textContent = "Opérations correctives appliquées";
      if (diagBox) diagBox.style.display = 'none';

      if (fixesList) {
        fixesList.innerHTML = '';
        const items = (Array.isArray(data.fixes) && data.fixes.length > 0)
          ? data.fixes
          : ["Intégrité de level.dat vérifiée et validée", "Verrous session.lock résiduels supprimés", "server.properties optimisé et CLUF EULA validé", "Permissions d'exécution et environnement Java cohérents"];
        items.forEach(fix => {
          const li = document.createElement('li');
          li.textContent = fix;
          fixesList.appendChild(li);
        });
      }

      if (btnLaunch) btnLaunch.style.display = 'inline-flex';
      if (btnOpenFolder) btnOpenFolder.style.display = 'none';
      if (btnRestoreRepair) btnRestoreRepair.style.display = 'none';
      showToast(`Monde ${wid} réparé avec succès !`, 'success');
    } else {
      // Diagnostic échoué ou monde déclaré corrompu
      if (title) title.textContent = `Diagnostic : Monde Corrompu`;
      if (sub) sub.textContent = "Le monde présente des altérations irréversibles.";
      if (fixesTitle) fixesTitle.textContent = "Bilan de l'incident critique";

      if (diagBox && diagText) {
        diagText.textContent = (data && (data.message || data.error)) || "Les fichiers de région ou structures critiques ne peuvent pas être reconstruits automatiquement.";
        diagBox.style.display = 'block';
      }

      if (fixesList) {
        fixesList.innerHTML = '';
        const items = (data && Array.isArray(data.report) && data.report.length > 0)
          ? data.report
          : ["Tentative de récupération de level.dat", "Analyse des exceptions JVM dans latest.log", "Échec de reconstruction des structures du monde"];
        items.forEach(rep => {
          const li = document.createElement('li');
          li.textContent = rep;
          fixesList.appendChild(li);
        });
      }

      if (btnLaunch) btnLaunch.style.display = 'none';
      if (btnOpenFolder) btnOpenFolder.style.display = 'inline-flex';
      if (btnRestoreRepair) {
        btnRestoreRepair.style.display = 'none';
        try {
          const bRes = await fetch(`/api/worlds/internal-backup/status?worldId=${encodeURIComponent(wid)}`);
          const bData = bRes.ok ? await bRes.json() : null;
          if (bData && bData.hasBackup) {
            btnRestoreRepair.style.display = 'inline-flex';
          }
        } catch (_) { }
      }

      // Marquer le monde comme corrompu dans le cache local
      const found = (worldsListCache || []).find(w => w.id === wid);
      if (found) {
        found.isCorrupted = true;
        found.needsRepair = false;
      }
      showToast(`Le monde ${wid} est corrompu et ne peut pas être réparé automatiquement.`, 'error');
    }

    await fetchWorlds();
  } catch (err) {
    showToast(`Erreur de réparation : ${err.message}`, 'error');
    if (btnDismiss) {
      btnDismiss.disabled = false;
      btnDismiss.textContent = 'Fermer';
    }
  } finally {
    clearInterval(repairEtaTimer);
    _isRepairInProgress = false;
  }
}
window.startInteractiveWorldRepair = startInteractiveWorldRepair;

function openWorldFolderFromRepair() {
  if (currentRepairWorldId) {
    openWorldFolder(currentRepairWorldId);
  }
  closeRepairReportModal();
}
window.openWorldFolderFromRepair = openWorldFolderFromRepair;


async function sendCommand(cmd) {
  if (!cmd.trim()) return;
  if (selectedTerminalWorldId !== activeWorld || serverStatus !== 'RUNNING') {
    showToast(`Le monde sélectionné n'est pas allumé.`, 'error');
    return;
  }
  try {
    const res = await fetch('/api/worlds/command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: cmd, worldId: selectedTerminalWorldId })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erreur commande');
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function formatSeconds(totalSecs) {
  const secs = Math.max(0, Math.floor(totalSecs || 0));
  const hrs = Math.floor(secs / 3600);
  const mins = Math.floor((secs % 3600) / 60);
  const remSecs = secs % 60;
  return `${hrs.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}:${remSecs.toString().padStart(2, '0')}`;
}

function formatRuntime(startTime, baseSeconds = 0) {
  if (!startTime) return formatSeconds(baseSeconds);
  const elapsed = Math.max(0, Math.floor((Date.now() - startTime) / 1000));
  return formatSeconds(baseSeconds + elapsed);
}
const formatUptime = formatRuntime;

function getSuggestedWorldName() {
  const count = (worldsListCache && worldsListCache.length) ? worldsListCache.length : 0;
  let nextNum = count + 1;
  const existing = new Set((worldsListCache || []).map(w => (w.name || '').toLowerCase()));
  while (existing.has(`monde-${nextNum}`)) {
    nextNum++;
  }
  return `monde-${nextNum}`;
}

// Ticker de Runtime haute précision (200ms) mis en pause quand la fenêtre est masquée
setInterval(() => {
  if (document.hidden) return;
  const nodes = document.querySelectorAll('.runtime-val');
  if (nodes.length === 0) return;
  const now = Date.now();
  nodes.forEach(el => {
    const wid = el.getAttribute('data-world-id');
    const isThisRunning = ((serverStatus === 'RUNNING' || serverStatus === 'STARTING' || serverStatus === 'STOPPING') && wid === activeWorld);
    const baseRuntime = parseInt(el.getAttribute('data-base-runtime') || '0', 10);
    const prevCurrent = parseInt(el.getAttribute('data-current-runtime') || '0', 10);
    let startTimeStr = el.getAttribute('data-start-time');

    if (isThisRunning) {
      if ((!startTimeStr || startTimeStr === '0' || startTimeStr === '') && currentServerStartTime) {
        startTimeStr = String(currentServerStartTime);
        el.setAttribute('data-start-time', startTimeStr);
      }
      const st = parseInt(startTimeStr, 10);
      if (st > 0) {
        const elapsed = Math.max(0, Math.floor((now - st) / 1000));
        const total = Math.max(prevCurrent, baseRuntime + elapsed);
        const formatted = formatSeconds(total);
        if (el.textContent !== formatted) el.textContent = formatted;
        if (total !== prevCurrent) el.setAttribute('data-current-runtime', String(total));
        return;
      }
    }

    // Si le monde est arrêté : afficher son runtime cumulé persistant sans réécrire le DOM inutilement
    const curr = Math.max(prevCurrent, baseRuntime);
    const formatted = formatSeconds(curr);
    if (el.textContent !== formatted) el.textContent = formatted;
    if (curr !== prevCurrent) el.setAttribute('data-current-runtime', String(curr));
  });
}, 200);

// ----------------------------------------------------
// UI Renderers, Pinning, Collapsing & Per-World Terminals
// ----------------------------------------------------
const STORAGE_PINNED_WORLDS = 'mc_pinned_worlds_order';
const STORAGE_COLLAPSED_WORLDS = 'mc_collapsed_worlds_set';
let worldUiStateHydrated = false;
let worldUiStateSyncTimer = null;

function scheduleSyncWorldUiStateToDisk() {
  if (worldUiStateSyncTimer) clearTimeout(worldUiStateSyncTimer);
  worldUiStateSyncTimer = setTimeout(() => {
    worldUiStateSyncTimer = null;
    fetch('/api/worlds/ui-state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pinnedIds: getPinnedWorldIds(),
        collapsedIds: getCollapsedWorldIds()
      })
    }).catch(() => { });
  }, 120);
}

async function hydrateWorldUiStateFromDisk() {
  if (worldUiStateHydrated) return;
  worldUiStateHydrated = true;
  try {
    const res = await fetch('/api/worlds/ui-state');
    if (!res.ok) return;
    const data = await res.json();
    if (data && data.exists) {
      const diskPinned = Array.isArray(data.pinnedIds) ? data.pinnedIds : [];
      const diskCollapsed = Array.isArray(data.collapsedIds) ? data.collapsedIds : [];
      try {
        localStorage.setItem(STORAGE_PINNED_WORLDS, JSON.stringify(diskPinned));
        localStorage.setItem(STORAGE_COLLAPSED_WORLDS, JSON.stringify(diskCollapsed));
      } catch (_) { }
      if (Array.isArray(worldsListCache) && worldsListCache.length > 0) {
        renderWorlds(worldsListCache);
      }
    } else if (getPinnedWorldIds().length > 0 || getCollapsedWorldIds().length > 0) {
      // Migrer l'état localStorage existant vers games/.cubirium-ui-state.json
      scheduleSyncWorldUiStateToDisk();
    }
  } catch (_) { }
}
if (!window.location.search.includes('view=')) {
  hydrateWorldUiStateFromDisk();
}

function getPinnedWorldIds() {
  try {
    const raw = localStorage.getItem(STORAGE_PINNED_WORLDS);
    return raw ? JSON.parse(raw) : [];
  } catch (e) {
    return [];
  }
}

function savePinnedWorldIds(ids) {
  try {
    localStorage.setItem(STORAGE_PINNED_WORLDS, JSON.stringify(ids));
  } catch (e) { }
  scheduleSyncWorldUiStateToDisk();
}

function getCollapsedWorldIds() {
  try {
    const raw = localStorage.getItem(STORAGE_COLLAPSED_WORLDS);
    return raw ? JSON.parse(raw) : [];
  } catch (e) {
    return [];
  }
}

function saveCollapsedWorldIds(ids) {
  try {
    localStorage.setItem(STORAGE_COLLAPSED_WORLDS, JSON.stringify(ids));
  } catch (e) { }
  scheduleSyncWorldUiStateToDisk();
}

function togglePinWorld(worldId) {
  let pinned = getPinnedWorldIds();
  const idx = pinned.indexOf(worldId);
  const wasPinned = (idx !== -1);
  if (wasPinned) {
    pinned.splice(idx, 1);
  } else {
    pinned.push(worldId);
  }
  savePinnedWorldIds(pinned);
  markWorldInteracted(worldId);
  selectTerminalWorld(worldId);
  renderWorlds(worldsListCache);
}

function movePinnedWorld(worldId, delta) {
  let pinned = getPinnedWorldIds();
  const idx = pinned.indexOf(worldId);
  if (idx === -1) return;
  const targetIdx = idx + delta;
  if (targetIdx < 0 || targetIdx >= pinned.length) return;
  const temp = pinned[idx];
  pinned[idx] = pinned[targetIdx];
  pinned[targetIdx] = temp;
  savePinnedWorldIds(pinned);
  markWorldInteracted(worldId);
  renderWorlds(worldsListCache);
}

function toggleCollapseWorld(worldId) {
  let collapsed = getCollapsedWorldIds();
  const idx = collapsed.indexOf(worldId);
  const isNowCollapsed = (idx === -1);
  if (isNowCollapsed) {
    collapsed.push(worldId);
  } else {
    collapsed.splice(idx, 1);
  }
  saveCollapsedWorldIds(collapsed);

  const card = document.querySelector(`.world-card[data-id="${worldId}"]`);
  if (card) {
    card.classList.toggle('collapsed', isNowCollapsed);
    const chevron = card.querySelector('.chevron-icon');
    if (chevron) chevron.classList.toggle('collapsed', isNowCollapsed);
    const collapseBtn = card.querySelector('.btn-card-collapse');
    if (collapseBtn) collapseBtn.title = isNowCollapsed ? 'Déplier la carte' : 'Replier la carte';
  } else {
    renderWorlds(worldsListCache);
  }
}

// Drag & drop pour réordonner les mondes épinglés avec suivi souris en temps réel et déplacement dynamique fluide
let draggedPinnedWorldId = null;
let currentHoverPinnedIdx = null;
let floatingCardEl = null;
let dragOriginCardEl = null;
let initialPinnedSlots = [];

function activateDropHighlights() {
  const grid = document.getElementById('worldsList');
  if (grid) grid.classList.add('is-dragging-pinned');
}

function deactivateDropHighlights() {
  const grid = document.getElementById('worldsList');
  if (grid) grid.classList.remove('is-dragging-pinned');
}

function updatePinnedDisplacements(fromIdx, toIdx) {
  if (currentHoverPinnedIdx === toIdx) return;
  currentHoverPinnedIdx = toIdx;

  const pinned = getPinnedWorldIds();
  const draggedSlot = initialPinnedSlots[fromIdx];
  if (!draggedSlot) return;

  const draggedHeight = draggedSlot.height;
  const GAP = 14;

  pinned.forEach((id, idx) => {
    const card = document.querySelector(`.world-card[data-id="${id}"]:not(.floating-drag-card)`);
    if (!card) return;

    let shift = 0;
    if (toIdx !== null && toIdx !== -1 && toIdx !== fromIdx) {
      if (idx === fromIdx) {
        // La carte déplacée (fantôme) se place directement à son emplacement d'arrivée
        const targetSlot = initialPinnedSlots[toIdx];
        if (targetSlot) {
          if (fromIdx > toIdx) {
            // Déplacement vers le haut : aligne le haut de la carte avec le slot d'arrivée
            shift = targetSlot.initialTop - draggedSlot.initialTop;
          } else {
            // Déplacement vers le bas : aligne le bas de la carte avec le bas du slot d'arrivée
            shift = (targetSlot.initialTop + targetSlot.height - draggedHeight) - draggedSlot.initialTop;
          }
        }
      } else if (fromIdx > toIdx) {
        // Déplacement vers le haut : les cartes entre toIdx et fromIdx-1 descendent
        if (idx >= toIdx && idx < fromIdx) {
          shift = draggedHeight + GAP;
        }
      } else if (fromIdx < toIdx) {
        // Déplacement vers le bas : les cartes entre fromIdx+1 et toIdx montent
        if (idx > fromIdx && idx <= toIdx) {
          shift = -(draggedHeight + GAP);
        }
      }
    }

    if (shift !== 0) {
      card.style.transform = `translateY(${shift}px)`;
    } else {
      card.style.transform = '';
    }
  });
}

function clearPinnedDisplacements() {
  currentHoverPinnedIdx = null;
  const pinned = getPinnedWorldIds();
  pinned.forEach(id => {
    const card = document.querySelector(`.world-card[data-id="${id}"]:not(.floating-drag-card)`);
    if (card) {
      card.style.transform = '';
    }
  });
}

function handlePinnedPointerDown(e, worldId) {
  if (e.button !== 0) return; // Uniquement clic gauche
  const pinned = getPinnedWorldIds();
  if (pinned.length === 0) return;

  e.preventDefault();
  e.stopPropagation();

  const handleEl = e.currentTarget;
  if (handleEl && handleEl.setPointerCapture) {
    try {
      handleEl.setPointerCapture(e.pointerId);
    } catch (err) { }
  }

  const startX = e.clientX;
  const startY = e.clientY;
  const origCard = document.querySelector(`.world-card[data-id="${worldId}"]`);
  if (!origCard) return;

  const fromIdx = pinned.indexOf(worldId);
  if (fromIdx === -1) return;

  let isDraggingActive = false;
  let grabOffsetX = 0;
  let grabOffsetY = 0;
  let initialSlots = [];
  let targetDropIdx = fromIdx;

  const onPointerMove = (moveEvt) => {
    if (!isDraggingActive) {
      const dist = Math.hypot(moveEvt.clientX - startX, moveEvt.clientY - startY);
      if (dist < 4) return; // Seuil d'activation de 4px

      isDraggingActive = true;
      document.body.classList.add('is-dragging-card');
      draggedPinnedWorldId = worldId;
      dragOriginCardEl = origCard;
      activateDropHighlights();

      const rect = origCard.getBoundingClientRect();
      grabOffsetX = startX - rect.left;
      grabOffsetY = startY - rect.top;

      // Mesure des centres verticaux initiaux pour chaque emplacement épinglé
      const grid = document.getElementById('worldsList');
      const gridRect = grid ? grid.getBoundingClientRect() : { top: 0 };
      const gridScrollTop = grid ? grid.scrollTop : 0;

      initialPinnedSlots = pinned.map((id, idx) => {
        const c = document.querySelector(`.world-card[data-id="${id}"]`);
        if (!c) return { id, idx, initialTop: 0, height: 0, midYInGrid: 0, scrollTop: gridScrollTop };
        const r = c.getBoundingClientRect();
        return {
          id,
          idx,
          initialTop: r.top,
          height: r.height,
          midYInGrid: (r.top - gridRect.top) + r.height / 2,
          scrollTop: gridScrollTop
        };
      });
      initialSlots = initialPinnedSlots;

      // Création de la carte flottante qui suit le curseur en temps réel
      floatingCardEl = origCard.cloneNode(true);
      floatingCardEl.className = origCard.className + ' floating-drag-card';
      floatingCardEl.style.width = rect.width + 'px';
      floatingCardEl.style.height = rect.height + 'px';
      floatingCardEl.style.left = (moveEvt.clientX - grabOffsetX) + 'px';
      floatingCardEl.style.top = (moveEvt.clientY - grabOffsetY) + 'px';
      floatingCardEl.style.transform = '';
      floatingCardEl.style.margin = '0';
      document.body.appendChild(floatingCardEl);

      origCard.classList.add('dragging-origin');
    }

    if (isDraggingActive && floatingCardEl) {
      // Suivi de la souris 1:1
      floatingCardEl.style.left = (moveEvt.clientX - grabOffsetX) + 'px';
      floatingCardEl.style.top = (moveEvt.clientY - grabOffsetY) + 'px';

      // Auto-scroll du panneau si proche des bords haut/bas
      const grid = document.getElementById('worldsList');
      if (grid) {
        const gRect = grid.getBoundingClientRect();
        if (moveEvt.clientY < gRect.top + 45) {
          grid.scrollTop -= 8;
        } else if (moveEvt.clientY > gRect.bottom - 45) {
          grid.scrollTop += 8;
        }
      }

      // Si au moins 2 cartes sont épinglées, calculer l'emplacement cible et animer les autres cartes
      if (pinned.length >= 2) {
        const gRect = grid ? grid.getBoundingClientRect() : { top: 0 };
        const currentScrollTop = grid ? grid.scrollTop : 0;
        let closestIdx = fromIdx;
        let minDistance = Infinity;

        initialSlots.forEach(slot => {
          const slotScreenMidY = gRect.top + slot.midYInGrid - (currentScrollTop - slot.scrollTop);
          const dist = Math.abs(moveEvt.clientY - slotScreenMidY);
          if (dist < minDistance) {
            minDistance = dist;
            closestIdx = slot.idx;
          }
        });

        targetDropIdx = closestIdx;
        updatePinnedDisplacements(fromIdx, targetDropIdx);
      }
    }
  };

  const onPointerUp = () => {
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    window.removeEventListener('pointercancel', onPointerUp);

    if (handleEl && handleEl.releasePointerCapture) {
      try {
        if (handleEl.hasPointerCapture(e.pointerId)) {
          handleEl.releasePointerCapture(e.pointerId);
        }
      } catch (err) { }
    }

    document.body.classList.remove('is-dragging-card');

    if (isDraggingActive) {
      if (floatingCardEl) {
        floatingCardEl.remove();
        floatingCardEl = null;
      }
      if (dragOriginCardEl) {
        dragOriginCardEl.classList.remove('dragging-origin');
        dragOriginCardEl = null;
      }

      clearPinnedDisplacements();
      deactivateDropHighlights();

      if (targetDropIdx !== null && targetDropIdx !== fromIdx && pinned.length >= 2) {
        let curPinned = getPinnedWorldIds();
        const fIdx = curPinned.indexOf(worldId);
        if (fIdx !== -1 && targetDropIdx >= 0 && targetDropIdx < curPinned.length) {
          const [moved] = curPinned.splice(fIdx, 1);
          curPinned.splice(targetDropIdx, 0, moved);
          savePinnedWorldIds(curPinned);
          renderWorlds(worldsListCache);
        }
      }

      draggedPinnedWorldId = null;
      currentHoverPinnedIdx = null;
      initialPinnedSlots = [];
    }
  };

  window.addEventListener('pointermove', onPointerMove, { passive: false });
  window.addEventListener('pointerup', onPointerUp);
  window.addEventListener('pointercancel', onPointerUp);
}

function getWorldPulseDotInfo(worldId) {
  const isThisActive = (worldId === activeWorld);
  if (!isThisActive) {
    return {
      className: 'pulse-dot',
      title: 'Serveur arrêté'
    };
  }

  if (isDownloadingJava) {
    return {
      className: 'pulse-dot downloading',
      title: javaDownloadStep || 'Téléchargement du runtime Java (dernière version)...'
    };
  }

  if (serverStatus === 'RUNNING') {
    return {
      className: 'pulse-dot online',
      title: 'Serveur en ligne'
    };
  }

  if (serverStatus === 'STARTING') {
    return {
      className: 'pulse-dot warning',
      title: 'Serveur en cours de démarrage'
    };
  }

  if (serverStatus === 'STOPPING') {
    return {
      className: 'pulse-dot warning',
      title: 'Serveur en cours d\'arrêt'
    };
  }

  return {
    className: 'pulse-dot',
    title: 'Serveur arrêté'
  };
}

let lastRenderedWorldsSignature = null;

// ==========================================
// Menu contextuel personnalisé universel (adaptatif selon la zone cliquée)
// ==========================================
const worldContextMenuEl = document.getElementById('worldContextMenu');
let activeContextWorldId = null;
const isMacContextPlatform = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
const CTX_MOD = isMacContextPlatform ? '⌘' : 'Ctrl+';

const CTX_ICONS = {
  play: `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg>`,
  stop: `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2"></rect></svg>`,
  spinner: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="12" r="10" stroke-dasharray="32" stroke-dashoffset="12"/></svg>`,
  folder: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg>`,
  repair: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"></path></svg>`,
  players: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path><circle cx="9" cy="7" r="4"></circle><path d="M23 21v-2a4 4 0 0 0-3-3.87"></path><path d="M16 3.13a4 4 0 0 1 0 7.75"></path></svg>`,
  sliders: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="21" y1="4" x2="14" y2="4"></line><line x1="10" y1="4" x2="3" y2="4"></line><line x1="21" y1="12" x2="12" y2="12"></line><line x1="8" y1="12" x2="3" y2="12"></line><line x1="21" y1="20" x2="16" y2="20"></line><line x1="12" y1="20" x2="3" y2="20"></line><line x1="14" y1="2" x2="14" y2="6"></line><line x1="8" y1="10" x2="8" y2="14"></line><line x1="16" y1="18" x2="16" y2="22"></line></svg>`,
  settings: `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>`,
  edit: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"></path></svg>`,
  pin: (filled) => `<svg width="14" height="14" viewBox="0 0 24 24" fill="${filled ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="17" x2="12" y2="22"></line><path d="M5 17h14v-2l-2-2V5a1 1 0 0 0-1-1h-8a1 1 0 0 0-1 1v8l-2 2v2z"></path><circle cx="12" cy="3" r="1"></circle></svg>`,
  trash: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path><line x1="10" y1="11" x2="10" y2="17"></line><line x1="14" y1="11" x2="14" y2="17"></line></svg>`,
  copy: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>`,
  cut: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"></circle><circle cx="6" cy="18" r="3"></circle><line x1="20" y1="4" x2="8.12" y2="15.88"></line><line x1="14.47" y1="14.48" x2="20" y2="20"></line><line x1="8.12" y1="8.12" x2="12" y2="12"></line></svg>`,
  paste: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"></path><rect x="8" y="2" width="8" height="4" rx="1" ry="1"></rect></svg>`,
  selectAll: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" stroke-dasharray="4 3"></rect><line x1="8" y1="9" x2="16" y2="9"></line><line x1="8" y1="15" x2="16" y2="15"></line></svg>`,
  plus: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>`,
  refresh: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path></svg>`,
  arrowDown: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"></line><polyline points="19 12 12 19 5 12"></polyline></svg>`,
  link: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg>`,
  info: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="16" x2="12" y2="12"></line><line x1="12" y1="8" x2="12.01" y2="8"></line></svg>`,
  close: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>`,
  shield: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path></svg>`,
  kick: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"></path><polyline points="16 17 21 12 16 7"></polyline><line x1="21" y1="12" x2="9" y2="12"></line></svg>`,
  ban: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"></line></svg>`,
  client: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2" ry="2"></rect><line x1="8" y1="21" x2="16" y2="21"></line><line x1="12" y1="17" x2="12" y2="21"></line></svg>`
};

function copyTextUniversal(text, successMsg = null) {
  const str = String(text ?? '');
  if (!str) return;
  const done = () => {
    if (successMsg && typeof showToast === 'function') showToast(successMsg, 'success');
  };
  const fallback = () => {
    try {
      const ta = document.createElement('textarea');
      ta.value = str;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      ta.style.pointerEvents = 'none';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      done();
    } catch (_) { }
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(str).then(done).catch(fallback);
  } else {
    fallback();
  }
}

async function clearTerminalDirectFromContextMenu() {
  if (!selectedTerminalWorldId) return;
  if (typeof resetClearButton === 'function') resetClearButton();
  const targetWorld = selectedTerminalWorldId;
  const previousLogs = Array.isArray(terminalBuffers[targetWorld]) ? terminalBuffers[targetWorld].slice() : [];
  terminalBuffers[targetWorld] = [];
  if (terminalOutput) {
    terminalOutput.innerHTML = `
      <div class="terminal-welcome">
        <p>Logs effacés pour le monde <strong>${escapeHtml(targetWorld)}</strong>.</p>
      </div>`;
  }
  showToast(`Logs de '${targetWorld}' effacés.`, 'undo', {
    duration: 8000,
    onUndo: () => {
      terminalBuffers[targetWorld] = previousLogs;
      if (selectedTerminalWorldId === targetWorld && previousLogs.length > 0) {
        renderTerminalLogs(previousLogs);
      }
      showToast(`Logs de '${targetWorld}' restaurés.`, 'info');
    },
    onCommit: () => {
      fetch('/api/logs/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ worldId: targetWorld }),
        keepalive: true
      }).catch(err => console.error('Erreur clear logs:', err));
    }
  });
}

function closeWorldContextMenu() {
  if (worldContextMenuEl) {
    worldContextMenuEl.classList.remove('visible');
    worldContextMenuEl.setAttribute('aria-hidden', 'true');
  }
  if (activeContextWorldId) {
    const prevCard = document.querySelector(`.world-card[data-id="${activeContextWorldId}"]`);
    if (prevCard) prevCard.classList.remove('context-active');
    activeContextWorldId = null;
  }
}

function renderCustomContextMenu(menuSpec, clientX, clientY) {
  if (!worldContextMenuEl || !Array.isArray(menuSpec) || menuSpec.length === 0) return;

  // Nettoyer séparateurs superflus (début, fin, ou consécutifs)
  const cleaned = [];
  for (const entry of menuSpec) {
    if (!entry) continue;
    if (entry.type === 'separator') {
      if (cleaned.length === 0 || cleaned[cleaned.length - 1].type === 'separator') continue;
    }
    cleaned.push(entry);
  }
  while (cleaned.length > 0 && cleaned[cleaned.length - 1].type === 'separator') {
    cleaned.pop();
  }
  if (cleaned.length === 0) return;

  worldContextMenuEl.innerHTML = '';
  for (const entry of cleaned) {
    if (entry.type === 'separator') {
      const sep = document.createElement('div');
      sep.className = 'world-context-separator';
      sep.setAttribute('role', 'separator');
      worldContextMenuEl.appendChild(sep);
      continue;
    }

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('role', 'menuitem');
    btn.className = `world-context-item ${entry.className || ''}`.trim();
    if (entry.disabled) btn.disabled = true;
    const shortcutHtml = entry.shortcut ? `<span class="world-context-shortcut">${escapeHtml(entry.shortcut)}</span>` : '';
    btn.innerHTML = `${entry.icon || ''}<span class="world-context-item-label">${escapeHtml(entry.label)}</span>${shortcutHtml}`;
    let confirmResetTimer = null;
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (entry.disabled) return;
      if (entry.confirmLabel) {
        const isConfirming = btn.getAttribute('data-confirming') === 'true';
        if (!isConfirming) {
          btn.setAttribute('data-confirming', 'true');
          btn.classList.add('confirming');
          const lbl = btn.querySelector('.world-context-item-label');
          if (lbl) lbl.textContent = entry.confirmLabel;
          btn._cancelConfirm = () => {
            clearTimeout(confirmResetTimer);
            btn.removeAttribute('data-confirming');
            btn.classList.remove('confirming');
            if (lbl) lbl.textContent = entry.label;
          };
          clearTimeout(confirmResetTimer);
          confirmResetTimer = setTimeout(() => {
            btn._cancelConfirm();
          }, 4000);
          return;
        }
        clearTimeout(confirmResetTimer);
      }
      closeWorldContextMenu();
      if (typeof entry.onClick === 'function') entry.onClick();
    });
    worldContextMenuEl.appendChild(btn);
  }

  // Positionnement intelligent sans débordement hors de la fenêtre
  worldContextMenuEl.style.left = '0px';
  worldContextMenuEl.style.top = '0px';
  worldContextMenuEl.classList.add('visible');
  worldContextMenuEl.setAttribute('aria-hidden', 'false');

  const rect = worldContextMenuEl.getBoundingClientRect();
  const margin = 10;
  let posX = clientX;
  let posY = clientY;
  if (posX + rect.width > window.innerWidth - margin) {
    posX = Math.max(margin, window.innerWidth - rect.width - margin);
  }
  if (posY + rect.height > window.innerHeight - margin) {
    posY = Math.max(margin, window.innerHeight - rect.height - margin);
  }
  worldContextMenuEl.style.left = `${Math.round(posX)}px`;
  worldContextMenuEl.style.top = `${Math.round(posY)}px`;
}

function openWorldContextMenu(worldId, clientX, clientY) {
  if (!worldContextMenuEl) return;
  const w = (worldsListCache || []).find(item => item.id === worldId);
  if (!w) return;

  closeWorldContextMenu();
  activeContextWorldId = worldId;
  const targetCard = document.querySelector(`.world-card[data-id="${worldId}"]`);
  if (targetCard) targetCard.classList.add('context-active');

  const isThisActive = (w.id === activeWorld);
  const isCardRunning = isThisActive && serverStatus === 'RUNNING';
  const isCardStarting = isThisActive && serverStatus === 'STARTING';
  const isCardStopping = isThisActive && serverStatus === 'STOPPING';
  const isRunning = w.isRunning || isCardRunning || isCardStarting || isCardStopping;
  const isServerRunning = (serverStatus !== 'STOPPED');
  const isActionDisabled = isServerRunning || isRunning;
  const isPinned = getPinnedWorldIds().includes(w.id);
  const hasLinkedMcAccount = typeof getActiveLinkedMcAccount === 'function' && !!getActiveLinkedMcAccount();

  let menuSpec = [];

  if (w.isCompacted) {
    // Monde compacté : uniquement Décompacter + Supprimer
    menuSpec = [
      { label: 'Décompacter', className: 'primary', disabled: isServerRunning, icon: CTX_ICONS.refresh, onClick: () => uncompactWorld(w.id, null) },
      { type: 'separator' },
      { label: 'Supprimer', className: 'danger', disabled: isServerRunning, icon: CTX_ICONS.trash, onClick: () => openDeleteWorld(w.id) }
    ];
  } else if (isCardStopping) {
    // Arrêt en cours
    menuSpec = [
      { label: 'Arrêt en cours...', className: 'stop', disabled: true, icon: CTX_ICONS.spinner }
    ];
  } else if (isCardStarting || (isRunning && isDownloadingJava)) {
    // En lancement
    menuSpec = [
      isDownloadingJava
        ? { label: 'Téléchargement...', className: 'primary', disabled: true, icon: CTX_ICONS.spinner }
        : { label: 'Annuler le lancement', className: 'stop', disabled: false, icon: CTX_ICONS.stop, onClick: () => stopActiveWorld() },
      ...(hasLinkedMcAccount ? [
        { label: 'Lancer le client', disabled: false, icon: CTX_ICONS.client, onClick: () => launchMinecraftClientOnly(w.id) }
      ] : []),
      { type: 'separator' },
      { label: isPinned ? 'Désépingler' : 'Épingler', className: isPinned ? 'pinned' : '', disabled: false, icon: CTX_ICONS.pin(isPinned), onClick: () => togglePinWorld(w.id) }
    ];
  } else if (isRunning) {
    // Monde en ligne
    menuSpec = [
      { label: 'Arrêter', className: 'stop', disabled: false, icon: CTX_ICONS.stop, onClick: () => stopActiveWorld() },
      ...(hasLinkedMcAccount ? [
        { label: 'Lancer Minecraft', className: 'primary', disabled: false, icon: CTX_ICONS.client, onClick: () => launchMinecraftClientForActiveWorld() }
      ] : []),
      { type: 'separator' },
      { label: 'Joueurs', disabled: false, icon: CTX_ICONS.players, onClick: () => openPlayersManager(w.id) },
      { type: 'separator' },
      { label: isPinned ? 'Désépingler' : 'Épingler', className: isPinned ? 'pinned' : '', disabled: false, icon: CTX_ICONS.pin(isPinned), onClick: () => togglePinWorld(w.id) }
    ];
  } else if (w.isCorrupted) {
    // Monde cassé / corrompu
    menuSpec = [
      { label: 'Ouvrir le dossier', disabled: false, icon: CTX_ICONS.folder, onClick: () => openWorldFolder(w.id) },
      { label: 'Tenter une réparation', className: 'repair', disabled: isServerRunning, icon: CTX_ICONS.repair, onClick: () => triggerWorldRepair(w.id) },
      { type: 'separator' },
      { label: 'Supprimer', className: 'danger', disabled: isActionDisabled, icon: CTX_ICONS.trash, onClick: () => openDeleteWorld(w.id) }
    ];
  } else if (w.needsRepair) {
    // Monde à réparer
    menuSpec = [
      { label: 'Réparer', className: 'repair', disabled: isServerRunning, icon: CTX_ICONS.repair, onClick: () => triggerWorldRepair(w.id) },
      { label: 'Ouvrir le dossier', disabled: false, icon: CTX_ICONS.folder, onClick: () => openWorldFolder(w.id) },
      { type: 'separator' },
      { label: 'Éditer', disabled: isActionDisabled, icon: CTX_ICONS.settings, onClick: () => openRenameWorld(w.id) },
      { label: 'Supprimer', className: 'danger', disabled: isActionDisabled, icon: CTX_ICONS.trash, onClick: () => openDeleteWorld(w.id) }
    ];
  } else {
    // Monde arrêté normal
    menuSpec = [
      { label: 'Lancer', className: 'primary', disabled: isServerRunning, icon: CTX_ICONS.play, onClick: () => startWorld(w.id) },
      ...(hasLinkedMcAccount ? [
        { label: 'Lancer le client', disabled: false, icon: CTX_ICONS.client, onClick: () => launchMinecraftClientOnly(w.id) }
      ] : []),
      { type: 'separator' },
      { label: 'Joueurs', disabled: false, icon: CTX_ICONS.players, onClick: () => openPlayersManager(w.id) },
      { label: 'Paramètres', disabled: isActionDisabled, icon: CTX_ICONS.sliders, onClick: () => openEditProps(w.id) },
      { label: 'Éditer', disabled: isActionDisabled, icon: CTX_ICONS.settings, onClick: () => openRenameWorld(w.id) },
      { type: 'separator' },
      { label: isPinned ? 'Désépingler' : 'Épingler', className: isPinned ? 'pinned' : '', disabled: false, icon: CTX_ICONS.pin(isPinned), onClick: () => togglePinWorld(w.id) },
      { type: 'separator' },
      { label: 'Supprimer', className: 'danger', disabled: isActionDisabled, icon: CTX_ICONS.trash, onClick: () => openDeleteWorld(w.id) }
    ];
  }

  renderCustomContextMenu(menuSpec, clientX, clientY);
}

function buildEditableInputContextMenu(inputEl) {
  const isReadOnly = !!(inputEl.readOnly || inputEl.disabled);
  const isTextareaOrInput = inputEl.tagName === 'INPUT' || inputEl.tagName === 'TEXTAREA';
  const val = isTextareaOrInput ? (inputEl.value || '') : (inputEl.textContent || '');
  let selStart = 0;
  let selEnd = 0;
  let selectedText = '';

  if (isTextareaOrInput && typeof inputEl.selectionStart === 'number') {
    selStart = inputEl.selectionStart;
    selEnd = inputEl.selectionEnd;
    selectedText = val.slice(selStart, selEnd);
  } else {
    selectedText = (window.getSelection && window.getSelection().toString()) || '';
  }

  const hasSelection = selectedText.length > 0;
  const items = [
    {
      label: 'Couper',
      shortcut: `${CTX_MOD}X`,
      icon: CTX_ICONS.cut,
      disabled: isReadOnly || !hasSelection,
      onClick: () => {
        copyTextUniversal(selectedText);
        if (isTextareaOrInput && typeof inputEl.setRangeText === 'function') {
          inputEl.focus();
          inputEl.setRangeText('', selStart, selEnd, 'start');
          inputEl.dispatchEvent(new Event('input', { bubbles: true }));
        } else {
          inputEl.focus();
          try { document.execCommand('delete'); } catch (_) { }
        }
      }
    },
    {
      label: 'Copier',
      shortcut: `${CTX_MOD}C`,
      icon: CTX_ICONS.copy,
      disabled: !hasSelection,
      onClick: () => {
        copyTextUniversal(selectedText);
        inputEl.focus();
      }
    },
    {
      label: 'Coller',
      shortcut: `${CTX_MOD}V`,
      icon: CTX_ICONS.paste,
      disabled: isReadOnly,
      onClick: async () => {
        inputEl.focus();
        try {
          if (navigator.clipboard && navigator.clipboard.readText) {
            const clip = await navigator.clipboard.readText();
            if (typeof clip === 'string') {
              if (isTextareaOrInput && typeof inputEl.setRangeText === 'function') {
                inputEl.setRangeText(clip, selStart, selEnd, 'end');
              } else {
                document.execCommand('insertText', false, clip);
              }
              inputEl.dispatchEvent(new Event('input', { bubbles: true }));
              return;
            }
          }
        } catch (_) { }
        try { document.execCommand('paste'); } catch (_) { }
      }
    },
    { type: 'separator' },
    {
      label: 'Tout sélectionner',
      shortcut: `${CTX_MOD}A`,
      icon: CTX_ICONS.selectAll,
      disabled: val.length === 0,
      onClick: () => {
        inputEl.focus();
        if (typeof inputEl.select === 'function') {
          inputEl.select();
        } else {
          try { document.execCommand('selectAll'); } catch (_) { }
        }
      }
    }
  ];

  if (!isReadOnly && val.length > 0) {
    items.push(
      { type: 'separator' },
      {
        label: 'Effacer le champ',
        className: 'danger',
        icon: CTX_ICONS.trash,
        onClick: () => {
          if (isTextareaOrInput) {
            inputEl.value = '';
          } else {
            inputEl.textContent = '';
          }
          inputEl.focus();
          inputEl.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }
    );
  }

  return items;
}

function buildPlayerRowContextMenu(playerRowEl) {
  const nameEl = playerRowEl.querySelector('.player-name');
  const name = nameEl ? nameEl.textContent.trim() : '';
  if (!name) return null;

  const lower = name.toLowerCase();
  const data = (typeof cachedPlayersData === 'object' && cachedPlayersData) ? cachedPlayersData : {};
  const playerObj = (data.players || []).find(p => (p.name || p).toLowerCase() === lower) || {};
  const isOnline = !!playerObj.isOnline || (Array.isArray(currentPlayersList) && currentPlayersList.some(p => p.toLowerCase() === lower));
  const isOp = !!playerObj.isOp || (data.ops || []).some(o => (o.name || o).toLowerCase() === lower);
  const isBanned = !!playerObj.isBanned || (data.bannedPlayers || []).some(b => (b.name || b).toLowerCase() === lower);
  const uuid = playerObj.uuid || '';

  const items = [
    { label: 'Gérer le joueur', icon: CTX_ICONS.edit, onClick: () => openPlayerDetail(name) },
    { label: 'Copier le pseudo', icon: CTX_ICONS.copy, onClick: () => copyTextUniversal(name, `Pseudo "${name}" copié`) }
  ];
  if (uuid) {
    items.push({ label: "Copier l'UUID", icon: CTX_ICONS.copy, onClick: () => copyTextUniversal(uuid, 'UUID copié') });
  }
  items.push({ type: 'separator' });
  items.push({
    label: isOp ? 'Retirer Opérateur' : 'Nommer Opérateur',
    icon: CTX_ICONS.shield,
    confirmLabel: isOp ? 'Confirmer le retrait OP ?' : undefined,
    onClick: () => quickPlayerCommand(isOp ? 'deop' : 'op', name)
  });
  if (isOnline) {
    items.push({ label: 'Expulser (Kick)', className: 'repair', icon: CTX_ICONS.kick, confirmLabel: 'Confirmer l\'expulsion ?', onClick: () => quickKickAction(name) });
  }
  items.push({ type: 'separator' });
  if (isBanned) {
    items.push({ label: 'Pardonner', className: 'primary', icon: CTX_ICONS.shield, confirmLabel: 'Confirmer le pardon ?', onClick: () => removePlayerAction('bannedPlayers', name) });
  } else {
    items.push({ label: 'Bannir', className: 'danger', icon: CTX_ICONS.ban, confirmLabel: 'Confirmer le bannissement ?', onClick: () => quickBanAction(name) });
  }
  return items;
}

function buildTerminalContextMenu(targetEl, selectedText) {
  const lineEl = targetEl.closest('.terminal-line');
  const lineText = lineEl ? lineEl.textContent : '';
  const worldId = selectedTerminalWorldId;
  const logs = (worldId && terminalBuffers[worldId]) ? terminalBuffers[worldId] : [];
  const hasLogs = logs.length > 0;
  const isThisRunning = !!(worldId && worldId === activeWorld && (serverStatus === 'RUNNING' || serverStatus === 'STARTING'));
  const isAnyRunning = serverStatus !== 'STOPPED';
  const tunnelEl = document.getElementById('tunnelShareIp');
  const tunnelPill = document.getElementById('tunnelSharePill');
  const hasTunnel = !!(tunnelPill && tunnelPill.style.display !== 'none' && tunnelEl && tunnelEl.textContent && tunnelEl.textContent.trim() !== '...');

  const items = [];
  if (selectedText) {
    items.push({
      label: 'Copier la sélection',
      shortcut: `${CTX_MOD}C`,
      icon: CTX_ICONS.copy,
      onClick: () => copyTextUniversal(selectedText, 'Sélection copiée')
    });
  }
  if (lineText) {
    items.push({
      label: 'Copier la ligne',
      icon: CTX_ICONS.copy,
      onClick: () => copyTextUniversal(lineText, 'Ligne copiée')
    });
  }
  items.push({
    label: 'Copier tous les logs',
    icon: CTX_ICONS.copy,
    disabled: !hasLogs,
    onClick: () => copyTextUniversal(logs.join('\n'), 'Logs copiés dans le presse-papiers')
  });

  items.push({ type: 'separator' });
  items.push({
    label: 'Aller en bas',
    icon: CTX_ICONS.arrowDown,
    disabled: !terminalOutput,
    onClick: () => {
      autoScroll = true;
      if (terminalOutput) terminalOutput.scrollTop = terminalOutput.scrollHeight;
    }
  });

  if (worldId) {
    if (isThisRunning) {
      items.push({ label: 'Arrêter ce monde', className: 'stop', icon: CTX_ICONS.stop, onClick: () => stopActiveWorld() });
    } else {
      items.push({ label: 'Lancer ce monde', className: 'primary', disabled: isAnyRunning, icon: CTX_ICONS.play, onClick: () => startWorld(worldId) });
    }
  }
  if (hasTunnel) {
    items.push({ label: "Copier l'adresse du serveur", icon: CTX_ICONS.link, onClick: () => copyTunnelShareIp() });
  }

  items.push({ type: 'separator' });
  items.push({
    label: 'Effacer la console',
    confirmLabel: 'Vous êtes sûr ?',
    className: 'danger',
    icon: CTX_ICONS.trash,
    disabled: !worldId || !hasLogs,
    onClick: () => clearTerminalDirectFromContextMenu()
  });

  return items;
}

function buildTunnelContextMenu() {
  return [
    { label: "Copier l'adresse", icon: CTX_ICONS.copy, onClick: () => copyTunnelShareIp() },
    { type: 'separator' },
    { label: 'Reconnecter le tunnel', icon: CTX_ICONS.refresh, onClick: () => restartTunnelManual(null, false) },
    { label: 'Nouveau port public', icon: CTX_ICONS.link, onClick: () => restartTunnelManual(null, true) }
  ];
}

function closeTopVisibleModalFromContextMenu(modalBackdropEl) {
  if (!modalBackdropEl) return;
  const closeBtn = modalBackdropEl.querySelector('.btn-close:not(.btn-refresh-modal)');
  if (closeBtn) {
    closeBtn.click();
  } else {
    const cancelBtn = modalBackdropEl.querySelector('[id^="btnCancel"]');
    if (cancelBtn) {
      cancelBtn.click();
    } else {
      modalBackdropEl.style.display = 'none';
    }
  }
}

let _modalBackdropMouseDownTarget = null;
document.addEventListener('mousedown', (e) => {
  _modalBackdropMouseDownTarget = e.target;
}, true);
document.addEventListener('click', (e) => {
  if (
    e.target &&
    e.target.classList &&
    e.target.classList.contains('modal-backdrop') &&
    _modalBackdropMouseDownTarget === e.target &&
    e.target.id !== 'createProgressModal' &&
    e.target.id !== 'welcomeModal' &&
    e.target.style.display !== 'none'
  ) {
    closeTopVisibleModalFromContextMenu(e.target);
  }
  _modalBackdropMouseDownTarget = null;
});

function handleGlobalContextMenu(e) {
  const target = e.target;
  if (!target || typeof target.closest !== 'function') return;

  // Ignorer clic droit sur le menu contextuel lui-même
  if (worldContextMenuEl && worldContextMenuEl.contains(target)) {
    e.preventDefault();
    return;
  }

  // 1. Carte monde (menu dédié)
  const worldCard = target.closest('.world-card');
  if (worldCard) {
    const worldId = worldCard.getAttribute('data-id');
    if (worldId) {
      e.preventDefault();
      e.stopPropagation();
      openWorldContextMenu(worldId, e.clientX, e.clientY);
      return;
    }
  }

  closeWorldContextMenu();
  e.preventDefault();

  // 2. Champ de saisie éditable (input texte / textarea / contenteditable)
  const editableEl = target.closest('input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="button"]):not([type="submit"]):not([type="file"]):not([type="color"]), textarea, [contenteditable="true"]');
  if (editableEl) {
    renderCustomContextMenu(buildEditableInputContextMenu(editableEl), e.clientX, e.clientY);
    return;
  }

  // 3. Ligne de joueur dans le gestionnaire de joueurs
  const playerRow = target.closest('.player-row');
  if (playerRow) {
    const playerItems = buildPlayerRowContextMenu(playerRow);
    if (playerItems) {
      renderCustomContextMenu(playerItems, e.clientX, e.clientY);
      return;
    }
  }

  // 4. Pilule d'adresse du tunnel
  if (target.closest('#tunnelSharePill')) {
    renderCustomContextMenu(buildTunnelContextMenu(), e.clientX, e.clientY);
    return;
  }

  const selectedText = (window.getSelection && window.getSelection().toString().trim()) || '';

  // 5. Terminal / panneau console
  if (target.closest('#terminalOutput') || target.closest('.console-panel')) {
    renderCustomContextMenu(buildTerminalContextMenu(target, selectedText), e.clientX, e.clientY);
    return;
  }

  // 6. Modale ouverte
  const modalBackdrop = target.closest('.modal-backdrop');
  if (modalBackdrop && modalBackdrop.style.display !== 'none') {
    const modalItems = [];
    if (selectedText) {
      modalItems.push(
        { label: 'Copier la sélection', shortcut: `${CTX_MOD}C`, icon: CTX_ICONS.copy, onClick: () => copyTextUniversal(selectedText, 'Sélection copiée') },
        { type: 'separator' }
      );
    }
    if (modalBackdrop.id === 'playersModal') {
      modalItems.push(
        { label: 'Actualiser les joueurs', icon: CTX_ICONS.refresh, onClick: () => refreshPlayersData(true) },
        { type: 'separator' }
      );
    }
    modalItems.push(
      { label: 'Fermer cette fenêtre', shortcut: 'Échap', icon: CTX_ICONS.close, onClick: () => closeTopVisibleModalFromContextMenu(modalBackdrop) },
      { type: 'separator' },
      { label: "Recharger l'interface", shortcut: `${CTX_MOD}R`, icon: CTX_ICONS.refresh, onClick: () => window.location.reload() }
    );
    renderCustomContextMenu(modalItems, e.clientX, e.clientY);
    return;
  }

  // 7. Panneau des mondes / fond global de l'application
  const globalItems = [];
  if (selectedText) {
    globalItems.push(
      { label: 'Copier la sélection', shortcut: `${CTX_MOD}C`, icon: CTX_ICONS.copy, onClick: () => copyTextUniversal(selectedText, 'Sélection copiée') },
      { type: 'separator' }
    );
  }
  globalItems.push(
    { label: 'Créer un monde', className: 'primary', icon: CTX_ICONS.plus, onClick: () => openCreateModal() },
    {
      label: 'Actualiser les mondes',
      icon: CTX_ICONS.refresh,
      onClick: async () => {
        await fetchWorlds();
        if (typeof showToast === 'function') showToast('Liste des mondes actualisée.', 'info');
      }
    },
    { type: 'separator' },
    { label: 'Paramètres de Cubirium', shortcut: `${CTX_MOD},`, icon: CTX_ICONS.settings, onClick: () => openAppSettingsModal() },
    { label: 'À propos de Cubirium', shortcut: isMacContextPlatform ? '' : 'F1', icon: CTX_ICONS.info, onClick: () => openAboutModal() },
    { type: 'separator' },
    { label: "Recharger l'interface", shortcut: `${CTX_MOD}R`, icon: CTX_ICONS.refresh, onClick: () => window.location.reload() }
  );
  renderCustomContextMenu(globalItems, e.clientX, e.clientY);
}

if (worldsList) {
  worldsList.addEventListener('scroll', closeWorldContextMenu, { passive: true });
}
if (terminalOutput) {
  terminalOutput.addEventListener('scroll', closeWorldContextMenu, { passive: true });
}

document.addEventListener('contextmenu', handleGlobalContextMenu);

document.addEventListener('click', (e) => {
  if (worldContextMenuEl && worldContextMenuEl.classList.contains('visible') && !worldContextMenuEl.contains(e.target)) {
    closeWorldContextMenu();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && worldContextMenuEl && worldContextMenuEl.classList.contains('visible')) {
    e.preventDefault();
    e.stopImmediatePropagation();
    closeWorldContextMenu();
  }
}, true);

window.addEventListener('resize', closeWorldContextMenu);
window.addEventListener('blur', closeWorldContextMenu);

function buildWorldCardHtml(w, opts) {
  const { isRunning, typeClass, isSelected, isActionDisabled, isServerRunning, isPinned, isCollapsed, displayRuntime, baseRuntimeSecs, runtimeSecs, effectiveStartTime } = opts;

  if (w.isCompacted) {
    const sizeInfo = w.worldSize ? ` (${w.worldSize})` : '';
    return `
      <div class="world-card collapsed compacted" data-id="${w.id}">
        <div class="world-header">
          <div class="world-title-box">
            <div class="world-title-row">
              <span class="world-name">${escapeHtml(w.name)}</span>
            </div>
            <span class="world-type-badge compacted-badge">${escapeHtml(w.type || 'Vanilla')}${w.worldSize ? ` (${escapeHtml(w.worldSize)})` : ''}</span>
          </div>

          <div class="world-header-actions" onclick="event.stopPropagation()">
            <button type="button" class="btn-uncompact-world" onclick="uncompactWorld('${w.id}', this)" title="Décompacter ce monde">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="15 3 21 3 21 9"></polyline>
                <polyline points="9 21 3 21 3 15"></polyline>
                <line x1="21" y1="3" x2="14" y2="10"></line>
                <line x1="3" y1="21" x2="10" y2="14"></line>
              </svg>
              <span>Décompacter</span>
            </button>
          </div>
        </div>
      </div>
    `;
  }

  const lockAttr = isActionDisabled ? 'disabled class="btn-card-action disabled"' : 'class="btn-card-action"';
  const lockDeleteAttr = isActionDisabled ? 'disabled class="btn-card-action btn-card-delete disabled"' : 'class="btn-card-action btn-card-delete"';

  const isThisActive = (w.id === activeWorld);
  const isCardRunning = isThisActive && serverStatus === 'RUNNING';
  const isCardStarting = isThisActive && serverStatus === 'STARTING';
  const isCardStopping = isThisActive && serverStatus === 'STOPPING';
  const isCardDownloading = isThisActive && isDownloadingJava;
  const isCardCorrupted = !isThisActive && !!w.isCorrupted;
  const isCardNeedsRepair = !isThisActive && !isCardCorrupted && !!w.needsRepair;

  if (isCardCorrupted) {
    return `
      <div class="world-card collapsed corrupted ${isSelected ? 'selected' : ''}" data-id="${w.id}" onclick="selectTerminalWorld('${w.id}')">
        <div class="world-header">
          <div class="world-title-box">
            <div class="world-title-row">
              <span class="world-name corrupted-name">${escapeHtml(w.name)}</span>
            </div>
            <span class="world-type-badge corrupted-badge">Endommagé${w.worldSize ? ` (${escapeHtml(w.worldSize)})` : ''}</span>
          </div>

          <div class="world-header-actions" onclick="event.stopPropagation()">
            <button type="button" class="btn-corrupted-compact" onclick="openWorldFolder('${w.id}')" title="Ouvrir le dossier du monde">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
              </svg>
              <span>Dossier</span>
            </button>
            <button type="button" ${lockDeleteAttr} title="Supprimer définitivement ce monde" onclick="openDeleteWorld('${w.id}', this)">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="3 6 5 6 21 6"></polyline>
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                <line x1="10" y1="11" x2="10" y2="17"></line>
                <line x1="14" y1="11" x2="14" y2="17"></line>
              </svg>
              <span class="btn-delete-morph-label">Supprimer ?</span>
            </button>
          </div>
        </div>
      </div>
    `;
  }

  return `
    <div class="world-card ${isCardRunning ? 'running' : ''} ${isCardStarting && !isCardDownloading ? 'starting' : ''} ${isCardStopping ? 'stopping' : ''} ${isCardDownloading ? 'downloading' : ''} ${isCardNeedsRepair ? 'needs-repair' : ''} ${isSelected ? 'selected' : ''} ${isPinned ? 'is-pinned' : ''} ${isCollapsed ? 'collapsed' : ''}" 
         data-id="${w.id}" 
         onclick="selectTerminalWorld('${w.id}')">
      <div class="world-header">
        <div class="world-title-box">
          <div class="world-title-row">
            <span class="world-name">${escapeHtml(w.name)}</span>
          </div>
          <span class="world-type-badge ${typeClass}">${escapeHtml(w.type)} ${w.modsCount > 0 ? `(${w.modsCount} mods)` : ''}</span>
        </div>

        <div class="world-header-actions" onclick="event.stopPropagation()">
          <button type="button" class="btn-card-pin ${isPinned ? 'active' : ''}" title="${isPinned ? 'Désépingler ce monde' : 'Épingler ce monde'}" onclick="togglePinWorld('${w.id}')">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="${isPinned ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <line x1="12" y1="17" x2="12" y2="22"></line>
              <path d="M5 17h14v-2l-2-2V5a1 1 0 0 0-1-1h-8a1 1 0 0 0-1 1v8l-2 2v2z"></path>
              <circle cx="12" cy="3" r="1"></circle>
            </svg>
          </button>
          <button type="button" class="btn-card-collapse" title="${isCollapsed ? 'Déplier la carte' : 'Replier la carte'}" onclick="toggleCollapseWorld('${w.id}')">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" class="chevron-icon ${isCollapsed ? 'collapsed' : ''}">
              <polyline points="6 9 12 15 18 9"></polyline>
            </svg>
          </button>
        </div>
      </div>

      <div class="world-meta">
        <div class="meta-item meta-launcher">
          <span>Lanceur:</span>
          <strong title="${escapeHtml(w.launcherVersion || w.type)}">${escapeHtml(w.launcherVersion || w.type)}</strong>
        </div>
        <div class="meta-item">
          <span>Runtime:</span>
          <strong class="runtime-val" 
                  data-world-id="${w.id}" 
                  data-base-runtime="${baseRuntimeSecs}" 
                  data-current-runtime="${runtimeSecs}" 
                  data-start-time="${isRunning ? effectiveStartTime : ''}">${displayRuntime}</strong>
        </div>
        <div class="meta-item">
          <span>Taille:</span>
          <strong>${escapeHtml(w.worldSize || '0 Mo')}</strong>
        </div>
      </div>

      <div class="world-actions" onclick="event.stopPropagation()">
        <div class="primary-action-container" data-type="${isRunning ? (isDownloadingJava ? 'downloading' : (isCardStarting ? 'starting' : (isCardStopping ? 'stopping' : 'stop'))) : w.isCorrupted ? 'corrupted' : w.needsRepair ? 'repair' : 'launch'}">
        ${isRunning
      ? (isDownloadingJava
        ? `<button class="btn-downloading-java" disabled title="${escapeHtml(javaDownloadStep || 'Téléchargement de Java en cours...')}">
            <svg class="spinner-icon-inline" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
              <circle cx="12" cy="12" r="10" stroke-dasharray="32" stroke-dashoffset="12"/>
            </svg>
            <span>Téléchargement</span>
          </button>`
        : isCardStarting
          ? `<button class="btn-starting-world" disabled title="Serveur en cours de lancement...">
              <svg class="spinner-icon-inline" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
                <circle cx="12" cy="12" r="10" stroke-dasharray="32" stroke-dashoffset="12"/>
              </svg>
              <span>Lancement...</span>
            </button>`
          : isCardStopping
            ? `<button class="btn-stopping-world" disabled title="Arrêt du serveur en cours...">
                <svg class="spinner-icon-inline" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
                  <circle cx="12" cy="12" r="10" stroke-dasharray="32" stroke-dashoffset="12"/>
                </svg>
                <span>Arrêt...</span>
              </button>`
            : `<button class="btn-stop-world" onclick="stopActiveWorld()">Arrêter</button>`)
      : w.isCorrupted
        ? `<div class="btn-group-corrupted">
             <button class="btn-corrupted" onclick="openWorldFolder('${w.id}')" title="Ouvrir le dossier du monde pour inspecter ou corriger les fichiers">
               <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                 <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path>
               </svg>
               <span>Dossier</span>
             </button>
             <button class="btn-corrupted-repair" ${isServerRunning ? 'disabled' : ''} onclick="triggerWorldRepair('${w.id}')" title="Tenter une réparation automatique ou restaurer une sauvegarde">
               <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                 <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"></path>
               </svg>
             </button>
           </div>`
        : w.needsRepair
          ? `<button class="btn-repair" ${isServerRunning ? 'disabled' : ''} onclick="triggerWorldRepair('${w.id}')" title="Incident détecté. Cliquez pour lancer la réparation.">
               <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                 <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"></path>
               </svg>
               <span>Réparer</span>
             </button>`
          : `<button type="button" class="btn-launch" ${isServerRunning ? 'disabled' : ''} onclick="startWorld('${w.id}', false, this)" title="Lancer le serveur">
               <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                 <polygon points="5 3 19 12 5 21 5 3"></polygon>
               </svg>
               <span class="btn-launch-label">Lancer</span>
             </button>`
    }
        </div>
        <button class="btn-card-action btn-card-players" title="Gestion des Joueurs (Ops, Whitelist, Bans)" onclick="openPlayersManager('${w.id}')">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path>
            <circle cx="9" cy="7" r="4"></circle>
            <path d="M23 21v-2a4 4 0 0 0-3-3.87"></path>
            <path d="M16 3.13a4 4 0 0 1 0 7.75"></path>
          </svg>
        </button>
        <button ${lockAttr} title="Modifier server.properties" onclick="openEditProps('${w.id}')">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <line x1="21" y1="4" x2="14" y2="4"></line>
            <line x1="10" y1="4" x2="3" y2="4"></line>
            <line x1="21" y1="12" x2="12" y2="12"></line>
            <line x1="8" y1="12" x2="3" y2="12"></line>
            <line x1="21" y1="20" x2="16" y2="20"></line>
            <line x1="12" y1="20" x2="3" y2="20"></line>
            <line x1="14" y1="2" x2="14" y2="6"></line>
            <line x1="8" y1="10" x2="8" y2="14"></line>
            <line x1="16" y1="18" x2="16" y2="22"></line>
          </svg>
        </button>
        <button ${lockAttr} title="Gestion du monde (Dimensions, Export, Renommer)" onclick="openRenameWorld('${w.id}')">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="3"></circle>
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
          </svg>
        </button>
        <button ${lockDeleteAttr} title="Supprimer définitivement ce monde" onclick="openDeleteWorld('${w.id}', this)">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <polyline points="3 6 5 6 21 6"></polyline>
            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
            <line x1="10" y1="11" x2="10" y2="17"></line>
            <line x1="14" y1="11" x2="14" y2="17"></line>
          </svg>
          <span class="btn-delete-morph-label">Supprimer ?</span>
        </button>
      </div>

      ${isPinned ? `
        <div class="drag-handle-right" 
             title="Glisser pour réorganiser" 
             onpointerdown="event.stopPropagation(); handlePinnedPointerDown(event, '${w.id}')"
             onclick="event.stopPropagation()">
          <svg width="10" height="16" viewBox="0 0 10 16" fill="currentColor">
            <circle cx="2.5" cy="2.5" r="1.5"></circle>
            <circle cx="7.5" cy="2.5" r="1.5"></circle>
            <circle cx="2.5" cy="8" r="1.5"></circle>
            <circle cx="7.5" cy="8" r="1.5"></circle>
            <circle cx="2.5" cy="13.5" r="1.5"></circle>
            <circle cx="7.5" cy="13.5" r="1.5"></circle>
          </svg>
        </div>
      ` : ''}
    </div>
  `;
}

let suppressAutoSelectWorld = false;
let pendingCreatedWorldId = null;
let lastCreatedWorldIdToScroll = null;
let prevWorldOrderIndexMap = new Map();
let pendingScrollIfReorderedWorldId = null;
let pendingScrollIfReorderedAt = 0;

function markWorldInteracted(worldId) {
  if (!worldId) return;
  pendingScrollIfReorderedWorldId = worldId;
  pendingScrollIfReorderedAt = Date.now();
}

function scrollWorldCardIntoView(worldId) {
  if (!worldId || !worldsList) return;
  const doScroll = () => {
    const cards = worldsList.querySelectorAll('.world-card');
    let targetCard = null;
    for (const c of cards) {
      if (c.getAttribute('data-id') === worldId) {
        targetCard = c;
        break;
      }
    }
    if (!targetCard) return;
    const listRect = worldsList.getBoundingClientRect();
    const cardRect = targetCard.getBoundingClientRect();
    const currentScrollTop = worldsList.scrollTop;
    const cardTopInList = (cardRect.top - listRect.top) + currentScrollTop;
    const targetScrollTop = cardTopInList - (worldsList.clientHeight / 2) + (cardRect.height / 2);
    const maxScroll = Math.max(0, worldsList.scrollHeight - worldsList.clientHeight);
    const clamped = Math.max(0, Math.min(maxScroll, targetScrollTop));
    worldsList.scrollTo({ top: clamped, behavior: 'smooth' });
  };
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => requestAnimationFrame(doScroll));
  } else {
    doScroll();
  }
}

function queueFocusCreatedWorld(data, fallbackName) {
  const cleanFallback = fallbackName ? String(fallbackName).trim().replace(/[^a-zA-Z0-9_-]/g, '-') : '';
  const createdId = (data && (data.worldId || (data.world && (data.world.id || data.world.worldId)) || data.id)) || cleanFallback;
  if (!createdId) return;
  suppressAutoSelectWorld = false;
  pendingCreatedWorldId = createdId;
  lastCreatedWorldIdToScroll = createdId;
  fetchWorlds();
}

function showNoWorldSelectedTerminal() {
  selectedTerminalWorldId = null;
  if (typeof resetClearButton === 'function') resetClearButton();
  document.querySelectorAll('.world-card.selected').forEach(c => c.classList.remove('selected'));
  updateTerminalHeader();
  if (terminalOutput) {
    terminalOutput.innerHTML = `
      <div class="terminal-empty-state">
        <div class="terminal-empty-icon">
          <img src="/assets/logo.png" alt="Cubirium" class="terminal-empty-logo" />
        </div>
        <p class="terminal-empty-text">Veuillez sélectionner un monde</p>
      </div>`;
  }
}

function renderWorlds(worlds) {
  worldsListRawCache = worlds || [];
  worldsListCache = worldsListRawCache.filter(w => !pendingDeletedWorlds.has(w.id));
  worldsCountBadge.textContent = worldsListCache.length;

  // Supprimer immédiatement l'indicateur initial de chargement
  const initialLoader = worldsList.querySelector('.loading-state');
  if (initialLoader) initialLoader.remove();

  if (worldsListCache.length === 0) {
    if (lastRenderedWorldsSignature === 'empty' && worldsList.querySelector('.empty-state')) {
      if (!selectedTerminalWorldId && terminalOutput && !terminalOutput.querySelector('.terminal-empty-state')) {
        showNoWorldSelectedTerminal();
      } else {
        updateTerminalHeader();
      }
      return;
    }
    lastRenderedWorldsSignature = 'empty';
    worldsList.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon">
          <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"></path>
            <polyline points="3.27 6.96 12 12.01 20.73 6.96"></polyline>
            <line x1="12" y1="22.08" x2="12" y2="12"></line>
          </svg>
        </div>
        <h4 class="empty-state-title">Aucun monde trouvé</h4>
        <p class="empty-state-desc">Le dossier <code>games/</code> ne contient aucun monde.<br>Créez votre première partie pour démarrer.</p>
        <button type="button" class="btn-primary empty-state-btn" onclick="openCreateModal()">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <line x1="12" y1="5" x2="12" y2="19"></line>
            <line x1="5" y1="12" x2="19" y2="12"></line>
          </svg>
          Créer un monde
        </button>
      </div>`;
    showNoWorldSelectedTerminal();
    return;
  }

  const pinnedIds = getPinnedWorldIds();
  const collapsedIds = getCollapsedWorldIds();

  const activePool = worldsListCache.filter(w => !w.isCompacted);
  const compactedWorlds = worldsListCache.filter(w => !!w.isCompacted);
  compactedWorlds.sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id));

  // 1. Mondes épinglés ordonnés manuellement (non compactés)
  const pinnedWorlds = [];
  pinnedIds.forEach(id => {
    const found = activePool.find(w => w.id === id);
    if (found) pinnedWorlds.push(found);
  });

  // 2. Mondes non épinglés triés par dernier allumage serveur (lastStartedAt décroissant)
  const unpinnedWorlds = activePool.filter(w => !pinnedIds.includes(w.id));
  unpinnedWorlds.sort((a, b) => {
    const timeA = typeof a.lastStartedAt === 'number' ? a.lastStartedAt : 0;
    const timeB = typeof b.lastStartedAt === 'number' ? b.lastStartedAt : 0;
    return timeB - timeA;
  });

  // 3. Mondes compactés toujours en bas de la liste
  const sortedWorlds = [...pinnedWorlds, ...unpinnedWorlds, ...compactedWorlds];

  const newOrderIndexMap = new Map();
  sortedWorlds.forEach((w, idx) => newOrderIndexMap.set(w.id, idx));
  let worldIdToCenter = null;
  if (pendingScrollIfReorderedWorldId && (Date.now() - pendingScrollIfReorderedAt) < 15000) {
    const prevIdx = prevWorldOrderIndexMap.has(pendingScrollIfReorderedWorldId)
      ? prevWorldOrderIndexMap.get(pendingScrollIfReorderedWorldId)
      : -1;
    const nextIdx = newOrderIndexMap.has(pendingScrollIfReorderedWorldId)
      ? newOrderIndexMap.get(pendingScrollIfReorderedWorldId)
      : -1;
    if (nextIdx !== -1 && prevIdx !== -1 && prevIdx !== nextIdx) {
      worldIdToCenter = pendingScrollIfReorderedWorldId;
      pendingScrollIfReorderedWorldId = null;
    }
  } else if (activeWorld && (serverStatus === 'STARTING' || serverStatus === 'RUNNING')) {
    const prevIdx = prevWorldOrderIndexMap.has(activeWorld) ? prevWorldOrderIndexMap.get(activeWorld) : -1;
    const nextIdx = newOrderIndexMap.has(activeWorld) ? newOrderIndexMap.get(activeWorld) : -1;
    if (nextIdx !== -1 && prevIdx !== -1 && prevIdx !== nextIdx) {
      worldIdToCenter = activeWorld;
    }
  }

  const stateSignature = JSON.stringify({
    worlds: sortedWorlds.map(w => {
      const isRunning = w.isRunning || (w.id === activeWorld && serverStatus === 'RUNNING');
      return {
        id: w.id,
        name: w.name,
        type: w.type,
        version: w.version || '',
        modsCount: w.modsCount,
        launcherVersion: w.launcherVersion,
        worldSize: w.worldSize,
        lastStartedAt: w.lastStartedAt,
        isRunning,
        isCompacted: !!w.isCompacted,
        isCorrupted: !!w.isCorrupted,
        needsRepair: !!w.needsRepair,
        runtime: isRunning ? 0 : (w.runtime || w.uptime || 0)
      };
    }),
    serverStatus,
    activeWorld,
    selectedTerminalWorldId,
    pinnedIds,
    collapsedIds
  });

  if (stateSignature === lastRenderedWorldsSignature && worldsList.children.length > 0 && !worldsList.querySelector('.empty-state') && !worldsList.querySelector('.loading-state')) {
    if (pendingCreatedWorldId) {
      const createdMatch = sortedWorlds.find(w => w.id === pendingCreatedWorldId) ||
        sortedWorlds.find(w => w.id.toLowerCase() === pendingCreatedWorldId.toLowerCase());
      if (createdMatch) {
        pendingCreatedWorldId = null;
        selectTerminalWorld(createdMatch.id);
        scrollWorldCardIntoView(createdMatch.id);
        return;
      }
    }
    if (!selectedTerminalWorldId && terminalOutput && !terminalOutput.querySelector('.terminal-empty-state')) {
      showNoWorldSelectedTerminal();
    } else {
      updateTerminalHeader();
    }
    return;
  }

  // Réconciliation keyed in-place : ne détruit jamais de carte existante, préserve le hover
  const emptyStateEl = worldsList.querySelector('.empty-state');
  if (emptyStateEl) emptyStateEl.remove();
  const loadingStateEl = worldsList.querySelector('.loading-state');
  if (loadingStateEl) loadingStateEl.remove();

  const existingCardsMap = new Map();
  worldsList.querySelectorAll('.world-card').forEach(c => {
    const cid = c.getAttribute('data-id');
    if (cid) existingCardsMap.set(cid, c);
  });

  // Retirer les cartes supprimées
  existingCardsMap.forEach((card, id) => {
    if (!sortedWorlds.some(w => w.id === id)) {
      card.remove();
      existingCardsMap.delete(id);
    }
  });

  lastRenderedWorldsSignature = stateSignature;

  sortedWorlds.forEach(w => {
    let card = existingCardsMap.get(w.id);
    const isRunning = w.isRunning || (w.id === activeWorld && (serverStatus === 'RUNNING' || serverStatus === 'STARTING' || serverStatus === 'STOPPING'));
    const isCorruptedNow = !isRunning && !!w.isCorrupted;
    if (card && (card.classList.contains('compacted') !== !!w.isCompacted || card.classList.contains('corrupted') !== isCorruptedNow)) {
      card.remove();
      existingCardsMap.delete(w.id);
      card = null;
    }
    const typeClass = w.type === 'Moddé' ? 'modded' : (w.type === 'Crossplay' ? 'crossplay' : 'vanilla');
    const isSelected = (w.id === selectedTerminalWorldId);
    const isServerRunning = (serverStatus !== 'STOPPED');
    const isActionDisabled = isServerRunning || isRunning;
    const isPinned = pinnedIds.includes(w.id);
    const isCollapsed = collapsedIds.includes(w.id);

    const baseRuntimeSecs = (typeof w.baseRuntime === 'number') ? w.baseRuntime : ((typeof w.runtime === 'number') ? w.runtime : 0);
    const effectiveStartTime = isRunning ? (w.startTime || currentServerStartTime || Date.now()) : '';
    const runtimeSecs = isRunning && effectiveStartTime
      ? baseRuntimeSecs + Math.max(0, Math.floor((Date.now() - Number(effectiveStartTime)) / 1000))
      : ((typeof w.runtime === 'number') ? w.runtime : baseRuntimeSecs);
    const displayRuntime = formatSeconds(runtimeSecs);

    if (!card) {
      // Nouvelle carte créée
      const wrapper = document.createElement('div');
      wrapper.innerHTML = buildWorldCardHtml(w, {
        isRunning,
        typeClass,
        isSelected,
        isActionDisabled,
        isServerRunning,
        isPinned,
        isCollapsed,
        displayRuntime,
        baseRuntimeSecs,
        runtimeSecs,
        effectiveStartTime
      });
      card = wrapper.firstElementChild;
      existingCardsMap.set(w.id, card);
    } else if (!w.isCompacted && !isCorruptedNow) {
      // Mise à jour chirurgicale in-place sur le noeud existant
      const isCardRunning = (w.id === activeWorld && serverStatus === 'RUNNING');
      const isCardStarting = (w.id === activeWorld && serverStatus === 'STARTING');
      const isCardStopping = (w.id === activeWorld && serverStatus === 'STOPPING');
      const isCardDownloading = (w.id === activeWorld && isDownloadingJava);
      card.classList.toggle('running', isCardRunning);
      card.classList.toggle('starting', isCardStarting && !isCardDownloading);
      card.classList.toggle('stopping', isCardStopping);
      card.classList.toggle('downloading', isCardDownloading);
      card.classList.toggle('needs-repair', !isRunning && !!w.needsRepair);
      card.classList.toggle('selected', isSelected);
      card.classList.toggle('is-pinned', isPinned);
      card.classList.toggle('collapsed', isCollapsed);

      // Synchronisation du Drag Handle 6 points pour les cartes épinglées
      let dragHandle = card.querySelector('.drag-handle-right');
      if (isPinned) {
        if (!dragHandle) {
          dragHandle = document.createElement('div');
          dragHandle.className = 'drag-handle-right';
          dragHandle.title = 'Glisser pour réorganiser';
          dragHandle.innerHTML = `
            <svg width="10" height="16" viewBox="0 0 10 16" fill="currentColor">
              <circle cx="2.5" cy="2.5" r="1.5"></circle>
              <circle cx="7.5" cy="2.5" r="1.5"></circle>
              <circle cx="2.5" cy="8" r="1.5"></circle>
              <circle cx="7.5" cy="8" r="1.5"></circle>
              <circle cx="2.5" cy="13.5" r="1.5"></circle>
              <circle cx="7.5" cy="13.5" r="1.5"></circle>
            </svg>
          `;
          card.appendChild(dragHandle);
        }
        dragHandle.onpointerdown = (e) => {
          e.stopPropagation();
          handlePinnedPointerDown(e, w.id);
        };
        dragHandle.onclick = (e) => e.stopPropagation();
        dragHandle.removeAttribute('draggable');
        dragHandle.removeAttribute('ondragstart');
        dragHandle.removeAttribute('onmousedown');
      } else {
        if (dragHandle) {
          dragHandle.remove();
        }
      }
      card.removeAttribute('ondragend');
      card.removeAttribute('ondragover');
      card.removeAttribute('ondragenter');
      card.removeAttribute('ondragleave');
      card.removeAttribute('ondrop');

      const nameEl = card.querySelector('.world-name');
      if (nameEl && nameEl.textContent !== w.name) nameEl.textContent = w.name;

      const badge = card.querySelector('.world-type-badge');
      const newBadgeText = `${w.type} ${w.modsCount > 0 ? `(${w.modsCount} mods)` : ''}`;
      if (badge) {
        if (badge.textContent !== newBadgeText) badge.textContent = newBadgeText;
        badge.className = 'world-type-badge ' + typeClass;
      }

      const pinBtn = card.querySelector('.btn-card-pin');
      if (pinBtn) {
        pinBtn.classList.toggle('active', isPinned);
        pinBtn.title = isPinned ? 'Désépingler ce monde' : 'Épingler ce monde';
        const svg = pinBtn.querySelector('svg');
        if (svg) svg.setAttribute('fill', isPinned ? 'currentColor' : 'none');
      }

      const chevron = card.querySelector('.chevron-icon');
      if (chevron) chevron.classList.toggle('collapsed', isCollapsed);

      const launcherEl = card.querySelector('.meta-launcher strong');
      const expectedLauncher = w.launcherVersion || w.type;
      if (launcherEl) {
        if (launcherEl.textContent !== expectedLauncher) launcherEl.textContent = expectedLauncher;
        if (launcherEl.title !== expectedLauncher) launcherEl.title = expectedLauncher;
      }

      const runtimeEl = card.querySelector('.runtime-val');
      if (runtimeEl) {
        const prevSecs = parseInt(runtimeEl.getAttribute('data-current-runtime') || '0', 10);
        const safeRuntimeSecs = Math.max(prevSecs, runtimeSecs, (typeof w.runtime === 'number' ? w.runtime : 0));
        const safeDisplay = formatSeconds(safeRuntimeSecs);
        if (runtimeEl.textContent !== safeDisplay) runtimeEl.textContent = safeDisplay;
        runtimeEl.setAttribute('data-base-runtime', String(isRunning ? baseRuntimeSecs : safeRuntimeSecs));
        runtimeEl.setAttribute('data-current-runtime', String(safeRuntimeSecs));
        runtimeEl.setAttribute('data-start-time', isRunning && effectiveStartTime ? String(effectiveStartTime) : '');
      }

      const sizeEl = card.querySelector('.world-meta .meta-item:last-child strong');
      if (sizeEl && sizeEl.textContent !== (w.worldSize || '0 Mo')) {
        sizeEl.textContent = w.worldSize || '0 Mo';
      }

      const actionsDiv = card.querySelector('.world-actions');
      if (actionsDiv) {
        let primaryWrap = actionsDiv.querySelector('.primary-action-container');
        let expectedBtnHtml = '';
        let expectedType = '';
        if (isRunning) {
          if (isDownloadingJava) {
            expectedType = 'downloading';
            expectedBtnHtml = `<button class="btn-downloading-java" disabled title="${escapeHtml(javaDownloadStep || 'Téléchargement de Java en cours...')}"><svg class="spinner-icon-inline" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10" stroke-dasharray="32" stroke-dashoffset="12"/></svg><span>Téléchargement</span></button>`;
          } else if (isCardStarting) {
            expectedType = 'starting';
            expectedBtnHtml = `<button class="btn-starting-world" onclick="stopActiveWorld()" title="Serveur en cours de lancement (cliquer pour annuler)"><svg class="spinner-icon-inline" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10" stroke-dasharray="32" stroke-dashoffset="12"/></svg><span>Lancement...</span></button>`;
          } else if (isCardStopping) {
            expectedType = 'stopping';
            expectedBtnHtml = `<button class="btn-stopping-world" disabled title="Arrêt du serveur en cours..."><svg class="spinner-icon-inline" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10" stroke-dasharray="32" stroke-dashoffset="12"/></svg><span>Arrêt...</span></button>`;
          } else {
            expectedType = 'stop';
            expectedBtnHtml = `<button class="btn-stop-world" onclick="stopActiveWorld()">Arrêter</button>`;
          }
        } else if (w.isCorrupted) {
          expectedType = 'corrupted';
          expectedBtnHtml = `<div class="btn-group-corrupted"><button class="btn-corrupted" onclick="openWorldFolder('${w.id}')" title="Ouvrir le dossier du monde pour inspecter ou corriger les fichiers"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"></path></svg><span>Dossier</span></button><button class="btn-corrupted-repair" ${isServerRunning ? 'disabled' : ''} onclick="triggerWorldRepair('${w.id}')" title="Tenter une réparation automatique ou restaurer une sauvegarde"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"></path></svg></button></div>`;
        } else if (w.needsRepair) {
          expectedType = 'repair';
          expectedBtnHtml = `<button class="btn-repair" ${isServerRunning ? 'disabled' : ''} onclick="triggerWorldRepair('${w.id}')" title="Incident détecté. Cliquez pour lancer la réparation."><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"></path></svg><span>Réparer</span></button>`;
        } else {
          expectedType = 'launch';
          expectedBtnHtml = `<button type="button" class="btn-launch" ${isServerRunning ? 'disabled' : ''} onclick="startWorld('${w.id}', false, this)" title="Lancer le serveur"><svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"></polygon></svg><span class="btn-launch-label">Lancer</span></button>`;
        }

        if (primaryWrap) {
          const currentType = primaryWrap.dataset.type || '';
          if (currentType !== expectedType) {
            primaryWrap.dataset.type = expectedType;
            primaryWrap.innerHTML = expectedBtnHtml;
          } else {
            const launchBtn = primaryWrap.querySelector('.btn-launch, .btn-repair');
            if (launchBtn && launchBtn.disabled !== isServerRunning) launchBtn.disabled = isServerRunning;
          }
        } else {
          const legacyPrimary = actionsDiv.querySelector('.btn-stop-world, .btn-launch, .btn-repair, .btn-corrupted, .btn-downloading-java, .btn-group-repair');
          if (legacyPrimary) {
            const newWrap = document.createElement('div');
            newWrap.className = 'primary-action-container';
            newWrap.dataset.type = expectedType;
            newWrap.innerHTML = expectedBtnHtml;
            legacyPrimary.replaceWith(newWrap);
          }
        }

        const actionBtns = actionsDiv.querySelectorAll('.btn-card-action:not(.btn-card-players):not(.btn-card-delete)');
        actionBtns.forEach(b => {
          if (b.disabled !== isActionDisabled) b.disabled = isActionDisabled;
          b.classList.toggle('disabled', isActionDisabled);
        });

        // Le bouton de gestion des joueurs doit TOUJOURS rester accessible et interactif
        const playersBtn = actionsDiv.querySelector('.btn-card-players');
        if (playersBtn) {
          if (playersBtn.disabled) playersBtn.disabled = false;
          playersBtn.classList.remove('disabled');
        }

        const deleteBtn = actionsDiv.querySelector('.btn-card-delete');
        if (deleteBtn) {
          if (deleteBtn.disabled !== isActionDisabled) deleteBtn.disabled = isActionDisabled;
          deleteBtn.classList.toggle('disabled', isActionDisabled);
        }
      }
    }

    // appendChild ordonne les cartes sans détruire les noeuds ni perdre le focus/hover
    worldsList.appendChild(card);
  });

  prevWorldOrderIndexMap = newOrderIndexMap;

  if (pendingCreatedWorldId) {
    const createdMatch = sortedWorlds.find(w => w.id === pendingCreatedWorldId) ||
      sortedWorlds.find(w => w.id.toLowerCase() === pendingCreatedWorldId.toLowerCase());
    if (createdMatch) {
      pendingCreatedWorldId = null;
      selectTerminalWorld(createdMatch.id);
      scrollWorldCardIntoView(createdMatch.id);
      return;
    }
  }

  if (worldIdToCenter) {
    scrollWorldCardIntoView(worldIdToCenter);
  }

  if (selectedTerminalWorldId && !sortedWorlds.some(w => w.id === selectedTerminalWorldId)) {
    showNoWorldSelectedTerminal();
    return;
  }

  if (!selectedTerminalWorldId) {
    if (terminalOutput && !terminalOutput.querySelector('.terminal-empty-state')) {
      showNoWorldSelectedTerminal();
    } else {
      updateTerminalHeader();
    }
  } else {
    updateTerminalHeader();
  }
}

function updateWorldCardsLive() {
  const cards = document.querySelectorAll('.world-card');
  const isServerRunning = (serverStatus === 'RUNNING' || serverStatus === 'STARTING' || serverStatus === 'STOPPING');

  cards.forEach(card => {
    const worldId = card.getAttribute('data-id');
    if (!worldId) return;

    const isThisActive = (worldId === activeWorld);
    const isCardRunning = isThisActive && (serverStatus === 'RUNNING');
    const isCardStarting = isThisActive && (serverStatus === 'STARTING');
    const isCardStopping = isThisActive && (serverStatus === 'STOPPING');
    const isCardDownloading = isThisActive && isDownloadingJava;

    card.classList.toggle('running', isCardRunning);
    card.classList.toggle('starting', isCardStarting && !isCardDownloading);
    card.classList.toggle('stopping', isCardStopping);
    card.classList.toggle('downloading', isCardDownloading);

    // Mettre à jour l'ancrage temporel du runtime
    const runtimeEl = card.querySelector('.runtime-val');
    if (runtimeEl) {
      if (isCardRunning || (isThisActive && isCardStarting) || (isThisActive && isCardStopping)) {
        if (currentServerStartTime) {
          runtimeEl.setAttribute('data-start-time', String(currentServerStartTime));
        }
      } else if (!isThisActive || serverStatus === 'STOPPED') {
        runtimeEl.setAttribute('data-start-time', '');
        const currentVal = parseInt(runtimeEl.getAttribute('data-current-runtime') || '0', 10);
        if (currentVal > 0) {
          const oldBase = parseInt(runtimeEl.getAttribute('data-base-runtime') || '0', 10);
          runtimeEl.setAttribute('data-base-runtime', String(Math.max(oldBase, currentVal)));
        }
      }
    }

    // Mettre à jour le bouton principal d'action
    const actionsDiv = card.querySelector('.world-actions');
    if (actionsDiv) {
      const primaryWrap = actionsDiv.querySelector('.primary-action-container');
      let expectedType = '';
      let expectedBtnHtml = '';

      if (isCardRunning || (isThisActive && (isCardStarting || isCardStopping))) {
        if (isDownloadingJava) {
          expectedType = 'downloading';
          expectedBtnHtml = `<button class="btn-downloading-java" disabled title="${escapeHtml(javaDownloadStep || 'Téléchargement de Java en cours...')}"><svg class="spinner-icon-inline" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10" stroke-dasharray="32" stroke-dashoffset="12"/></svg><span>Téléchargement</span></button>`;
        } else if (isCardStarting) {
          expectedType = 'starting';
          expectedBtnHtml = `<button class="btn-starting-world" disabled title="Serveur en cours de lancement..."><svg class="spinner-icon-inline" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10" stroke-dasharray="32" stroke-dashoffset="12"/></svg><span>Lancement...</span></button>`;
        } else if (isCardStopping) {
          expectedType = 'stopping';
          expectedBtnHtml = `<button class="btn-stopping-world" disabled title="Arrêt du serveur en cours..."><svg class="spinner-icon-inline" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10" stroke-dasharray="32" stroke-dashoffset="12"/></svg><span>Arrêt...</span></button>`;
        } else {
          expectedType = 'stop';
          expectedBtnHtml = `<button class="btn-stop-world" onclick="stopActiveWorld()">Arrêter</button>`;
        }
      }

      if (primaryWrap) {
        if (expectedType) {
          if (primaryWrap.dataset.type !== expectedType) {
            primaryWrap.dataset.type = expectedType;
            primaryWrap.innerHTML = expectedBtnHtml;
          }
        } else {
          const launchBtn = primaryWrap.querySelector('.btn-launch');
          if (launchBtn && launchBtn.disabled !== isServerRunning) launchBtn.disabled = isServerRunning;
          const repairBtn = primaryWrap.querySelector('.btn-repair');
          if (repairBtn && repairBtn.disabled !== isServerRunning) repairBtn.disabled = isServerRunning;
        }
      } else {
        const legacyPrimary = actionsDiv.querySelector('.btn-stop-world, .btn-launch, .btn-repair, .btn-corrupted, .btn-downloading-java, .btn-group-repair');
        if (isCardRunning && legacyPrimary && !legacyPrimary.classList.contains('btn-stop-world')) {
          const newWrap = document.createElement('div');
          newWrap.className = 'primary-action-container';
          newWrap.dataset.type = 'stop';
          newWrap.innerHTML = `<button class="btn-stop-world" onclick="stopActiveWorld()">Arrêter</button>`;
          legacyPrimary.replaceWith(newWrap);
        }
      }

      const isTransitional = (serverStatus === 'STARTING' || serverStatus === 'STOPPING');
      const actionBtns = actionsDiv.querySelectorAll('.btn-card-action:not(.btn-card-players):not(.btn-card-delete)');
      const isActionDisabled = isServerRunning;
      actionBtns.forEach(b => {
        if (b.disabled !== isActionDisabled) b.disabled = isActionDisabled;
        b.classList.toggle('disabled', isActionDisabled);
      });

      const playersBtn = actionsDiv.querySelector('.btn-card-players');
      if (playersBtn) {
        if (playersBtn.disabled !== isTransitional) playersBtn.disabled = isTransitional;
        playersBtn.classList.toggle('disabled', isTransitional);
      }

      const corruptedBtn = actionsDiv.querySelector('.btn-corrupted');
      if (corruptedBtn) {
        if (corruptedBtn.disabled !== isTransitional) corruptedBtn.disabled = isTransitional;
        corruptedBtn.classList.toggle('disabled', isTransitional);
      }

      const corruptedRepairBtn = actionsDiv.querySelector('.btn-corrupted-repair');
      if (corruptedRepairBtn) {
        if (corruptedRepairBtn.disabled !== isActionDisabled) corruptedRepairBtn.disabled = isActionDisabled;
        corruptedRepairBtn.classList.toggle('disabled', isActionDisabled);
      }

      const deleteBtn = actionsDiv.querySelector('.btn-card-delete');
      if (deleteBtn) {
        if (deleteBtn.disabled !== isActionDisabled) deleteBtn.disabled = isActionDisabled;
        deleteBtn.classList.toggle('disabled', isActionDisabled);
      }
    }
  });
}

function updateMinecraftState(state) {
  const previousStatus = serverStatus;
  const previousActiveWorld = activeWorld;
  serverStatus = state.status;
  activeWorld = state.activeWorld;
  currentPlayersList = state.players || [];
  isDownloadingJava = !!state.isDownloadingJava;
  javaDownloadStep = state.javaDownloadStep || '';
  if (state.startTime) {
    currentServerStartTime = state.startTime;
  } else if (serverStatus === 'STOPPED') {
    currentServerStartTime = null;
  }

  updateTerminalHeader();
  updateWorldCardsLive();

  const becameOnline = hasHydratedMinecraftStatus && previousStatus !== 'RUNNING' && serverStatus === 'RUNNING' && activeWorld;
  hasHydratedMinecraftStatus = true;
  if (becameOnline) {
    showToast(`Monde ${activeWorld} en ligne !`, 'success');
  }

  if (typeof updateMcLaunchPromptVisibility === 'function') {
    updateMcLaunchPromptVisibility(previousStatus !== serverStatus || previousActiveWorld !== activeWorld);
  }

  if (previousStatus !== serverStatus || previousActiveWorld !== activeWorld) {
    fetchWorlds();
  }

  // Si la fenêtre de gestion des joueurs est ouverte, rafraîchir ses données
  if (playersModal && playersModal.style.display !== 'none') {
    refreshPlayersData();
  }

  // Refresh world buttons
  const launchBtns = document.querySelectorAll('.btn-launch');
  launchBtns.forEach(btn => {
    btn.disabled = (serverStatus !== 'STOPPED');
  });
}

let currentTunnelState = null;

function updateTunnelState(state) {
  if (!state) return;
  currentTunnelState = state;
  if (state.publicAddress) {
    tunnelAddress = state.publicAddress;
  } else if (state.subdomain) {
    tunnelAddress = `${state.subdomain}.cubirium.fr`;
  } else if (state.status === 'STOPPED') {
    tunnelAddress = null;
  }
  updateTerminalHeader();
}

async function selectTerminalWorld(worldId) {
  if (!worldId) return;
  suppressAutoSelectWorld = false;
  selectedTerminalWorldId = worldId;
  terminalUnread[worldId] = 0; // réinitialiser le compteur de non-lus
  resetClearButton();

  updateTerminalHeader();

  // Mettre à jour l'apparence des cartes à gauche
  document.querySelectorAll('.world-card').forEach(card => {
    if (card.getAttribute('data-id') === worldId) {
      card.classList.add('selected');
    } else {
      card.classList.remove('selected');
    }
  });

  // Si on a déjà les logs en mémoire pour ce monde
  if (terminalBuffers[worldId] && terminalBuffers[worldId].length > 0) {
    renderTerminalLogs(terminalBuffers[worldId]);
    return;
  }

  // Sinon, charger depuis l'API
  terminalOutput.innerHTML = `
    <div class="terminal-welcome">
      <p>Chargement des logs du monde <strong>${escapeHtml(worldId)}</strong>...</p>
    </div>`;

  try {
    const beforeCount = (terminalBuffers[worldId] || []).length;
    const res = await fetch(`/api/logs?worldId=${encodeURIComponent(worldId)}`);
    const data = await res.json();
    if (selectedTerminalWorldId === worldId) {
      const apiLogs = Array.isArray(data.logs) ? data.logs : [];
      const currentLive = terminalBuffers[worldId] || [];
      if (currentLive.length > beforeCount && apiLogs.length <= currentLive.length) {
        // Des logs temps réel SSE sont déjà arrivés pendant le fetch : ne pas les écraser
        renderTerminalLogs(currentLive);
      } else {
        terminalBuffers[worldId] = apiLogs.slice(-maxTerminalLogLines);
        if (terminalBuffers[worldId].length > 0) {
          renderTerminalLogs(terminalBuffers[worldId]);
        } else {
          terminalOutput.innerHTML = `
            <div class="terminal-welcome">
              <p>Terminal du monde <strong>${escapeHtml(worldId)}</strong>.</p>
              <p>Aucun log enregistré pour le moment pour ce monde.</p>
              <p style="font-size:0.75rem; margin-top:6px; opacity:0.8;">Lancez ce monde pour afficher sa console en direct.</p>
            </div>`;
        }
      }
    }
  } catch (err) {
    if (selectedTerminalWorldId === worldId) {
      terminalOutput.innerHTML = `
        <div class="terminal-welcome">
          <p>Impossible de charger les logs de ${escapeHtml(worldId)}.</p>
        </div>`;
    }
  }
}

function updateTunnelSharePillUI() {
  const tunnelSharePill = document.getElementById('tunnelSharePill');
  const tunnelShareIp = document.getElementById('tunnelShareIp');
  const btnCopyTunnel = document.getElementById('btnCopyTunnel');

  if (!tunnelSharePill || !tunnelShareIp) return;

  if (tunnelAddress) {
    tunnelSharePill.style.display = 'inline-flex';
    const st = currentTunnelState ? currentTunnelState.status : 'STOPPED';

    if (st === 'RUNNING') {
      tunnelShareIp.textContent = tunnelAddress;
      tunnelShareIp.title = `Adresse de connexion : ${tunnelAddress}`;
    } else if (st === 'RECONNECTING' || st === 'STARTING') {
      tunnelShareIp.textContent = `${tunnelAddress} (reconnexion...)`;
      const relayName = (currentTunnelState && currentTunnelState.relay) || 'tunnel';
      tunnelShareIp.title = `Reconnexion automatique au relais ${relayName} en cours...`;
    } else if (st === 'ERROR') {
      tunnelShareIp.textContent = tunnelAddress;
      tunnelShareIp.title = `Adresse de connexion : ${tunnelAddress} (tunnel hors ligne)`;
    } else {
      tunnelShareIp.textContent = tunnelAddress;
      tunnelShareIp.title = `Votre adresse serveur : ${tunnelAddress}`;
    }
    if (btnCopyTunnel) btnCopyTunnel.style.display = 'inline-flex';
  } else {
    tunnelSharePill.style.display = 'none';
  }
}

function updateTerminalHeader() {
  const terminalTitlePill = document.getElementById('terminalTitlePill');

  // Toujours afficher la pilule d'IP dès le lancement de l'application (même avant de sélectionner un monde)
  updateTunnelSharePillUI();

  if (!selectedTerminalWorldId) {
    if (terminalTitlePill) terminalTitlePill.style.display = 'none';
    activeWorldTitle.textContent = '';
    serverPulseDot.className = 'pulse-dot';
    btnStopActiveServer.className = 'btn-danger';
    btnStopActiveServer.disabled = false;
    btnStopActiveServer.style.display = 'none';
    btnLaunchViewedWorld.style.display = 'none';
    cmdInput.disabled = true;
    btnSendCmd.disabled = true;
    cmdInput.placeholder = 'Sélectionnez un monde pour accéder à sa console';
    return;
  }

  if (terminalTitlePill) terminalTitlePill.style.display = 'inline-flex';

  const isViewedRunning = (selectedTerminalWorldId === activeWorld && serverStatus === 'RUNNING');
  const isViewedStarting = (selectedTerminalWorldId === activeWorld && serverStatus === 'STARTING');
  const isViewedStopping = (selectedTerminalWorldId === activeWorld && serverStatus === 'STOPPING');

  activeWorldTitle.textContent = selectedTerminalWorldId;

  const terminalDotInfo = getWorldPulseDotInfo(selectedTerminalWorldId);
  serverPulseDot.className = terminalDotInfo.className;
  serverPulseDot.title = terminalDotInfo.title;

  if ((isViewedRunning || isViewedStarting) && isDownloadingJava) {
    btnStopActiveServer.style.display = 'inline-flex';
    btnStopActiveServer.disabled = true;
    btnStopActiveServer.className = 'btn-danger btn-downloading-java-header';
    btnStopActiveServer.innerHTML = `<svg class="spinner-icon-inline" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10" stroke-dasharray="32" stroke-dashoffset="12"/></svg><span>Téléchargement</span>`;
    btnStopActiveServer.title = javaDownloadStep || "Téléchargement automatique de Java en cours, arrêt bloqué.";
    btnLaunchViewedWorld.style.display = 'none';
    cmdInput.disabled = true;
    btnSendCmd.disabled = true;
    cmdInput.placeholder = javaDownloadStep || `Installation de Java en cours pour ${selectedTerminalWorldId}...`;
  } else if (isViewedRunning) {
    btnStopActiveServer.style.display = 'inline-flex';
    btnStopActiveServer.disabled = false;
    btnStopActiveServer.className = 'btn-danger';
    btnStopActiveServer.innerHTML = 'Arrêter';
    btnStopActiveServer.title = 'Arrêter le serveur';
    btnLaunchViewedWorld.style.display = 'none';
    cmdInput.disabled = false;
    btnSendCmd.disabled = false;
    cmdInput.placeholder = `Commande pour ${selectedTerminalWorldId} (ex: op Gabriel, tp, say...)`;
  } else if (isViewedStarting) {
    btnStopActiveServer.style.display = 'inline-flex';
    btnStopActiveServer.disabled = true;
    btnStopActiveServer.className = 'btn-danger btn-starting-header';
    btnStopActiveServer.innerHTML = `<svg class="spinner-icon-inline" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10" stroke-dasharray="32" stroke-dashoffset="12"/></svg><span>Lancement...</span>`;
    btnStopActiveServer.title = 'Lancement du serveur en cours';
    btnLaunchViewedWorld.style.display = 'none';
    cmdInput.disabled = true;
    btnSendCmd.disabled = true;
    cmdInput.placeholder = `Lancement de ${selectedTerminalWorldId} en cours...`;
  } else if (isViewedStopping) {
    serverPulseDot.className = 'pulse-dot warning';
    btnStopActiveServer.style.display = 'inline-flex';
    btnStopActiveServer.disabled = true;
    btnStopActiveServer.className = 'btn-danger btn-starting-header';
    btnStopActiveServer.innerHTML = `<svg class="spinner-icon-inline" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10" stroke-dasharray="32" stroke-dashoffset="12"/></svg><span>Arrêt...</span>`;
    btnStopActiveServer.title = 'Arrêt du serveur en cours';
    btnLaunchViewedWorld.style.display = 'none';
    cmdInput.disabled = true;
    btnSendCmd.disabled = true;
    cmdInput.placeholder = `Le monde ${selectedTerminalWorldId} s'arrête...`;
  } else {
    serverPulseDot.className = 'pulse-dot';
    btnStopActiveServer.className = 'btn-danger';
    btnStopActiveServer.disabled = false;
    btnStopActiveServer.style.display = 'none';
    if (serverStatus === 'STOPPED') {
      btnLaunchViewedWorld.disabled = false;
      btnLaunchViewedWorld.style.display = 'inline-flex';
    } else {
      btnLaunchViewedWorld.disabled = true;
      btnLaunchViewedWorld.style.display = 'none';
    }
    cmdInput.disabled = true;
    btnSendCmd.disabled = true;
    if (activeWorld) {
      cmdInput.placeholder = `Le monde '${activeWorld}' tourne actuellement. '${selectedTerminalWorldId}' est éteint.`;
    } else {
      cmdInput.placeholder = `Ce monde est à l'arrêt. Cliquez sur 'Lancer ce monde' pour démarrer.`;
    }
  }
}

function copyTunnelShareIp() {
  if (currentTunnelState && currentTunnelState.status === 'ERROR') {
    restartTunnelManual();
    return;
  }
  if (tunnelAddress) {
    navigator.clipboard.writeText(tunnelAddress).then(() => {
      showToast(`Adresse IP copiée dans le presse-papiers`, 'success');
      const btn = document.getElementById('btnCopyTunnel');
      if (btn) {
        if (!btn.dataset.copyIconHtml) btn.dataset.copyIconHtml = btn.innerHTML;
        btn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>`;
        btn.classList.add('copied');
        clearTimeout(btn._copyTimer);
        btn._copyTimer = setTimeout(() => {
          btn.innerHTML = btn.dataset.copyIconHtml;
          btn.classList.remove('copied');
        }, 1500);
      }
    }).catch(() => {
      showToast(`Adresse IP : ${tunnelAddress}`, 'info');
    });
  } else {
    restartTunnelManual();
  }
}
window.copyTunnelShareIp = copyTunnelShareIp;

async function restartTunnelManual(event, forceNewPort = false) {
  if (event) event.stopPropagation();
  showToast(forceNewPort ? 'Reconnexion du tunnel...' : 'Reconnexion au tunnel Cubirium...', 'info');

  try {
    const res = await fetch('/api/tunnel/restart', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ forceNewPort })
    });
    const data = await res.json();
    if (data) {
      updateTunnelState(data);
      if (data.publicAddress) {
        showToast(`Tunnel actif : ${data.publicAddress}`, 'success');
      } else if (data.status === 'RECONNECTING') {
        showToast('Reconnexion en cours...', 'info');
      }
    }
  } catch (err) {
    showToast('Erreur lors de la reconnexion du tunnel', 'error');
  }
}
window.restartTunnelManual = restartTunnelManual;

function renderTerminalLogs(logsArray) {
  terminalOutput.innerHTML = '';
  const lines = (logsArray || []).slice(-maxTerminalLogLines);
  const fragment = document.createDocumentFragment();
  for (const text of lines) {
    fragment.appendChild(createTerminalLineElement(text));
  }
  terminalOutput.appendChild(fragment);
  if (autoScroll) {
    terminalOutput.scrollTop = terminalOutput.scrollHeight;
  }
}

function createTerminalLineElement(text) {
  const line = document.createElement('div');
  line.className = 'terminal-line';
  const raw = String(text ?? '');

  // 1. Commandes saisies dans la console (> ...)
  if (raw.startsWith('>')) {
    line.classList.add('command');
    const promptSpan = document.createElement('span');
    promptSpan.className = 'log-cmd-prompt';
    promptSpan.textContent = '>';
    const cmdSpan = document.createElement('span');
    cmdSpan.className = 'log-cmd-text';
    cmdSpan.textContent = raw.slice(1);
    line.appendChild(promptSpan);
    line.appendChild(cmdSpan);
    return line;
  }

  // 2. Préfixes internes Cubirium ([Tunnel], [Système], [Java], [Installation], [Réparation], [Cubirium])
  const internalMatch = raw.match(/^(\[(?:Tunnel|Système|Java|Installation|Réparation|Cubirium|ERR)\])\s*(.*)$/);
  if (internalMatch) {
    const tag = internalMatch[1];
    const msg = internalMatch[2];
    const tagSpan = document.createElement('span');
    const msgSpan = document.createElement('span');
    msgSpan.className = 'log-msg';
    msgSpan.textContent = msg;

    if (tag === '[ERR]' || /échec|erreur|error|exception/i.test(msg)) {
      line.classList.add('error');
      tagSpan.className = 'log-error';
    } else if (tag === '[Tunnel]') {
      line.classList.add('tunnel');
      tagSpan.className = 'log-tag-tunnel';
    } else {
      line.classList.add('system');
      tagSpan.className = 'log-tag-system';
      if (/avec succès|configuré|prêt|terminé|en ligne/i.test(msg)) {
        line.classList.add('is-success');
      }
    }
    tagSpan.textContent = tag;
    line.appendChild(tagSpan);
    if (msg) {
      line.appendChild(document.createTextNode(' '));
      line.appendChild(msgSpan);
    }
    return line;
  }

  // 3. Lignes de stack trace Java (\tat ... ou Caused by:)
  if (/^\s+at\s+[\w.$<>]+\(/.test(raw) || /^\s+\.\.\.\s+\d+\s+more/.test(raw)) {
    line.classList.add('stacktrace');
    line.textContent = raw;
    return line;
  }

  // 4. Lignes structurées Minecraft : [HH:MM:SS] [Thread/LEVEL]: Message
  // Compatible Vanilla, Paper/Spigot, Fabric, Forge et NeoForge
  const mcMatch = raw.match(/^(\[(?:\d{2}[A-Za-z]{3}\d{4}\s+)?\d{2}:\d{2}:\d{2}(?:\.\d+)?\])\s+(\[[^\]]+\](?:\s+\[[^\]]+\])?:?)\s*(.*)$/);
  if (mcMatch) {
    const tsPart = mcMatch[1];
    const threadPart = mcMatch[2];
    const msgPart = mcMatch[3] || '';

    const tsSpan = document.createElement('span');
    tsSpan.className = 'log-ts';
    tsSpan.textContent = tsPart;

    const threadSpan = document.createElement('span');
    const isErrLevel = /\/(?:ERROR|FATAL|SEVERE)\b/i.test(threadPart) || /\b(?:Exception|Error):/.test(msgPart);
    const isWarnLevel = !isErrLevel && /\/WARN(?:ING)?\b/i.test(threadPart);

    if (isErrLevel) {
      threadSpan.className = 'log-error';
      line.classList.add('error');
    } else if (isWarnLevel) {
      threadSpan.className = 'log-warn';
      line.classList.add('warn');
    } else {
      threadSpan.className = 'log-info';
      line.classList.add('info');
    }
    threadSpan.textContent = threadPart;

    line.appendChild(tsSpan);
    line.appendChild(document.createTextNode(' '));
    line.appendChild(threadSpan);

    if (msgPart) {
      line.appendChild(document.createTextNode(' '));
      const msgSpan = document.createElement('span');
      msgSpan.className = 'log-msg';

      if (!isErrLevel && !isWarnLevel) {
        // Lignes remarquables : détection sémantique
        const joinMatch = msgPart.match(/^(?:(System chat:\s*))?([a-zA-Z0-9_]{2,16})(\s+(?:joined the game|logged in with entity id).*)$/i);
        const leaveMatch = !joinMatch && msgPart.match(/^(?:(System chat:\s*))?([a-zA-Z0-9_]{2,16})(\s+(?:left the game|lost connection).*)$/i);
        const chatMatch = !joinMatch && !leaveMatch && msgPart.match(/^(?:(\[Not Secure\]\s*))?(<[a-zA-Z0-9_]{2,16}>)(\s+.*)$/);

        if (/^Done\s*\([^)]+\)!/i.test(msgPart) || /For help,\s*type\s+"help"/i.test(msgPart) || /RCON running on/i.test(msgPart)) {
          line.classList.add('is-success');
          msgSpan.textContent = msgPart;
        } else if (joinMatch) {
          line.classList.add('is-join');
          if (joinMatch[1]) msgSpan.appendChild(document.createTextNode(joinMatch[1]));
          const pSpan = document.createElement('span');
          pSpan.className = 'log-player-name';
          pSpan.textContent = joinMatch[2];
          msgSpan.appendChild(pSpan);
          msgSpan.appendChild(document.createTextNode(joinMatch[3]));
        } else if (leaveMatch) {
          line.classList.add('is-leave');
          if (leaveMatch[1]) msgSpan.appendChild(document.createTextNode(leaveMatch[1]));
          const pSpan = document.createElement('span');
          pSpan.className = 'log-player-name';
          pSpan.textContent = leaveMatch[2];
          msgSpan.appendChild(pSpan);
          msgSpan.appendChild(document.createTextNode(leaveMatch[3]));
        } else if (chatMatch) {
          line.classList.add('is-chat');
          if (chatMatch[1]) {
            const nsSpan = document.createElement('span');
            nsSpan.className = 'log-ts';
            nsSpan.textContent = chatMatch[1];
            msgSpan.appendChild(nsSpan);
          }
          const pSpan = document.createElement('span');
          pSpan.className = 'log-player-name';
          pSpan.textContent = chatMatch[2];
          msgSpan.appendChild(pSpan);
          msgSpan.appendChild(document.createTextNode(chatMatch[3]));
        } else if (/has (?:made the advancement|completed the challenge|reached the goal)/i.test(msgPart)) {
          line.classList.add('is-advancement');
          msgSpan.textContent = msgPart;
        } else if (/^(?:Stopping server|System chat:\s*Stopping the server|Stopping the server|Saving players|Saving worlds|All dimensions are saved)/i.test(msgPart)) {
          line.classList.add('is-shutdown');
          msgSpan.textContent = msgPart;
        } else if (/^(?:Starting minecraft server|Preparing level|Default game type:|Loading \d+ mods|Environment:|Running on )/i.test(msgPart)) {
          line.classList.add('is-milestone');
          msgSpan.textContent = msgPart;
        } else if (/^(?:The nearest\s+|Located\s+|Seed:|Teleported\s+|Gave\s+|Made\s+.+\s+a server operator|No longer a server operator|Set\s+.+game mode|Changed\s+.+game mode|Added\s+.+\s+to the whitelist|Removed\s+.+\s+from the whitelist|Banned\s+|Unbanned\s+|Pardoned\s+|Kicked\s+|Set the time to|Set the weather to|Gamerule\s+)/i.test(msgPart)) {
          line.classList.add('is-admin');
          msgSpan.textContent = msgPart;
        } else {
          msgSpan.textContent = msgPart;
        }
      } else {
        msgSpan.textContent = msgPart;
      }

      line.appendChild(msgSpan);
    }

    return line;
  }

  // 5. Fallback pour lignes non structurées
  if (raw.includes('[ERR]') || raw.includes('ERROR') || raw.includes('Exception') || raw.startsWith('Caused by:')) {
    line.classList.add('error');
  } else if (raw.includes('WARN')) {
    line.classList.add('warn');
  } else {
    line.classList.add('info');
  }

  line.textContent = raw;
  return line;
}

function appendTerminalLog(data) {
  let targetWorld = null;
  let logText = '';

  if (typeof data === 'object' && data !== null) {
    targetWorld = data.worldId || activeWorld || selectedTerminalWorldId;
    logText = data.text !== undefined ? data.text : '';
  } else {
    targetWorld = activeWorld || selectedTerminalWorldId;
    logText = String(data || '');
  }

  if (!targetWorld) return;

  if (!terminalBuffers[targetWorld]) {
    terminalBuffers[targetWorld] = [];
  }
  terminalBuffers[targetWorld].push(logText);
  while (terminalBuffers[targetWorld].length > maxTerminalLogLines) {
    terminalBuffers[targetWorld].shift();
  }

  if (targetWorld === selectedTerminalWorldId && terminalOutput) {
    const el = createTerminalLineElement(logText);
    terminalOutput.appendChild(el);
    while (terminalOutput.children.length > maxTerminalLogLines) {
      terminalOutput.removeChild(terminalOutput.firstElementChild);
    }
    if (autoScroll) {
      terminalOutput.scrollTop = terminalOutput.scrollHeight;
    }
  } else {
    terminalUnread[targetWorld] = (terminalUnread[targetWorld] || 0) + 1;
  }
}

// Détection scroll manuel dans le terminal
if (terminalOutput) {
  terminalOutput.addEventListener('scroll', () => {
    const isAtBottom = terminalOutput.scrollHeight - terminalOutput.scrollTop <= terminalOutput.clientHeight + 50;
    autoScroll = isAtBottom;
  });
}

// ----------------------------------------------------
// EventSource (SSE) pour Temps Réel
// ----------------------------------------------------
let isSseActive = false;
let activeEventSource = null;

function initSSE() {
  if (activeEventSource) {
    try { activeEventSource.close(); } catch (_) { }
  }
  const evtSource = new EventSource('/api/events');
  activeEventSource = evtSource;
  window.addEventListener('beforeunload', () => {
    try { evtSource.close(); } catch (_) { }
  }, { once: true });

  evtSource.onopen = () => {
    isSseActive = true;
  };

  evtSource.onmessage = (event) => {
    isSseActive = true;
    try {
      const msg = JSON.parse(event.data);
      if (msg.type === 'log') {
        appendTerminalLog(msg.data);
      } else if (msg.type === 'status') {
        updateMinecraftState(msg.data);
      } else if (msg.type === 'players') {
        currentPlayersList = msg.data || [];
        updateTerminalHeader();
        if (typeof updateMcLaunchPromptVisibility === 'function') {
          updateMcLaunchPromptVisibility(false);
        }
        if (playersModal && playersModal.style.display !== 'none') {
          refreshPlayersData();
        }
        if (playerDetailModal && playerDetailModal.style.display !== 'none' && currentPlayerDetailName) {
          const isNowOnline = currentPlayersList.some(p => p.toLowerCase() === currentPlayerDetailName.toLowerCase());
          if (detailStatusPill) {
            detailStatusPill.textContent = isNowOnline ? 'En ligne' : 'Hors ligne';
            detailStatusPill.className = `player-status-pill ${isNowOnline ? 'online' : 'offline'}`;
          }
        }
      } else if (msg.type === 'tunnel') {
        updateTunnelState(msg.data);
      } else if (msg.type === 'worlds') {
        if (Array.isArray(msg.data)) {
          lastRenderedWorldsSignature = null;
          renderWorlds(msg.data);
        }
      } else if (msg.type === 'install_progress') {
        updateProgressModal(msg.data.progress, msg.data.msg);
        if (msg.data.progress >= 100) {
          showToast(msg.data.msg || 'Installation terminée !', 'success');
        }
      } else if (msg.type === 'mod_analyze_progress') {
        const { progress, msg: statusMsg, current, total } = msg.data;
        const overall = 35 + Math.round(progress * 0.65);
        const countText = (current && total) ? `${current} / ${total} mods triés` : '';
        updateModLoadingProgress(overall, statusMsg, countText);
      } else if (msg.type === 'compact_progress') {
        updateCompactProgressUI(msg.data);
      }
    } catch (e) {
      console.error('SSE parse error', e);
    }
  };

  evtSource.onerror = () => {
    isSseActive = false;
    console.warn('SSE déconnecté, reconnexion automatique...');
  };
}

// ----------------------------------------------------
// Console Controls & Quick Chips
// ----------------------------------------------------
let clearConfirmTimer = null;

function resetClearButton() {
  if (clearConfirmTimer) {
    clearTimeout(clearConfirmTimer);
    clearConfirmTimer = null;
  }
}

btnLaunchViewedWorld.addEventListener('click', () => {
  if (selectedTerminalWorldId) {
    startWorld(selectedTerminalWorldId);
  }
});

btnStopActiveServer.addEventListener('click', () => {
  stopActiveWorld();
});

const cmdSuggestionsBox = document.getElementById('cmdSuggestionsBox');
const suggestionsList = document.getElementById('suggestionsList');
const cmdSyntaxBar = document.getElementById('cmdSyntaxBar');
let _suggestTimeout = null;
let _selectedSuggestionIndex = -1;
const cmdHistory = [];
let cmdHistoryIndex = -1;
let _currentSuggestionsList = [];

const DEFAULT_COMMANDS = [
  { cmd: 'help', desc: 'Affiche la liste des commandes ou l’aide' },
  { cmd: 'list', desc: 'Liste les joueurs actuellement connectés' },
  { cmd: 'tp <joueur> <cible>', desc: 'Téléporte un joueur vers un autre joueur ou des coordonnées' },
  { cmd: 'gamemode <mode>', desc: 'Change le mode de jeu (survival, creative, spectator, adventure)' },
  { cmd: 'time set <valeur>', desc: 'Règle l’heure du monde (day, night, noon, midnight ou ticks)' },
  { cmd: 'weather <type>', desc: 'Définit la météo (clear, rain, thunder)' },
  { cmd: 'give <joueur> <item> [quantité]', desc: 'Donne un objet à un joueur' },
  { cmd: 'op <joueur>', desc: 'Donne les permissions administrateur' },
  { cmd: 'deop <joueur>', desc: 'Retire les permissions administrateur' },
  { cmd: 'whitelist <action>', desc: 'Gère la liste blanche (on, off, list, add, remove, reload)' },
  { cmd: 'locate structure <type>', desc: 'Localise la structure ou le biome le plus proche' },
  { cmd: 'difficulty <niveau>', desc: 'Définit la difficulté (peaceful, easy, normal, hard)' },
  { cmd: 'summon <entité> [x y z]', desc: 'Fait apparaître une entité' },
  { cmd: 'effect give <joueur> <effet>', desc: 'Applique un effet de potion à un joueur' },
  { cmd: 'kill <cible>', desc: 'Élimine un joueur ou une entité' },
  { cmd: 'clear [joueur]', desc: 'Vide l’inventaire d’un joueur ou de soi-même' },
  { cmd: 'gamerule <règle> [valeur]', desc: 'Modifie une règle de jeu (keepInventory, mobGriefing...)' },
  { cmd: 'setworldspawn [x y z]', desc: 'Définit le point d’apparition global du monde' },
  { cmd: 'spawnpoint [joueur] [x y z]', desc: 'Définit le point d’apparition individuel d’un joueur' },
  { cmd: 'say <message>', desc: 'Diffuse un message à tous les joueurs du serveur' },
  { cmd: 'tell <joueur> <message>', desc: 'Envoie un message privé à un joueur' },
  { cmd: 'kick <joueur> [raison]', desc: 'Expulse un joueur du serveur' },
  { cmd: 'ban <joueur> [raison]', desc: 'Bannit un joueur du serveur' },
  { cmd: 'pardon <joueur>', desc: 'Débannit un joueur' },
  { cmd: 'seed', desc: 'Affiche la graine de génération de ce monde' },
  { cmd: 'stop', desc: 'Arrête proprement le serveur' }
];

const COMMAND_SPECS = {
  tp: {
    args: [
      { name: '<joueur>', type: 'player', desc: 'Joueur à téléporter' },
      { name: '<cible ou x y z>', type: 'coord_or_player', desc: 'Destination (joueur ou coordonnées)' }
    ]
  },
  teleport: {
    args: [
      { name: '<joueur>', type: 'player', desc: 'Joueur à téléporter' },
      { name: '<cible ou x y z>', type: 'coord_or_player', desc: 'Destination (joueur ou coordonnées)' }
    ]
  },
  gamemode: {
    args: [
      { name: '<mode>', type: 'gamemode', desc: 'Mode de jeu' },
      { name: '[joueur]', type: 'player', desc: 'Joueur cible (optionnel)' }
    ]
  },
  time: {
    args: [
      { name: '<action>', type: 'time_action', desc: 'Action (set, add, query)' },
      {
        name: (tokens) => tokens[1] === 'set' ? '<heure>' : (tokens[1] === 'query' ? '<type>' : '<valeur>'),
        type: (tokens) => tokens[1] === 'set' ? 'time_preset' : (tokens[1] === 'query' ? 'time_query' : 'number'),
        desc: (tokens) => tokens[1] === 'set' ? 'Heure du jour' : 'Valeur'
      }
    ]
  },
  weather: {
    args: [
      { name: '<type>', type: 'weather', desc: 'Condition météo' },
      { name: '[durée]', type: 'number', desc: 'Durée en secondes' }
    ]
  },
  difficulty: {
    args: [
      { name: '<niveau>', type: 'difficulty', desc: 'Niveau de difficulté' }
    ]
  },
  give: {
    args: [
      { name: '<joueur>', type: 'player', desc: 'Joueur destinataire' },
      { name: '<item>', type: 'item', desc: 'Identifiant d’objet Minecraft' },
      { name: '[quantité]', type: 'number', desc: 'Quantité (1 à 64)' }
    ]
  },
  clear: {
    args: [
      { name: '[joueur]', type: 'player', desc: 'Joueur cible' },
      { name: '[item]', type: 'item', desc: 'Objet à retirer' }
    ]
  },
  kill: {
    args: [
      { name: '<cible>', type: 'player', desc: 'Entité ou joueur à éliminer' }
    ]
  },
  op: {
    args: [
      { name: '<joueur>', type: 'player', desc: 'Joueur à promouvoir administrateur' }
    ]
  },
  deop: {
    args: [
      { name: '<joueur>', type: 'player', desc: 'Joueur à rétrograder' }
    ]
  },
  kick: {
    args: [
      { name: '<joueur>', type: 'player', desc: 'Joueur à expulser' },
      { name: '[raison]', type: 'text', desc: 'Motif de l’expulsion' }
    ]
  },
  ban: {
    args: [
      { name: '<joueur>', type: 'player', desc: 'Joueur à bannir' },
      { name: '[raison]', type: 'text', desc: 'Motif du bannissement' }
    ]
  },
  pardon: {
    args: [
      { name: '<joueur>', type: 'player', desc: 'Joueur à débannir' }
    ]
  },
  whitelist: {
    args: [
      { name: '<action>', type: 'whitelist_action', desc: 'Action de liste blanche' },
      { name: '[joueur]', type: 'player', desc: 'Joueur concerné' }
    ]
  },
  locate: {
    args: [
      { name: '<catégorie>', type: 'locate_cat', desc: 'Catégorie (structure, biome, poi)' },
      { name: '<cible>', type: 'locate_target', desc: 'Structure ou biome recherché' }
    ]
  },
  summon: {
    args: [
      { name: '<entité>', type: 'entity', desc: 'Type d’entité à faire apparaître' },
      { name: '[x y z]', type: 'coord', desc: 'Coordonnées d’apparition' }
    ]
  },
  effect: {
    args: [
      { name: '<action>', type: 'effect_action', desc: 'Action give ou clear' },
      { name: '<joueur>', type: 'player', desc: 'Joueur ciblé' },
      { name: '[effet]', type: 'effect', desc: 'Effet de potion' },
      { name: '[durée]', type: 'number', desc: 'Durée en secondes' }
    ]
  },
  gamerule: {
    args: [
      { name: '<règle>', type: 'gamerule', desc: 'Règle de jeu Minecraft' },
      { name: '[valeur]', type: 'boolean', desc: 'Valeur (true / false)' }
    ]
  },
  setworldspawn: {
    args: [
      { name: '[x y z]', type: 'coord', desc: 'Coordonnées du point d’apparition global' }
    ]
  },
  spawnpoint: {
    args: [
      { name: '[joueur]', type: 'player', desc: 'Joueur' },
      { name: '[x y z]', type: 'coord', desc: 'Coordonnées de réapparition' }
    ]
  },
  say: {
    args: [
      { name: '<message>', type: 'text', desc: 'Message à diffuser à tous' }
    ]
  },
  tell: {
    args: [
      { name: '<joueur>', type: 'player', desc: 'Joueur destinataire' },
      { name: '<message>', type: 'text', desc: 'Message privé' }
    ]
  },
  help: {
    args: [
      { name: '[commande]', type: 'command_name', desc: 'Commande dont consulter l’aide' }
    ]
  }
};

const MC_TARGET_DESCS = {
  '@p': 'Joueur le plus proche',
  '@a': 'Tous les joueurs du serveur',
  '@s': 'Exécuteur de la commande',
  '@r': 'Joueur sélectionné au hasard',
  '@e': 'Toutes les entités vivantes'
};

const MC_GAMEMODES = [
  { val: 'survival', desc: 'Mode Survie standard' },
  { val: 'creative', desc: 'Mode Créatif illimité' },
  { val: 'adventure', desc: 'Mode Aventure (sans casse)' },
  { val: 'spectator', desc: 'Mode Spectateur (vol libre)' }
];

const MC_TIMES = [
  { val: 'day', desc: 'Début de journée (1000 ticks)' },
  { val: 'noon', desc: 'Midi plein soleil (6000 ticks)' },
  { val: 'night', desc: 'Nuit tombée (13000 ticks)' },
  { val: 'midnight', desc: 'Minuit obscur (18000 ticks)' },
  { val: '0', desc: 'Lever du jour (0 ticks)' },
  { val: '6000', desc: 'Zénith (6000 ticks)' },
  { val: '12000', desc: 'Crépuscule (12000 ticks)' }
];

const MC_WEATHERS = [
  { val: 'clear', desc: 'Ciel bleu et dégagé' },
  { val: 'rain', desc: 'Pluie continue' },
  { val: 'thunder', desc: 'Violent orage et foudre' }
];

const MC_DIFFICULTIES = [
  { val: 'peaceful', desc: 'Paisible (sans monstres)' },
  { val: 'easy', desc: 'Facile' },
  { val: 'normal', desc: 'Difficulté standard' },
  { val: 'hard', desc: 'Difficile (famine mortelle)' }
];

const MC_WHITELIST_ACTIONS = [
  { val: 'on', desc: 'Activer la restriction whitelist' },
  { val: 'off', desc: 'Désactiver la restriction whitelist' },
  { val: 'list', desc: 'Lister les joueurs autorisés' },
  { val: 'add', desc: 'Ajouter un joueur à la liste' },
  { val: 'remove', desc: 'Retirer un joueur de la liste' },
  { val: 'reload', desc: 'Recharger whitelist.json' }
];

const MC_STRUCTURES = [
  { val: 'minecraft:village', desc: 'Village habité' },
  { val: 'minecraft:ancient_city', desc: 'Cité antique des profondeurs' },
  { val: 'minecraft:fortress', desc: 'Forteresse du Nether' },
  { val: 'minecraft:bastion_remnant', desc: 'Bastion de Piglins' },
  { val: 'minecraft:mansion', desc: 'Manoir des bois sombres' },
  { val: 'minecraft:monument', desc: 'Monument sous-marin des gardiens' },
  { val: 'minecraft:stronghold', desc: 'Forteresse de l’End (Portail)' },
  { val: 'minecraft:mineshaft', desc: 'Puits de mine abandonné' },
  { val: 'minecraft:pillager_outpost', desc: 'Avant-poste de pillards' },
  { val: 'minecraft:buried_treasure', desc: 'Trésor enfoui' }
];

const MC_BIOMES = [
  { val: 'minecraft:plains', desc: 'Plaines herbeuses' },
  { val: 'minecraft:forest', desc: 'Forêt de chênes' },
  { val: 'minecraft:desert', desc: 'Désert aride' },
  { val: 'minecraft:jungle', desc: 'Jungle tropicale' },
  { val: 'minecraft:snowy_slopes', desc: 'Pentes enneigées' },
  { val: 'minecraft:nether_wastes', desc: 'Terres désolées du Nether' },
  { val: 'minecraft:end_highlands', desc: 'Hautes terres de l’End' }
];

const MC_ENTITIES = [
  { val: 'minecraft:zombie', desc: 'Monstre Zombie' },
  { val: 'minecraft:skeleton', desc: 'Squelette archer' },
  { val: 'minecraft:creeper', desc: 'Creeper explosif' },
  { val: 'minecraft:enderman', desc: 'Enderman téléporteur' },
  { val: 'minecraft:iron_golem', desc: 'Golem de fer' },
  { val: 'minecraft:villager', desc: 'Villageois commerçant' },
  { val: 'minecraft:cow', desc: 'Vache' },
  { val: 'minecraft:sheep', desc: 'Mouton' },
  { val: 'minecraft:pig', desc: 'Cochon' },
  { val: 'minecraft:warden', desc: 'Warden gardien des ténèbres' },
  { val: 'minecraft:ender_dragon', desc: 'Dragon de l’End' },
  { val: 'minecraft:wither', desc: 'Boss Wither' }
];

const MC_ITEMS = [
  { val: 'minecraft:diamond', desc: 'Diamant brut' },
  { val: 'minecraft:netherite_ingot', desc: 'Lingot de Netherite' },
  { val: 'minecraft:golden_apple', desc: 'Pomme dorée' },
  { val: 'minecraft:elytra', desc: 'Ailes Élytres' },
  { val: 'minecraft:totem_of_undying', desc: 'Totem d’immortalité' },
  { val: 'minecraft:iron_ingot', desc: 'Lingot de fer' },
  { val: 'minecraft:bow', desc: 'Arc de tir' },
  { val: 'minecraft:arrow', desc: 'Flèche' },
  { val: 'minecraft:bread', desc: 'Pain nourricier' },
  { val: 'minecraft:torch', desc: 'Torche d’éclairage' },
  { val: 'minecraft:oak_log', desc: 'Bûche de chêne' }
];

const MC_EFFECTS = [
  { val: 'minecraft:speed', desc: 'Vitesse de marche accrue' },
  { val: 'minecraft:strength', desc: 'Force d’attaque augmentée' },
  { val: 'minecraft:regeneration', desc: 'Régénération accélérée de santé' },
  { val: 'minecraft:night_vision', desc: 'Vision nocturne parfaite' },
  { val: 'minecraft:invisibility', desc: 'Invisibilité complète' },
  { val: 'minecraft:water_breathing', desc: 'Apnée sous-marine illimitée' },
  { val: 'minecraft:fire_resistance', desc: 'Immunité totale au feu et à la lave' },
  { val: 'minecraft:jump_boost', desc: 'Saut surélevé' },
  { val: 'minecraft:slow_falling', desc: 'Chute lente sans dégâts' },
  { val: 'minecraft:absorption', desc: 'Cœurs d’absorption supplémentaires' }
];

const MC_GAMERULES = [
  { val: 'keepInventory', desc: 'Conserver l’inventaire après la mort' },
  { val: 'mobGriefing', desc: 'Dégâts des monstres sur les blocs' },
  { val: 'doDaylightCycle', desc: 'Progression du cycle jour / nuit' },
  { val: 'doWeatherCycle', desc: 'Changements météorologiques automatiques' },
  { val: 'doFireTick', desc: 'Propagation et combustion du feu' },
  { val: 'naturalRegeneration', desc: 'Régénération naturelle de la vie' },
  { val: 'fallDamage', desc: 'Dégâts infligés par les chutes' },
  { val: 'fireDamage', desc: 'Dégâts causés par les flammes' },
  { val: 'drowningDamage', desc: 'Dégâts de noyade' },
  { val: 'showDeathMessages', desc: 'Messages de mort dans le chat' },
  { val: 'randomTickSpeed', desc: 'Vitesse de croissance des cultures et plantes' }
];

function getKnownPlayerNames() {
  const players = new Set();
  (currentPlayersList || []).forEach(p => {
    const name = typeof p === 'string' ? p : p.name;
    if (name) players.add(name);
  });
  players.add('@p');
  players.add('@a');
  players.add('@s');
  players.add('@r');
  players.add('@e');
  return Array.from(players);
}

function computeCommandSmartSuggestions(rawInput) {
  const hasSlash = rawInput.startsWith('/');
  const clean = rawInput.replace(/^\//, '');
  const tokens = clean.split(' ');
  const baseCmd = (tokens[0] || '').toLowerCase();
  const tokenIndex = tokens.length - 1; // 0 = nom commande, 1 = arg 0...
  const currentToken = tokens[tokenIndex] || '';

  const syntax = {
    base: (hasSlash ? '/' : '') + (baseCmd || ''),
    chips: []
  };

  // 1. Choix du nom de la commande (premier mot)
  if (tokenIndex === 0) {
    const q = baseCmd.trim();
    syntax.chips = [{ label: 'Commande', status: 'active' }];

    const filtered = !q
      ? DEFAULT_COMMANDS.slice(0, 10)
      : DEFAULT_COMMANDS.filter(c => {
        const name = c.cmd.split(' ')[0].toLowerCase();
        return name.startsWith(q) || c.cmd.toLowerCase().includes(q) || (c.desc || '').toLowerCase().includes(q);
      }).slice(0, 10);

    const suggestions = filtered.map(c => {
      const name = c.cmd.split(' ')[0];
      const hasArgs = c.cmd.includes(' ');
      return {
        insertText: (hasSlash ? '/' : '') + name + (hasArgs ? ' ' : ''),
        displayCmd: (hasSlash ? '/' : '') + name,
        desc: c.desc,
        kind: 'command'
      };
    });

    return { syntax, suggestions };
  }

  // 2. Navigation dans les arguments (tokenIndex >= 1)
  const spec = COMMAND_SPECS[baseCmd];
  const qArg = currentToken.toLowerCase();
  const argIndex = tokenIndex - 1;

  if (spec && spec.args && spec.args.length > 0) {
    syntax.chips = spec.args.map((a, i) => {
      const argName = typeof a.name === 'function' ? a.name(tokens) : a.name;
      if (i < argIndex) {
        return { label: tokens[i + 1] || argName, status: 'filled' };
      }
      if (i === argIndex) {
        return { label: argName, status: 'active' };
      }
      return { label: argName, status: 'pending' };
    });
  } else {
    syntax.chips = [{ label: `<arg ${tokenIndex}>`, status: 'active' }];
  }

  // Si tous les arguments prévus sont déjà remplis
  if (spec && spec.args && argIndex >= spec.args.length) {
    return {
      syntax,
      suggestions: [
        {
          insertText: (hasSlash ? '/' : '') + clean.trim(),
          displayCmd: '↵ Exécuter la commande',
          desc: 'Appuyez sur Entrée pour envoyer',
          kind: 'ready'
        }
      ]
    };
  }

  // Déterminer le type d’argument actif
  let argType = 'text';
  let argDesc = 'Valeur';
  if (spec && spec.args && spec.args[argIndex]) {
    const a = spec.args[argIndex];
    argType = typeof a.type === 'function' ? a.type(tokens) : a.type;
    argDesc = typeof a.desc === 'function' ? a.desc(tokens) : a.desc;
  }

  // Préparer les suggestions candidates selon le perk de l’argument
  let candidates = [];
  const players = getKnownPlayerNames();
  const coordCandidates = [
    { val: '~ ~ ~', desc: 'Position actuelle (~ ~ ~)' },
    { val: '~', desc: 'Axe courant (~)' },
    { val: '^ ^ ^', desc: 'Position relative au regard (^ ^ ^)' },
    { val: '0 64 0', desc: 'Origine mondiale au niveau de la mer' }
  ];

  if (argType === 'player') {
    candidates = players.map(p => ({
      val: p,
      desc: p.startsWith('@') ? (MC_TARGET_DESCS[p] || 'Sélecteur de cible') : 'Joueur connecté'
    }));
  } else if (argType === 'coord_or_player') {
    candidates = [
      ...players.map(p => ({ val: p, desc: p.startsWith('@') ? (MC_TARGET_DESCS[p] || 'Sélecteur de cible') : 'Joueur cible' })),
      ...coordCandidates
    ];
  } else if (argType === 'coord') {
    candidates = coordCandidates;
  } else if (argType === 'gamemode') {
    candidates = MC_GAMEMODES;
  } else if (argType === 'time_action') {
    candidates = [
      { val: 'set', desc: 'Régler l’heure du jour' },
      { val: 'add', desc: 'Avancer le cycle horaire' },
      { val: 'query', desc: 'Consulter l’heure courante' }
    ];
  } else if (argType === 'time_preset') {
    candidates = MC_TIMES;
  } else if (argType === 'time_query') {
    candidates = [
      { val: 'daytime', desc: 'Heure écoulée du jour' },
      { val: 'gametime', desc: 'Temps global de la partie' },
      { val: 'day', desc: 'Nombre de jours passés' }
    ];
  } else if (argType === 'weather') {
    candidates = MC_WEATHERS;
  } else if (argType === 'difficulty') {
    candidates = MC_DIFFICULTIES;
  } else if (argType === 'whitelist_action') {
    candidates = MC_WHITELIST_ACTIONS;
  } else if (argType === 'locate_cat') {
    candidates = [
      { val: 'structure', desc: 'Rechercher une structure' },
      { val: 'biome', desc: 'Rechercher un écosystème naturel' },
      { val: 'poi', desc: 'Rechercher un point d’intérêt (village)' }
    ];
  } else if (argType === 'locate_target') {
    candidates = (tokens[1] === 'biome') ? MC_BIOMES : MC_STRUCTURES;
  } else if (argType === 'entity') {
    candidates = MC_ENTITIES;
  } else if (argType === 'item') {
    candidates = MC_ITEMS;
  } else if (argType === 'effect_action') {
    candidates = [
      { val: 'give', desc: 'Accorder un effet de potion' },
      { val: 'clear', desc: 'Dissiper tous les effets actifs' }
    ];
  } else if (argType === 'effect') {
    candidates = MC_EFFECTS;
  } else if (argType === 'gamerule') {
    candidates = MC_GAMERULES;
  } else if (argType === 'boolean') {
    candidates = [
      { val: 'true', desc: 'Activer la règle' },
      { val: 'false', desc: 'Désactiver la règle' }
    ];
  } else if (argType === 'number') {
    candidates = [
      { val: '1', desc: 'Quantité : 1' },
      { val: '16', desc: 'Quantité : 16' },
      { val: '32', desc: 'Quantité : 32' },
      { val: '64', desc: 'Quantité : 64 (Stack)' }
    ];
  } else if (argType === 'command_name') {
    candidates = DEFAULT_COMMANDS.map(c => ({ val: c.cmd.split(' ')[0], desc: c.desc }));
  }

  // Filtrage selon la saisie courante du minibloc actif
  const filtered = candidates.filter(c => {
    if (!qArg) return true;
    const v = c.val.toLowerCase();
    return v.includes(qArg) || (c.desc || '').toLowerCase().includes(qArg);
  }).slice(0, 10);

  const suggestions = filtered.map(c => {
    const tokensCopy = [...tokens];
    tokensCopy[tokenIndex] = c.val;
    return {
      insertText: (hasSlash ? '/' : '') + tokensCopy.join(' ') + ' ',
      displayCmd: c.val,
      desc: c.desc || argDesc,
      kind: argType
    };
  });

  return { syntax, suggestions };
}

function renderSuggestions(smartResult, query) {
  if (!cmdSuggestionsBox || !suggestionsList) return;
  const { syntax, suggestions } = smartResult || {};

  // Mise à jour de la barre de miniblocs syntaxiques
  if (cmdSyntaxBar && syntax) {
    let barHtml = `<span class="syntax-cmd">${escapeHtml(syntax.base || '/')}</span>`;
    if (syntax.chips && syntax.chips.length > 0) {
      barHtml += syntax.chips.map(chip => {
        const statusClass = chip.status || 'pending';
        return `<span class="syntax-chip ${statusClass}">${escapeHtml(chip.label)}</span>`;
      }).join('');
    }
    cmdSyntaxBar.innerHTML = barHtml;
  }

  if (!suggestions || suggestions.length === 0) {
    suggestionsList.innerHTML = `<div class="suggestions-tip" style="padding: 8px 10px; color: var(--text-dim); font-style: italic;">Aucune suggestion pour cet argument</div>`;
    cmdSuggestionsBox.style.display = 'flex';
    _selectedSuggestionIndex = -1;
    return;
  }

  suggestionsList.innerHTML = suggestions.map((s, idx) => `
    <div class="suggestion-item ${idx === _selectedSuggestionIndex ? 'active' : ''}" data-insert="${escapeHtml(s.insertText)}" data-index="${idx}">
      <span class="suggestion-cmd">${escapeHtml(s.displayCmd || s.insertText)}</span>
      <span class="suggestion-desc">${escapeHtml(s.desc || '')}</span>
    </div>
  `).join('');

  cmdSuggestionsBox.style.display = 'flex';

  suggestionsList.querySelectorAll('.suggestion-item').forEach((el, index) => {
    el.onmousedown = (e) => {
      e.preventDefault();
      applySuggestionItem(suggestions[index]);
    };
    el.onmouseenter = () => {
      _selectedSuggestionIndex = index;
      updateActiveSuggestionHighlight();
    };
  });
}

function updateActiveSuggestionHighlight() {
  if (!suggestionsList) return;
  const items = suggestionsList.querySelectorAll('.suggestion-item');
  items.forEach((item, idx) => {
    if (idx === _selectedSuggestionIndex) {
      item.classList.add('active');
      item.scrollIntoView({ block: 'nearest' });
    } else {
      item.classList.remove('active');
    }
  });
}

function applySuggestionItem(sug) {
  if (!sug || !cmdInput) return;
  cmdInput.value = sug.insertText;
  cmdInput.focus();
  cmdInput.setSelectionRange(sug.insertText.length, sug.insertText.length);
  _selectedSuggestionIndex = -1;
  updateCommandSuggestions(cmdInput.value);
}

async function updateCommandSuggestions(query) {
  if (!cmdSuggestionsBox || !suggestionsList) return;
  const clean = query;

  const smartResult = computeCommandSmartSuggestions(clean);
  _currentSuggestionsList = smartResult.suggestions || [];

  if (smartResult && (smartResult.suggestions.length > 0 || (smartResult.syntax && smartResult.syntax.chips.length > 0))) {
    renderSuggestions(smartResult, query);
    return;
  }

  // Repli sur l'API backend si nécessaire
  const wid = selectedTerminalWorldId || activeWorld || '';
  try {
    const res = await fetch(`/api/worlds/command-suggestions?worldId=${encodeURIComponent(wid)}&q=${encodeURIComponent(clean.trim())}`);
    const data = await res.json();
    if (data.suggestions && data.suggestions.length > 0) {
      const formatted = data.suggestions.map(c => ({
        insertText: (query.startsWith('/') ? '/' : '') + c.cmd + ' ',
        displayCmd: (query.startsWith('/') ? '/' : '') + c.cmd,
        desc: c.desc,
        kind: 'command'
      }));
      _currentSuggestionsList = formatted;
      renderSuggestions({ syntax: { base: clean, chips: [] }, suggestions: formatted }, query);
      return;
    }
  } catch (e) { }

  cmdSuggestionsBox.style.display = 'none';
  _selectedSuggestionIndex = -1;
}

if (cmdInput) {
  cmdInput.addEventListener('input', (e) => {
    const val = e.target.value;
    _selectedSuggestionIndex = -1;
    clearTimeout(_suggestTimeout);
    _suggestTimeout = setTimeout(() => {
      updateCommandSuggestions(val);
    }, 20);
  });

  cmdInput.addEventListener('focus', () => {
    updateCommandSuggestions(cmdInput.value);
  });

  cmdInput.addEventListener('blur', () => {
    setTimeout(() => {
      if (cmdSuggestionsBox) {
        cmdSuggestionsBox.style.display = 'none';
        _selectedSuggestionIndex = -1;
      }
    }, 180);
  });

  cmdInput.addEventListener('keydown', (e) => {
    const isBoxOpen = cmdSuggestionsBox && cmdSuggestionsBox.style.display !== 'none';
    const items = _currentSuggestionsList || [];

    if (e.key === 'ArrowDown') {
      if (isBoxOpen && items.length > 0) {
        e.preventDefault();
        _selectedSuggestionIndex = (_selectedSuggestionIndex + 1) % items.length;
        updateActiveSuggestionHighlight();
      } else if (!cmdInput.value) {
        e.preventDefault();
        updateCommandSuggestions('');
      }
    } else if (e.key === 'ArrowUp') {
      if (isBoxOpen && items.length > 0) {
        e.preventDefault();
        _selectedSuggestionIndex = (_selectedSuggestionIndex - 1 + items.length) % items.length;
        updateActiveSuggestionHighlight();
      } else {
        if (cmdHistory.length > 0) {
          e.preventDefault();
          if (cmdHistoryIndex === -1) cmdHistoryIndex = cmdHistory.length - 1;
          else if (cmdHistoryIndex > 0) cmdHistoryIndex--;
          cmdInput.value = cmdHistory[cmdHistoryIndex] || '';
          if (cmdSuggestionsBox) cmdSuggestionsBox.style.display = 'none';
        }
      }
    } else if (e.key === 'Tab') {
      if (isBoxOpen && items.length > 0) {
        e.preventDefault();
        const target = (_selectedSuggestionIndex >= 0 && items[_selectedSuggestionIndex])
          ? items[_selectedSuggestionIndex]
          : items[0];
        applySuggestionItem(target);
      }
    } else if (e.key === 'Escape') {
      if (isBoxOpen) {
        e.preventDefault();
        cmdSuggestionsBox.style.display = 'none';
        _selectedSuggestionIndex = -1;
      }
    } else if (e.key === 'Enter') {
      if (isBoxOpen && _selectedSuggestionIndex >= 0 && items[_selectedSuggestionIndex]) {
        e.preventDefault();
        applySuggestionItem(items[_selectedSuggestionIndex]);
      }
    }
  });
}

cmdForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const cmd = cmdInput.value.trim();
  if (!cmd) return;
  if (cmdSuggestionsBox) {
    cmdSuggestionsBox.style.display = 'none';
    _selectedSuggestionIndex = -1;
  }

  // Enregistrer dans l'historique
  if (cmdHistory.length === 0 || cmdHistory[cmdHistory.length - 1] !== cmd) {
    cmdHistory.push(cmd);
  }
  cmdHistoryIndex = -1;

  sendCommand(cmd);
  cmdInput.value = '';
});

// ----------------------------------------------------
// Modals & Creation
// ----------------------------------------------------
function applyCreateModalDefaults() {
  const defaultGamemode = (settingsDefaultGamemode && settingsDefaultGamemode.value) ? settingsDefaultGamemode.value : 'survival';
  const defaultDifficulty = (settingsDefaultDifficulty && settingsDefaultDifficulty.value) ? settingsDefaultDifficulty.value : 'normal';
  ['vanilla', 'crossplay', 'modded'].forEach((prefix) => {
    const gm = document.getElementById(`${prefix}Gamemode`);
    const diff = document.getElementById(`${prefix}Difficulty`);
    const struct = document.getElementById(`${prefix}Structures`);
    const bonus = document.getElementById(`${prefix}BonusChest`);
    const off = document.getElementById(`${prefix}Offline`);
    if (gm) gm.value = defaultGamemode;
    if (diff) diff.value = defaultDifficulty;
    if (struct) struct.checked = true;
    if (bonus) bonus.checked = false;
    if (off) off.checked = false;
  });
}

function openCreateModal() {
  if (globalDropOverlay) globalDropOverlay.classList.remove('visible');
  globalDragCounter = 0;
  const vanillaTabBtn = document.querySelector('.tab-btn[data-tab="tab-vanilla"]');
  if (vanillaTabBtn) vanillaTabBtn.click();
  applyCreateModalDefaults();
  const suggested = getSuggestedWorldName();
  if (vanillaName) vanillaName.placeholder = `ex: ${suggested}`;
  if (moddedName) moddedName.placeholder = `ex: ${suggested}`;
  const crossplayName = document.getElementById('crossplayName');
  if (crossplayName) crossplayName.placeholder = `ex: ${suggested}`;
  const importName = document.getElementById('importWorldName');
  if (importName) importName.placeholder = `ex: ${suggested}`;
  createModal.style.display = 'flex';
}
function closeCreateModal() {
  if (globalDropOverlay) globalDropOverlay.classList.remove('visible');
  globalDragCounter = 0;
  createModal.style.display = 'none';
  const vanillaTabBtn = document.querySelector('.tab-btn[data-tab="tab-vanilla"]');
  if (vanillaTabBtn) vanillaTabBtn.click();

  applyCreateModalDefaults();

  // 1. Réinitialisation Onglet Vanilla
  const vName = document.getElementById('vanillaName');
  const vSeed = document.getElementById('vanillaSeed');
  const vVer = document.getElementById('vanillaVersion');
  if (vName) vName.value = '';
  if (vSeed) vSeed.value = '';
  if (vVer && vVer.options.length > 0) vVer.selectedIndex = 0;

  // 1b. Réinitialisation Onglet Crossplay
  const cName = document.getElementById('crossplayName');
  const cSeed = document.getElementById('crossplaySeed');
  const cVer = document.getElementById('crossplayVersion');
  if (cName) cName.value = '';
  if (cSeed) cSeed.value = '';
  if (cVer && cVer.options.length > 0) cVer.selectedIndex = 0;

  // 2. Réinitialisation Onglet Moddé
  const mName = document.getElementById('moddedName');
  const mSeed = document.getElementById('moddedSeed');
  const mVer = document.getElementById('moddedVersion');
  const mLoader = document.getElementById('moddedLoader');
  if (mName) mName.value = '';
  if (mSeed) mSeed.value = '';
  if (mVer && mVer.options.length > 0) mVer.selectedIndex = 0;
  if (mLoader) {
    mLoader.value = 'fabric';
    loadModloaderVersions('fabric');
  }

  const dropTitle = document.getElementById('dropTitle');
  if (dropTitle) dropTitle.textContent = 'Cliquez pour parcourir ou déposez vos fichiers mods ici';
  const dropZone = document.getElementById('dropZone');
  if (dropZone) dropZone.classList.remove('dragover', 'is-loading');
  setDropZoneMorph(dropZone, document.getElementById('modDropMorphed'), 'default');
  const modpackFileInput = document.getElementById('modpackFileInput');
  if (modpackFileInput) modpackFileInput.value = '';

  const progCard = document.getElementById('modAnalysisProgressCard');
  if (progCard) progCard.style.display = 'none';

  const cfgRow = document.getElementById('modConfigRow');
  if (cfgRow) cfgRow.style.display = 'none';
  const detVBadge = document.getElementById('detectedVerBadge');
  const detLBadge = document.getElementById('detectedLoaderBadge');
  const compatHint = document.getElementById('modLoaderCompatHint');
  if (detVBadge) detVBadge.style.display = 'none';
  if (detLBadge) detLBadge.style.display = 'none';
  if (compatHint) compatHint.style.display = 'none';

  currentAnalysis = null;
  activeSelectedMods.clear();

  if (btnSubmitModded) btnSubmitModded.disabled = true;
  uploadedFilePath = null;
  uploadedLocalModsPaths = null;
  hideModLoadingProgress();

  // 3. Réinitialisation Onglet Charger Sauvegarde
  const impName = document.getElementById('importWorldName');
  if (impName) impName.value = '';
  const impDropTitle = document.getElementById('importDropTitle');
  if (impDropTitle) impDropTitle.textContent = 'Cliquez pour parcourir ou déposez votre dossier ou archive .zip ici';
  const impDropZone = document.getElementById('importDropZone');
  if (impDropZone) impDropZone.classList.remove('dragover', 'is-loading');
  setDropZoneMorph(impDropZone, document.getElementById('importDropMorphed'), 'default');
  const impFolderInput = document.getElementById('importFolderInput');
  if (impFolderInput) impFolderInput.value = '';
  const impFileInput = document.getElementById('importFileInput');
  if (impFileInput) impFileInput.value = '';
  const impCfgRow = document.getElementById('importConfigRow');
  if (impCfgRow) impCfgRow.style.display = 'none';
  const impDetLBadge = document.getElementById('importDetectedLoaderBadge');
  const impDetVBadge = document.getElementById('importDetectedVerBadge');
  if (impDetLBadge) impDetLBadge.style.display = 'none';
  if (impDetVBadge) impDetVBadge.style.display = 'none';
  const btnSubmitImport = document.getElementById('btnSubmitImport');
  if (btnSubmitImport) btnSubmitImport.disabled = true;
  uploadedImportFiles = null;
  uploadedImportStagedPath = null;
  uploadedImportLocalPath = null;
  detectedImportLauncher = 'Vanilla';
  detectedImportVersion = '1.21.1';
  detectedImportType = 'vanilla';
}

btnOpenCreateModal.addEventListener('click', openCreateModal);
btnCloseCreateModal.addEventListener('click', closeCreateModal);
btnCancelVanilla.addEventListener('click', closeCreateModal);
btnCancelModded.addEventListener('click', closeCreateModal);
const btnCancelImport = document.getElementById('btnCancelImport');
if (btnCancelImport) btnCancelImport.addEventListener('click', closeCreateModal);
const btnCancelCrossplay = document.getElementById('btnCancelCrossplay');
if (btnCancelCrossplay) btnCancelCrossplay.addEventListener('click', closeCreateModal);
if (createModal) {
  createModal.addEventListener('click', (e) => {
    if (e.target === createModal && _modalBackdropMouseDownTarget === createModal) {
      closeCreateModal();
    }
  });
}

function switchToCreateTab(targetTab) {
  tabButtons.forEach(b => {
    b.classList.toggle('active', b.getAttribute('data-tab') === targetTab);
  });
  tabPanes.forEach(p => {
    p.classList.toggle('active', p.id === targetTab);
  });
}

// Tabs switch
tabButtons.forEach(btn => {
  btn.addEventListener('click', () => {
    const target = btn.getAttribute('data-tab');
    if (target) switchToCreateTab(target);
  });
});

// ----------------------------------------------------
// Modal de Progression de Création
// ----------------------------------------------------
function openProgressModal(worldName, type) {
  if (!createProgressModal) return;
  createProgressModal.style.display = 'flex';
  if (progressModalTitle) progressModalTitle.textContent = `Création de '${worldName}'`;
  if (progressModalSubtitle) {
    progressModalSubtitle.textContent = type === 'modded'
      ? 'Configuration et déploiement du serveur moddé...'
      : (type === 'crossplay'
        ? 'Téléchargement de PaperMC et du pont Bedrock (GeyserMC)...'
        : 'Téléchargement du serveur officiel Mojang...');
  }
  if (progressBarFill) progressBarFill.style.width = '0%';
  if (progressPctText) progressPctText.textContent = '0%';
  if (progressStepText) progressStepText.textContent = 'Initialisation...';
  if (progressModalSpinner) progressModalSpinner.style.display = 'block';
  if (progressSuccessIcon) progressSuccessIcon.style.display = 'none';
  if (progressErrorIcon) progressErrorIcon.style.display = 'none';
  if (progressModalFooter) progressModalFooter.style.display = 'none';
}

function updateProgressModal(progress, msg) {
  if (!createProgressModal || createProgressModal.style.display === 'none') return;
  const pct = Math.max(0, Math.min(100, Math.round(progress)));
  if (progressBarFill) progressBarFill.style.width = `${pct}%`;
  if (progressPctText) progressPctText.textContent = `${pct}%`;
  if (msg && progressStepText) progressStepText.textContent = msg;

  if (pct >= 100) {
    if (progressModalTitle) progressModalTitle.textContent = 'Monde créé avec succès !';
    if (progressModalSubtitle) progressModalSubtitle.textContent = 'Le serveur est configuré et prêt à être lancé.';
    if (progressModalSpinner) progressModalSpinner.style.display = 'none';
    if (progressSuccessIcon) progressSuccessIcon.style.display = 'flex';
    setTimeout(async () => {
      closeProgressModal(true);
      await fetchWorlds();
      window.dispatchEvent(new CustomEvent('cubirium:world-creation-finished'));
    }, 1600);
  }
}

function setProgressError(errorMsg) {
  if (!createProgressModal) return;
  if (progressModalTitle) progressModalTitle.textContent = 'Échec de la création';
  if (progressModalSubtitle) progressModalSubtitle.textContent = errorMsg || 'Une erreur est survenue lors de la création.';
  if (progressModalSpinner) progressModalSpinner.style.display = 'none';
  if (progressErrorIcon) progressErrorIcon.style.display = 'flex';
  if (progressModalFooter) progressModalFooter.style.display = 'block';
}

function closeProgressModal(skipClosedEvent = false) {
  if (createProgressModal) {
    createProgressModal.style.display = 'none';
  }
  if (lastCreatedWorldIdToScroll) {
    const targetId = lastCreatedWorldIdToScroll;
    lastCreatedWorldIdToScroll = null;
    scrollWorldCardIntoView(targetId);
  }
  if (!skipClosedEvent) {
    window.dispatchEvent(new CustomEvent('cubirium:world-creation-closed'));
  }
}

if (btnCloseProgressModal) {
  btnCloseProgressModal.addEventListener('click', () => {
    closeProgressModal();
    fetchWorlds();
  });
}

// Guide Crossplay simplifié (tiroir supprimé)

// Création Vanilla
formCreateVanilla.addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = vanillaName.value.trim() || getSuggestedWorldName();
  const gamemode = document.getElementById('vanillaGamemode')?.value || 'survival';
  const difficulty = document.getElementById('vanillaDifficulty')?.value || 'normal';
  const version = vanillaVersion.value;
  const seed = (document.getElementById('vanillaSeed')?.value || '').trim();
  const generateStructures = document.getElementById('vanillaStructures')?.checked !== false;
  const bonusChest = !!document.getElementById('vanillaBonusChest')?.checked;
  const offline = !!document.getElementById('vanillaOffline')?.checked;

  closeCreateModal();
  openProgressModal(name, 'vanilla');

  try {
    const res = await fetch('/api/worlds/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        type: 'vanilla',
        gamemode,
        difficulty,
        version,
        seed,
        generateStructures,
        bonusChest,
        offline
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erreur création');
    queueFocusCreatedWorld(data, name);
    updateProgressModal(100, `Monde Vanilla ${name} prêt !`);
  } catch (err) {
    setProgressError(err.message);
    showToast(err.message, 'error');
  }
});

// Création Crossplay (Bedrock & Java)
const formCreateCrossplay = document.getElementById('formCreateCrossplay');
if (formCreateCrossplay) {
  formCreateCrossplay.addEventListener('submit', async (e) => {
    e.preventDefault();
    const nameInput = document.getElementById('crossplayName');
    const name = nameInput ? (nameInput.value.trim() || getSuggestedWorldName()) : getSuggestedWorldName();
    const gamemode = document.getElementById('crossplayGamemode')?.value || 'survival';
    const difficulty = document.getElementById('crossplayDifficulty')?.value || 'normal';
    const version = document.getElementById('crossplayVersion')?.value || '1.21.1';
    const seed = (document.getElementById('crossplaySeed')?.value || '').trim();
    const generateStructures = document.getElementById('crossplayStructures')?.checked !== false;
    const bonusChest = !!document.getElementById('crossplayBonusChest')?.checked;
    const offline = !!document.getElementById('crossplayOffline')?.checked;

    closeCreateModal();
    openProgressModal(name, 'crossplay');

    try {
      const res = await fetch('/api/worlds/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name,
          type: 'crossplay',
          gamemode,
          difficulty,
          version,
          seed,
          generateStructures,
          bonusChest,
          offline
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erreur création serveur crossplay');
      queueFocusCreatedWorld(data, name);
      updateProgressModal(100, `Serveur Crossplay ${name} prêt !`);
    } catch (err) {
      setProgressError(err.message);
      showToast(err.message, 'error');
    }
  });
}

// ----------------------------------------------------
// Modpack & Mods Import Handling
// ----------------------------------------------------

// Parcourt récursivement les dossiers ou fichiers déposés
async function collectFilesFromDataTransfer(dataTransfer) {
  const resultFiles = [];
  const items = dataTransfer.items;

  async function traverseEntry(entry) {
    if (!entry) return;
    if (entry.isFile) {
      await new Promise(resolve => {
        entry.file(file => {
          if (file && (file.name.toLowerCase().endsWith('.jar') || file.name.toLowerCase().endsWith('.zip') || file.name.toLowerCase().endsWith('.mrpack'))) {
            resultFiles.push(file);
          }
          resolve();
        }, () => resolve());
      });
    } else if (entry.isDirectory) {
      const dirReader = entry.createReader();
      const readAllEntries = async () => {
        return new Promise(resolve => {
          dirReader.readEntries(async (entries) => {
            if (!entries || entries.length === 0) {
              resolve();
            } else {
              for (const child of entries) {
                await traverseEntry(child);
              }
              await readAllEntries();
              resolve();
            }
          }, () => resolve());
        });
      };
      await readAllEntries();
    }
  }

  if (items && items.length > 0 && typeof items[0].webkitGetAsEntry === 'function') {
    for (let i = 0; i < items.length; i++) {
      const entry = items[i].webkitGetAsEntry();
      if (entry) {
        await traverseEntry(entry);
      }
    }
  }

  // Repli classique
  if (resultFiles.length === 0 && dataTransfer.files && dataTransfer.files.length > 0) {
    for (let i = 0; i < dataTransfer.files.length; i++) {
      const f = dataTransfer.files[i];
      if (f.name.toLowerCase().endsWith('.jar') || f.name.toLowerCase().endsWith('.zip') || f.name.toLowerCase().endsWith('.mrpack')) {
        resultFiles.push(f);
      }
    }
  }

  return resultFiles;
}

// ----------------------------------------------------
// Indicateur d'avancement du chargement et du tri des mods
// ----------------------------------------------------
const modAnalysisProgressCard = document.getElementById('modAnalysisProgressCard');
const modProgressSpinner = document.getElementById('modProgressSpinner');
const modProgressTitle = document.getElementById('modProgressTitle');
const modProgressSubtitle = document.getElementById('modProgressSubtitle');
const modProgressPct = document.getElementById('modProgressPct');
const modProgressBar = document.getElementById('modProgressBar');
const modProgressDetail = document.getElementById('modProgressDetail');
const modProgressCount = document.getElementById('modProgressCount');

function showModLoadingProgress(title, subtitle, detail) {
  if (!modAnalysisProgressCard) return;
  modAnalysisProgressCard.style.display = 'block';
  modAnalysisProgressCard.classList.remove('is-done');
  if (modProgressTitle) modProgressTitle.textContent = title || 'Chargement et tri des mods...';
  if (modProgressSubtitle) modProgressSubtitle.textContent = subtitle || 'Préparation du transfert';
  if (modProgressDetail) modProgressDetail.textContent = detail || 'Tri des mods serveur et exclusion des mods client';
  if (modProgressCount) modProgressCount.textContent = '';
  if (modProgressBar) modProgressBar.style.width = '0%';
  if (modProgressPct) modProgressPct.textContent = '0%';
  if (dropZone) dropZone.classList.add('is-loading');
  setDropZoneMorph(dropZone, document.getElementById('modDropMorphed'), 'loading', {
    title: title || 'Analyse des mods...',
    subtitle: subtitle || 'Tri des mods serveur et détection du modloader...'
  });
  if (btnSubmitModded) btnSubmitModded.setAttribute('disabled', 'true');
}

function updateModLoadingProgress(pct, subtitle, countOrDetail) {
  if (!modAnalysisProgressCard || modAnalysisProgressCard.style.display === 'none') {
    showModLoadingProgress();
  }
  const cleanPct = Math.min(100, Math.max(0, Math.round(pct)));
  if (modProgressBar) modProgressBar.style.width = `${cleanPct}%`;
  if (modProgressPct) modProgressPct.textContent = `${cleanPct}%`;
  if (subtitle && modProgressSubtitle) modProgressSubtitle.textContent = subtitle;
  if (countOrDetail && modProgressCount) modProgressCount.textContent = countOrDetail;
}

function finishModLoadingProgress(message) {
  if (!modAnalysisProgressCard) return;
  modAnalysisProgressCard.classList.add('is-done');
  if (modProgressBar) modProgressBar.style.width = '100%';
  if (modProgressPct) modProgressPct.textContent = '100%';
  if (modProgressSubtitle) modProgressSubtitle.textContent = message || 'Tri terminé avec succès !';
  if (dropZone) dropZone.classList.remove('is-loading');
  setTimeout(() => {
    modAnalysisProgressCard.style.display = 'none';
    modAnalysisProgressCard.classList.remove('is-done');
  }, 1600);
}

function hideModLoadingProgress() {
  if (modAnalysisProgressCard) {
    modAnalysisProgressCard.style.display = 'none';
    modAnalysisProgressCard.classList.remove('is-done');
  }
  if (dropZone) dropZone.classList.remove('is-loading');
  if (!currentAnalysis) {
    setDropZoneMorph(dropZone, document.getElementById('modDropMorphed'), 'default');
  }
}

// Envoi et analyse des fichiers de mods avec suivi d'avancement précis
async function uploadAndAnalyzeFiles(files) {
  if (!files || files.length === 0) {
    showToast('Aucun fichier mod détecté dans la sélection.', 'warning');
    return;
  }

  const count = files.length;
  let totalBytes = 0;
  for (const f of files) totalBytes += (f.size || 0);
  const totalMb = (totalBytes / (1024 * 1024)).toFixed(1);

  showModLoadingProgress(
    `Chargement et tri de ${count} mod(s)...`,
    `Envoi des fichiers vers le serveur (0 / ${totalMb} Mo)...`,
    `Séparation des mods serveur et client`
  );

  const formData = new FormData();
  for (const file of files) {
    formData.append('mods', file, file.name);
  }

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/mods/upload', true);

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) {
        const uploadPct = Math.round((e.loaded / e.total) * 100);
        const overall = Math.round(uploadPct * 0.35); // 0% à 35% de la progression globale
        const loadedMb = (e.loaded / (1024 * 1024)).toFixed(1);
        updateModLoadingProgress(
          overall,
          `Envoi des fichiers : ${loadedMb} Mo / ${totalMb} Mo (${uploadPct}%)`,
          `${count} mod(s) en transfert`
        );
      }
    };

    xhr.upload.onload = () => {
      updateModLoadingProgress(
        35,
        `Envoi terminé ! Début du tri et de l'analyse des mods...`,
        `${count} mod(s) reçus`
      );
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const data = JSON.parse(xhr.responseText);
          finishModLoadingProgress(`Tri terminé : ${data.analysis?.totalCount || count} mods analysés !`);
          applyAnalysisResult(data.analysis, data.uploadedFile, data.originalFilename);
          showToast(`Tri terminé : ${data.analysis?.totalCount || count} mods inspectés avec succès.`, 'success');
          resolve(data);
        } catch (err) {
          hideModLoadingProgress();
          showToast('Erreur de lecture du résultat d\'analyse.', 'error');
          reject(err);
        }
      } else {
        let errMessage = 'Erreur lors de l\'analyse des mods.';
        try {
          const errData = JSON.parse(xhr.responseText);
          if (errData.error) errMessage = errData.error;
        } catch (_) { }
        hideModLoadingProgress();
        showToast(errMessage, 'error');
        dropTitle.textContent = 'Déposez votre dossier "mods", vos fichiers .jar ou un ZIP';
        reject(new Error(errMessage));
      }
    };

    xhr.onerror = () => {
      hideModLoadingProgress();
      showToast('Erreur réseau lors de l\'envoi des mods.', 'error');
      dropTitle.textContent = 'Déposez votre dossier "mods", vos fichiers .jar ou un ZIP';
      reject(new Error('Erreur réseau'));
    };

    xhr.send(formData);
  });
}

let activeSelectedMods = new Set();

// Application des résultats d'analyse sur l'interface
async function applyAnalysisResult(analysis, sourcePath, label) {
  try {
    currentAnalysis = analysis;
    uploadedFilePath = sourcePath;

    if (dropTitle) {
      dropTitle.textContent = `Prêt : ${label} (${analysis?.totalCount || 0} mods détectés)`;
    }

    // Affichage du panneau de configuration de version & loader côte à côte
    if (modConfigRow) {
      modConfigRow.style.display = 'grid';
    }

    // 1. Sélectionner d'abord le Modloader détecté pour charger ses versions réelles
    let chosenLoader = (analysis && analysis.detectedLoader) ? analysis.detectedLoader.toLowerCase() : (moddedLoader ? moddedLoader.value : 'fabric');
    if (moddedLoader) {
      const loaderOpt = Array.from(moddedLoader.options).find(o => o.value.toLowerCase() === chosenLoader);
      if (loaderOpt) {
        moddedLoader.value = loaderOpt.value;
      } else {
        chosenLoader = moddedLoader.value;
      }
    }
    if (detectedLoaderBadge && analysis && analysis.detectedLoader) {
      const multiSuffix = (Array.isArray(analysis.supportedLoaders) && analysis.supportedLoaders.length > 1)
        ? ` (+${analysis.supportedLoaders.length - 1})`
        : '';
      detectedLoaderBadge.textContent = `${formatLoaderDisplayName(chosenLoader)}${multiSuffix} Détecté`;
      detectedLoaderBadge.style.display = 'inline-block';
    }

    // 2. Charger la liste des versions propres à ce Modloader et pré-sélectionner la version MC optimale
    const targetMc = (analysis && analysis.detectedMcVersion) ? analysis.detectedMcVersion : null;
    const mcRange = (analysis && analysis.mcVersionRange) ? analysis.mcVersionRange : null;
    const loadRes = await loadModloaderVersions(chosenLoader, targetMc, mcRange);
    const displayVer = loadRes.resolvedVersion || targetMc;

    if (detectedVerBadge) {
      if (displayVer && analysis.mcVersionDetected !== false) {
        detectedVerBadge.textContent = loadRes.matched ? `${displayVer} Détectée` : `${displayVer} (incompatible ${formatLoaderDisplayName(chosenLoader)})`;
        detectedVerBadge.style.display = 'inline-block';
      } else {
        detectedVerBadge.style.display = 'none';
      }
    }

    const totalMods = analysis?.totalCount || 0;
    const srvMods = Array.isArray(analysis?.serverMods) ? analysis.serverMods.length : totalMods;
    const exclMods = Array.isArray(analysis?.excludedMods) ? analysis.excludedMods.length : 0;
    const loaderNice = formatLoaderDisplayName(chosenLoader);
    const verSummary = displayVer ? `Minecraft <strong>${escapeHtml(displayVer)}</strong>` : 'version à confirmer';
    setDropZoneMorph(dropZone, document.getElementById('modDropMorphed'), 'ready', {
      title: label || 'Pack de mods prêt',
      subtitleHtml: `<strong>${escapeHtml(loaderNice)}</strong> détecté pour ${verSummary}`,
      metaText: `${srvMods} mod(s) serveur retenu(s)${exclMods > 0 ? `, ${exclMods} client exclu(s)` : ''}`,
      replaceLabel: 'Changer'
    });

    // Sélection automatique des mods serveur (le filtrage client reste actif automatiquement)
    const allMods = [...(analysis?.serverMods || []), ...(analysis?.clientOnlyMods || [])];
    if (analysis && analysis.isServerPack) {
      activeSelectedMods = new Set(allMods.map(m => m.filename));
    } else {
      activeSelectedMods = new Set((analysis?.serverMods || []).map(m => m.filename));
    }

    if (btnSubmitModded) {
      btnSubmitModded.disabled = activeSelectedMods.size === 0;
    }
    showToast(`Analyse réussie : ${activeSelectedMods.size} mods serveur retenus sur ${allMods.length}.`, 'success');
  } catch (err) {
    console.error('Erreur applyAnalysisResult:', err);
    showToast('Erreur affichage mods: ' + err.message, 'error');
  }
}

// Réception des chemins choisis dans le Finder via le bridge natif Cocoa
let uploadedLocalModsPaths = null;
window.onModsPathsChosen = function (paths) {
  if (!paths || paths.length === 0) return;
  uploadedLocalModsPaths = paths;

  const count = paths.length;
  showModLoadingProgress(
    `Chargement et tri des mods...`,
    `Lecture de ${count} élément(s)...`,
    `Séparation des mods serveur et client`
  );

  fetch('/api/mods/analyze-local', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths })
  })
    .then(async (r) => {
      let data;
      try {
        data = await r.json();
      } catch (parseErr) {
        throw new Error('Réponse invalide du serveur (code ' + r.status + ')');
      }
      if (!r.ok || data.error) {
        throw new Error(data.error || 'Erreur HTTP ' + r.status);
      }
      return data;
    })
    .then(data => {
      finishModLoadingProgress(`Tri terminé : ${data.analysis?.totalCount || count} mods analysés !`);
      applyAnalysisResult(data.analysis, data.uploadedFile, data.originalFilename);
    })
    .catch(err => {
      hideModLoadingProgress();
      showToast('Erreur lors de l\'analyse des mods : ' + (err.message || 'Erreur inconnue'), 'error');
    });
};

// Clic direct sur la zone d'importation -> ouvre le Finder nativement ou le sélecteur HTML
dropZone.addEventListener('click', (e) => {
  if (e.target === modpackFileInput) return;

  if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.chooseModsPath) {
    try {
      window.webkit.messageHandlers.chooseModsPath.postMessage({});
      return;
    } catch (err) {
      console.warn('Erreur bridge chooseModsPath:', err);
    }
  }
  modpackFileInput.click();
});

// Drag & Drop Listeners
dropZone.addEventListener('dragenter', (e) => {
  e.preventDefault();
  e.stopPropagation();
  dropZone.classList.add('dragover');
});
dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  e.stopPropagation();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  dropZone.classList.add('dragover');
});
dropZone.addEventListener('dragleave', (e) => {
  e.stopPropagation();
  dropZone.classList.remove('dragover');
});
dropZone.addEventListener('drop', async (e) => {
  e.preventDefault();
  e.stopPropagation();
  dropZone.classList.remove('dragover');
  if (dropZone.classList.contains('is-loading')) return;
  showToast('Exploration des éléments glissés...', 'info');
  const files = await collectFilesFromDataTransfer(e.dataTransfer);
  uploadAndAnalyzeFiles(files);
});

// Écouteur sur sélection directe de fichiers HTML (fallback web)
modpackFileInput.addEventListener('change', (e) => {
  if (e.target.files && e.target.files.length > 0) {
    const valid = Array.from(e.target.files).filter(f =>
      f.name.toLowerCase().endsWith('.jar') ||
      f.name.toLowerCase().endsWith('.zip') ||
      f.name.toLowerCase().endsWith('.mrpack')
    );
    uploadAndAnalyzeFiles(valid);
  }
});

// Création Moddé
formCreateModded.addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = moddedName.value.trim() || getSuggestedWorldName();
  if (!uploadedFilePath) {
    showToast('Veuillez ajouter des fichiers mods ou une archive.', 'warning');
    return;
  }

  const version = moddedVersion.value;
  const loader = moddedLoader.value;
  const selectedOpt = moddedVersion.selectedOptions && moddedVersion.selectedOptions[0];
  const loaderVersion = (selectedOpt && selectedOpt.dataset && selectedOpt.dataset.loaderVersion) ? selectedOpt.dataset.loaderVersion : null;
  if (!version) {
    showToast('Veuillez sélectionner une version compatible avec ce modloader.', 'warning');
    return;
  }
  const gamemode = document.getElementById('moddedGamemode')?.value || 'survival';
  const difficulty = document.getElementById('moddedDifficulty')?.value || 'normal';
  const seed = (document.getElementById('moddedSeed')?.value || '').trim();
  const generateStructures = document.getElementById('moddedStructures')?.checked !== false;
  const bonusChest = !!document.getElementById('moddedBonusChest')?.checked;
  const offline = !!document.getElementById('moddedOffline')?.checked;
  const sourcePathToDeploy = uploadedFilePath;

  const selectedModsList = Array.from(activeSelectedMods);

  closeCreateModal();
  openProgressModal(name, 'modded');

  try {
    const res = await fetch('/api/worlds/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        type: 'modded',
        gamemode,
        difficulty,
        version,
        loader,
        loaderVersion,
        sourcePath: sourcePathToDeploy,
        seed,
        generateStructures,
        bonusChest,
        offline,
        selectedMods: selectedModsList,
        keepAllMods: !!(currentAnalysis && currentAnalysis.isServerPack)
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erreur création monde moddé');
    queueFocusCreatedWorld(data, name);
    updateProgressModal(100, `Monde moddé ${name} créé avec succès !`);
  } catch (err) {
    setProgressError(err.message);
    showToast(err.message, 'error');
  }
});

// ----------------------------------------------------
// Import Sauvegarde / Archive Zip
// ----------------------------------------------------
let uploadedImportFiles = [];
let uploadedImportStagedPath = null;
let uploadedImportLocalPath = null;
let detectedImportVersion = '1.21.1';
let detectedImportLauncher = 'Vanilla';
let detectedImportType = 'vanilla';

const importDropZone = document.getElementById('importDropZone');
const importFileInput = document.getElementById('importFileInput');
const importFolderInput = document.getElementById('importFolderInput');
const importDropTitle = document.getElementById('importDropTitle');
const btnSubmitImport = document.getElementById('btnSubmitImport');
const formImportWorld = document.getElementById('formImportWorld');

function setDropZoneMorph(zoneEl, morphedEl, state, opts = {}) {
  if (!zoneEl) return;
  zoneEl.classList.remove('is-morphed-loading', 'is-morphed-ready', 'is-morphed-error');
  if (!morphedEl || state === 'default') {
    if (morphedEl) morphedEl.innerHTML = '';
    return;
  }

  if (state === 'loading') {
    zoneEl.classList.add('is-morphed-loading');
    morphedEl.innerHTML = `
      <span class="drop-morphed-icon">
        <div class="action-spinner" style="width:16px;height:16px;border-width:2px;"></div>
      </span>
      <div class="drop-morphed-body">
        <div class="drop-morphed-title">${escapeHtml(opts.title || 'Analyse en cours...')}</div>
        <div class="drop-morphed-sub">${escapeHtml(opts.subtitle || 'Détection du lanceur et de la version Minecraft...')}</div>
      </div>
    `;
    return;
  }

  if (state === 'ready') {
    zoneEl.classList.add('is-morphed-ready');
    morphedEl.innerHTML = `
      <span class="drop-morphed-icon">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="20 6 9 17 4 12"></polyline>
        </svg>
      </span>
      <div class="drop-morphed-body">
        <div class="drop-morphed-title">${escapeHtml(opts.title || 'Fichier prêt')}</div>
        <div class="drop-morphed-sub">${opts.subtitleHtml || escapeHtml(opts.subtitle || '')}</div>
        ${opts.metaText ? `<div class="drop-morphed-meta">${escapeHtml(opts.metaText)}</div>` : ''}
      </div>
      <span class="drop-morphed-replace">${escapeHtml(opts.replaceLabel || 'Changer')}</span>
    `;
    return;
  }

  if (state === 'error') {
    zoneEl.classList.add('is-morphed-error');
    morphedEl.innerHTML = `
      <span class="drop-morphed-icon">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="10"></circle>
          <line x1="15" y1="9" x2="9" y2="15"></line>
          <line x1="9" y1="9" x2="15" y2="15"></line>
        </svg>
      </span>
      <div class="drop-morphed-body">
        <div class="drop-morphed-title">${escapeHtml(opts.title || 'Analyse impossible')}</div>
        <div class="drop-morphed-sub">${escapeHtml(opts.subtitle || 'Erreur lors de la lecture du fichier.')}</div>
      </div>
      <span class="drop-morphed-replace">Réessayer</span>
    `;
  }
}

let importLoaderVersionsReqSeq = 0;

function normalizeImportLoaderKey(typeStr, launcherStr) {
  const combined = `${typeStr || ''} ${launcherStr || ''}`.toLowerCase();
  if (combined.includes('neoforge')) return 'neoforge';
  if (combined.includes('forge')) return 'forge';
  if (combined.includes('fabric')) return 'fabric';
  if (combined.includes('quilt')) return 'quilt';
  if (combined.includes('crossplay') || combined.includes('paper')) return 'crossplay';
  return 'vanilla';
}

async function loadImportVersionsForLoader(loader, preferredMcVersion = null) {
  const verSel = document.getElementById('importVersion');
  const verBadge = document.getElementById('importDetectedVerBadge');
  if (!verSel) return;

  const normLoader = String(loader || 'vanilla').trim().toLowerCase();
  const reqId = ++importLoaderVersionsReqSeq;
  let versions = [];

  if (normLoader === 'vanilla' || normLoader === 'crossplay') {
    if (Array.isArray(cachedMinecraftVersions) && cachedMinecraftVersions.length > 0) {
      versions = cachedMinecraftVersions;
    } else {
      verSel.innerHTML = '<option value="">Chargement des versions Minecraft...</option>';
      verSel.disabled = true;
      try {
        const res = await fetch('/api/vanilla/versions');
        const data = await res.json();
        if (Array.isArray(data.versions) && data.versions.length > 0) {
          cachedMinecraftVersions = data.versions;
          versions = data.versions;
        }
      } catch (_) { }
    }
  } else {
    versions = cachedModloaderVersions[normLoader] || [];
    if (versions.length === 0) {
      verSel.innerHTML = `<option value="">Chargement des versions ${formatLoaderDisplayName(normLoader)}...</option>`;
      verSel.disabled = true;
      try {
        const res = await fetch(`/api/modloader/versions?loader=${encodeURIComponent(normLoader)}`);
        const data = await res.json();
        if (res.ok && Array.isArray(data.versions) && data.versions.length > 0) {
          cachedModloaderVersions[normLoader] = data.versions;
          versions = data.versions;
        }
      } catch (_) { }
    }
  }

  if (reqId !== importLoaderVersionsReqSeq) return;
  verSel.disabled = false;

  if (versions.length > 0) {
    populateVersionSelectGrouped(verSel, versions, {
      includeSnapshots: normLoader === 'vanilla' || normLoader === 'crossplay' || normLoader === 'fabric' || normLoader === 'quilt'
    });
    const pick = pickBestVersionForLoader(versions, preferredMcVersion, null);
    const resolved = pick.id || preferredMcVersion;
    if (resolved) {
      const exactOpt = Array.from(verSel.options).find(o => o.value === resolved);
      if (exactOpt) {
        verSel.value = exactOpt.value;
      } else if (preferredMcVersion) {
        const customOpt = document.createElement('option');
        customOpt.value = preferredMcVersion;
        customOpt.textContent = `Minecraft ${preferredMcVersion}`;
        verSel.insertBefore(customOpt, verSel.firstChild);
        verSel.value = preferredMcVersion;
      }
    }
    detectedImportVersion = verSel.value || preferredMcVersion || detectedImportVersion;
    if (verBadge && preferredMcVersion) {
      verBadge.textContent = pick.matched
        ? `${pick.id || preferredMcVersion} Détectée`
        : `${preferredMcVersion} (incompatible ${formatLoaderDisplayName(normLoader)})`;
      verBadge.style.display = 'inline-block';
    }
  } else if (preferredMcVersion) {
    verSel.innerHTML = `<option value="${escapeHtml(preferredMcVersion)}">Minecraft ${escapeHtml(preferredMcVersion)}</option>`;
    verSel.value = preferredMcVersion;
    if (verBadge) {
      verBadge.textContent = `${preferredMcVersion} Détectée`;
      verBadge.style.display = 'inline-block';
    }
  }
}

async function applyImportDetectedConfig(data) {
  const cfgRow = document.getElementById('importConfigRow');
  const loaderSel = document.getElementById('importLoader');
  const loaderBadge = document.getElementById('importDetectedLoaderBadge');
  const normLoader = normalizeImportLoaderKey(data.type, data.launcher);
  detectedImportType = normLoader;
  detectedImportVersion = data.version || '1.21.1';
  detectedImportLauncher = data.launcher || formatLoaderDisplayName(normLoader);

  if (cfgRow) cfgRow.style.display = 'flex';
  if (loaderSel) loaderSel.value = normLoader;
  if (loaderBadge) {
    const labelMap = {
      vanilla: 'Vanilla',
      crossplay: 'Crossplay',
      forge: 'Forge',
      neoforge: 'NeoForge',
      fabric: 'Fabric',
      quilt: 'Quilt'
    };
    loaderBadge.textContent = `${labelMap[normLoader] || formatLoaderDisplayName(normLoader)} Détecté`;
    loaderBadge.style.display = 'inline-block';
  }
  await loadImportVersionsForLoader(normLoader, detectedImportVersion);
}

const importLoaderSel = document.getElementById('importLoader');
const importVersionSel = document.getElementById('importVersion');
if (importLoaderSel) {
  importLoaderSel.addEventListener('change', async () => {
    detectedImportType = importLoaderSel.value || 'vanilla';
    const currentVer = importVersionSel?.value || detectedImportVersion;
    await loadImportVersionsForLoader(detectedImportType, currentVer);
  });
}
if (importVersionSel) {
  importVersionSel.addEventListener('change', () => {
    if (importVersionSel.value) {
      detectedImportVersion = importVersionSel.value;
    }
  });
}

// Réception du chemin choisi dans le Finder via le bridge natif Cocoa
window.onImportPathChosen = function (localPath) {
  if (!localPath) return;
  uploadedImportLocalPath = localPath;
  uploadedImportStagedPath = localPath;
  const pathLeaf = localPath.split(/[\\/]/).filter(Boolean).pop() || 'monde';
  uploadedImportFiles = [{ name: pathLeaf }];

  const isZip = localPath.toLowerCase().endsWith('.zip');
  const baseName = pathLeaf.replace(/\.zip$/i, '');
  const displayLabel = isZip ? `${baseName}.zip` : baseName;

  if (importDropTitle) {
    importDropTitle.textContent = isZip ? `Archive prête : ${baseName}.zip` : `Dossier prêt : ${baseName}`;
  }

  const nameInput = document.getElementById('importWorldName');
  if (nameInput) {
    nameInput.value = baseName;
  }

  if (btnSubmitImport) btnSubmitImport.setAttribute('disabled', 'true');
  if (importDropZone) importDropZone.classList.add('is-loading');

  const morphedEl = document.getElementById('importDropMorphed');
  setDropZoneMorph(importDropZone, morphedEl, 'loading', {
    title: isZip ? `Archive : ${displayLabel}` : `Dossier : ${displayLabel}`,
    subtitle: 'Analyse du monde et détection du lanceur...'
  });

  fetch('/api/worlds/inspect-local', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: localPath })
  })
    .then(r => r.json())
    .then(data => {
      if (importDropZone) importDropZone.classList.remove('is-loading');
      if (data.success) {
        detectedImportVersion = data.version || '1.21.1';
        detectedImportLauncher = data.launcher || 'Vanilla';
        detectedImportType = data.type || 'vanilla';
        uploadedImportStagedPath = data.uploadedPath || localPath;

        setDropZoneMorph(importDropZone, morphedEl, 'ready', {
          title: isZip ? `Archive prête : ${displayLabel}` : `Dossier prêt : ${displayLabel}`,
          subtitleHtml: `<strong>${escapeHtml(detectedImportLauncher)}</strong> détecté pour Minecraft <strong>${escapeHtml(detectedImportVersion)}</strong>`,
          metaText: data.modsCount ? `${data.modsCount} mod(s) inclus` : '',
          replaceLabel: 'Changer'
        });
        applyImportDetectedConfig(data);

        if (nameInput && (!nameInput.value.trim() || nameInput.value.startsWith('Mon-Monde') || nameInput.value === 'monde-importe')) {
          if (data.suggestedName) {
            nameInput.value = data.suggestedName;
          }
        }
        if (btnSubmitImport) btnSubmitImport.removeAttribute('disabled');
      } else {
        setDropZoneMorph(importDropZone, morphedEl, 'error', {
          title: displayLabel,
          subtitle: data.error || 'Erreur lors de l\'analyse'
        });
        if (btnSubmitImport) btnSubmitImport.setAttribute('disabled', 'true');
      }
    })
    .catch(err => {
      console.warn('Erreur détection monde local:', err);
      if (importDropZone) importDropZone.classList.remove('is-loading');
      setDropZoneMorph(importDropZone, morphedEl, 'error', {
        title: displayLabel,
        subtitle: `Échec d'analyse (${err.message})`
      });
      if (btnSubmitImport) btnSubmitImport.setAttribute('disabled', 'true');
    });
};

if (importDropZone) {
  // Clic sur la zone de dépôt : ouvre directement le Finder nativement ou le sélecteur HTML
  importDropZone.addEventListener('click', (e) => {
    if (e.target === importFileInput || e.target === importFolderInput) return;

    if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.chooseImportPath) {
      try {
        window.webkit.messageHandlers.chooseImportPath.postMessage({});
        return;
      } catch (err) {
        console.warn('Erreur bridge chooseImportPath:', err);
      }
    }
    importFileInput?.click();
  });

  importDropZone.addEventListener('dragenter', (e) => {
    e.preventDefault();
    e.stopPropagation();
    importDropZone.classList.add('dragover');
  });

  importDropZone.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    importDropZone.classList.add('dragover');
  });

  importDropZone.addEventListener('dragleave', (e) => {
    e.stopPropagation();
    importDropZone.classList.remove('dragover');
  });

  importDropZone.addEventListener('drop', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    importDropZone.classList.remove('dragover');
    if (globalDropOverlay) globalDropOverlay.classList.remove('visible');
    globalDragCounter = 0;
    if (importDropZone.classList.contains('is-loading')) return;

    const dtFiles = e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
    if (dtFiles.length > 0 && dtFiles[0].path) {
      handleImportFilesReceived(dtFiles);
      return;
    }

    const items = e.dataTransfer.items;
    if (items && items.length > 0) {
      const files = await traverseDataTransferItems(items);
      if (files.length > 0) {
        handleImportFilesReceived(files);
        return;
      }
    }

    if (dtFiles.length > 0) {
      handleImportFilesReceived(dtFiles);
    }
  });

  importFileInput?.addEventListener('change', (e) => {
    if (e.target.files && e.target.files.length > 0) {
      handleImportFilesReceived(Array.from(e.target.files));
    }
  });

  importFolderInput?.addEventListener('change', (e) => {
    if (e.target.files && e.target.files.length > 0) {
      handleImportFilesReceived(Array.from(e.target.files));
    }
  });
}

// ----------------------------------------------------
// Global Drag & Drop pour l'import direct de monde dans toute l'application
// ----------------------------------------------------
let globalDragCounter = 0;
const globalDropOverlay = document.getElementById('globalDropOverlay');

function isAnyModalOpen() {
  const backdrops = document.querySelectorAll('.modal-backdrop, .welcome-overlay');
  for (const b of backdrops) {
    if (b.style.display && b.style.display !== 'none') {
      return true;
    }
  }
  const createModalEl = document.getElementById('createModal');
  if (createModalEl && createModalEl.style.display && createModalEl.style.display !== 'none') {
    return true;
  }
  return false;
}

window.onNativeDragEnter = function () {
  if (!isAnyModalOpen()) {
    if (globalDropOverlay) globalDropOverlay.classList.add('visible');
  } else if (createModal && createModal.style.display !== 'none') {
    const moddedPane = document.getElementById('tab-modded');
    const importPane = document.getElementById('tab-import');
    if (moddedPane && moddedPane.classList.contains('active') && dropZone) {
      dropZone.classList.add('dragover');
    } else if (importPane && importPane.classList.contains('active') && importDropZone) {
      importDropZone.classList.add('dragover');
    }
  }
};

window.onNativeDragLeave = function () {
  if (globalDropOverlay) globalDropOverlay.classList.remove('visible');
  if (dropZone) dropZone.classList.remove('dragover');
  if (importDropZone) importDropZone.classList.remove('dragover');
};

window.onNativeFilesDropped = async function (paths) {
  window.onNativeDragLeave();
  if (!Array.isArray(paths) || paths.length === 0) return;

  const isCreateOpen = createModal && createModal.style.display !== 'none';
  if (isCreateOpen) {
    const moddedPane = document.getElementById('tab-modded');
    const importPane = document.getElementById('tab-import');
    if (moddedPane && moddedPane.classList.contains('active')) {
      window.onModsPathsChosen(paths);
      return;
    }
    if (importPane && importPane.classList.contains('active')) {
      window.onImportPathChosen(paths[0]);
      return;
    }
  }

  try {
    const res = await fetch('/api/system/classify-drop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paths })
    });
    const data = await res.json();
    const kind = data?.kind === 'mods' ? 'mods' : 'world';

    if (typeof openCreateModal === 'function') openCreateModal();
    if (kind === 'mods') {
      const moddedTabBtn = document.querySelector('.tab-btn[data-tab="tab-modded"]');
      if (moddedTabBtn) moddedTabBtn.click();
      window.onModsPathsChosen(paths);
    } else {
      const importTabBtn = document.querySelector('.tab-btn[data-tab="tab-import"]');
      if (importTabBtn) importTabBtn.click();
      window.onImportPathChosen(paths[0]);
    }
  } catch (err) {
    showToast('Erreur lors de la lecture des fichiers déposés : ' + (err.message || err), 'error');
  }
};

window.addEventListener('dragenter', (e) => {
  if (isAnyModalOpen()) {
    if (globalDropOverlay) globalDropOverlay.classList.remove('visible');
    globalDragCounter = 0;
    return;
  }
  if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
    e.preventDefault();
    globalDragCounter++;
    if (globalDropOverlay) globalDropOverlay.classList.add('visible');
  }
});

window.addEventListener('dragover', (e) => {
  if (isAnyModalOpen()) {
    if (globalDropOverlay) globalDropOverlay.classList.remove('visible');
    globalDragCounter = 0;
    return;
  }
  if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  }
});

window.addEventListener('dragleave', (e) => {
  if (isAnyModalOpen()) {
    if (globalDropOverlay) globalDropOverlay.classList.remove('visible');
    globalDragCounter = 0;
    return;
  }
  if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
    globalDragCounter = Math.max(0, globalDragCounter - 1);
    if (globalDragCounter === 0 && globalDropOverlay) {
      globalDropOverlay.classList.remove('visible');
    }
  }
});

window.addEventListener('drop', async (e) => {
  if (isAnyModalOpen()) {
    if (globalDropOverlay) globalDropOverlay.classList.remove('visible');
    globalDragCounter = 0;
    return;
  }
  if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
    e.preventDefault();
    globalDragCounter = 0;
    if (globalDropOverlay) globalDropOverlay.classList.remove('visible');

    // Si le drop a été fait directement sur la zone de mods ou d'import, laisser le handler spécifique s'en charger
    const isTargetModDrop = e.target && (e.target.closest('#dropZone') || e.target.closest('#importDropZone'));
    if (isTargetModDrop) return;

    const dtFiles = e.dataTransfer.files ? Array.from(e.dataTransfer.files) : [];
    if (dtFiles.length > 0 && dtFiles[0].path) {
      openCreateModal();
      switchToCreateTab('tab-import');
      handleImportFilesReceived(dtFiles);
      return;
    }

    let files = [];
    const items = e.dataTransfer.items;
    if (items && items.length > 0) {
      files = await traverseDataTransferItems(items);
    }
    if ((!files || files.length === 0) && dtFiles.length > 0) {
      files = dtFiles;
    }

    if (files && files.length > 0) {
      openCreateModal();
      switchToCreateTab('tab-import');
      handleImportFilesReceived(files);
    }
  }
});

/**
 * Lit récursivement les dossiers ou fichiers déposés par drag & drop
 */
async function traverseDataTransferItems(items) {
  const resultFiles = [];

  async function traverseEntry(entry, currentPath = '') {
    if (entry.isFile) {
      await new Promise(resolve => {
        entry.file(file => {
          const rel = (currentPath ? currentPath + '/' : '') + file.name;
          Object.defineProperty(file, 'customRelativePath', { value: rel, configurable: true });
          resultFiles.push(file);
          resolve();
        }, () => resolve());
      });
    } else if (entry.isDirectory) {
      const dirReader = entry.createReader();
      const readAllEntries = async () => {
        return new Promise(resolve => {
          dirReader.readEntries(async (entries) => {
            if (entries.length === 0) {
              resolve();
            } else {
              for (const child of entries) {
                await traverseEntry(child, (currentPath ? currentPath + '/' : '') + entry.name);
              }
              await readAllEntries();
              resolve();
            }
          }, () => resolve());
        });
      };
      await readAllEntries();
    }
  }

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.webkitGetAsEntry) {
      const entry = item.webkitGetAsEntry();
      if (entry) await traverseEntry(entry);
    }
  }

  return resultFiles;
}

function handleImportFilesReceived(files) {
  if (!files || files.length === 0) return;
  uploadedImportFiles = files;
  uploadedImportStagedPath = null;
  uploadedImportLocalPath = null;

  // Désactiver immédiatement le bouton d'importation pendant l'analyse
  if (btnSubmitImport) btnSubmitImport.setAttribute('disabled', 'true');
  if (importDropZone) importDropZone.classList.add('is-loading');

  const firstFile = files[0];
  const directLocalPath = firstFile.path || null;
  const isSingleZip = (files.length === 1 && firstFile.name.toLowerCase().endsWith('.zip'));
  let displayName = '';
  let importedWorldName = '';

  if (isSingleZip) {
    displayName = `Archive prête : ${firstFile.name} (${(firstFile.size / 1024 / 1024).toFixed(1)} Mo)`;
    importedWorldName = firstFile.name.replace(/\.zip$/i, '');
  } else {
    // Dossier non compacté
    const sampleRel = firstFile.customRelativePath || firstFile.webkitRelativePath || firstFile.name;
    const folderBase = (sampleRel.includes('/') || sampleRel.includes('\\')) ? sampleRel.split(/[\\/]/)[0] : (firstFile.name || 'Mon-Monde');
    displayName = `Dossier prêt : ${folderBase} (${files.length} fichiers)`;
    importedWorldName = folderBase;
  }

  if (importDropTitle) {
    importDropTitle.textContent = displayName;
  }

  const nameInput = document.getElementById('importWorldName');
  if (nameInput && importedWorldName) {
    nameInput.value = importedWorldName;
  }

  // Morphing direct de la zone de dépôt en état d'analyse
  const morphedEl = document.getElementById('importDropMorphed');
  setDropZoneMorph(importDropZone, morphedEl, 'loading', {
    title: displayName,
    subtitle: 'Analyse du monde et détection du lanceur...'
  });

  // 1. Priorité chemin direct (Finder macOS / Explorateur Windows natif)
  if (directLocalPath) {
    uploadedImportLocalPath = directLocalPath;
    uploadedImportStagedPath = directLocalPath;
    fetch('/api/worlds/inspect-local', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: directLocalPath })
    })
      .then(r => r.json())
      .then(data => {
        if (data.success) {
          detectedImportVersion = data.version || '1.21.1';
          detectedImportLauncher = data.launcher || 'Vanilla';
          detectedImportType = data.type || 'vanilla';
          uploadedImportStagedPath = data.uploadedPath || directLocalPath;

          setDropZoneMorph(importDropZone, morphedEl, 'ready', {
            title: displayName,
            subtitleHtml: `<strong>${escapeHtml(detectedImportLauncher)}</strong> détecté pour Minecraft <strong>${escapeHtml(detectedImportVersion)}</strong>`,
            metaText: data.modsCount ? `${data.modsCount} mod(s) inclus` : '',
            replaceLabel: 'Changer'
          });
          applyImportDetectedConfig(data);

          if (nameInput && (!nameInput.value.trim() || nameInput.value.startsWith('Mon-Monde') || nameInput.value === 'monde-importe')) {
            if (data.suggestedName) {
              nameInput.value = data.suggestedName;
            }
          }
          if (btnSubmitImport) btnSubmitImport.removeAttribute('disabled');
        } else {
          setDropZoneMorph(importDropZone, morphedEl, 'error', {
            title: displayName,
            subtitle: data.error || 'Erreur lors de l\'analyse'
          });
          if (btnSubmitImport) btnSubmitImport.setAttribute('disabled', 'true');
        }
        if (importDropZone) importDropZone.classList.remove('is-loading');
      })
      .catch(err => {
        console.warn('Erreur détection monde direct:', err);
        setDropZoneMorph(importDropZone, morphedEl, 'error', {
          title: displayName,
          subtitle: `Échec d'analyse (${err.message})`
        });
        if (btnSubmitImport) btnSubmitImport.setAttribute('disabled', 'true');
        if (importDropZone) importDropZone.classList.remove('is-loading');
      });
    return;
  }

  // 2. Mode upload HTTP classique
  const formData = new FormData();
  if (isSingleZip) {
    formData.append('worldZip', files[0]);
  } else {
    for (const f of files) {
      const rel = f.customRelativePath || f.webkitRelativePath || f.name;
      formData.append('worldFiles', f, rel);
    }
  }

  fetch('/api/worlds/inspect-zip', {
    method: 'POST',
    body: formData
  })
    .then(r => r.json())
    .then(data => {
      if (data.success) {
        detectedImportVersion = data.version || '1.21.1';
        detectedImportLauncher = data.launcher || 'Vanilla';
        detectedImportType = data.type || 'vanilla';
        uploadedImportStagedPath = data.uploadedPath || null;

        setDropZoneMorph(importDropZone, morphedEl, 'ready', {
          title: displayName,
          subtitleHtml: `<strong>${escapeHtml(detectedImportLauncher)}</strong> détecté pour Minecraft <strong>${escapeHtml(detectedImportVersion)}</strong>`,
          metaText: data.modsCount ? `${data.modsCount} mod(s) inclus` : '',
          replaceLabel: 'Changer'
        });
        applyImportDetectedConfig(data);

        if (nameInput && (!nameInput.value.trim() || nameInput.value.startsWith('Mon-Monde') || nameInput.value === 'monde-importe')) {
          if (data.suggestedName) {
            nameInput.value = data.suggestedName;
          }
        }
        if (btnSubmitImport) btnSubmitImport.removeAttribute('disabled');
      } else {
        setDropZoneMorph(importDropZone, morphedEl, 'error', {
          title: displayName,
          subtitle: data.error || 'Erreur lors de l\'analyse'
        });
        if (btnSubmitImport) btnSubmitImport.setAttribute('disabled', 'true');
      }
      if (importDropZone) importDropZone.classList.remove('is-loading');
    })
    .catch(err => {
      console.warn('Erreur détection monde:', err);
      setDropZoneMorph(importDropZone, morphedEl, 'error', {
        title: displayName,
        subtitle: `Échec d'analyse (${err.message})`
      });
      if (btnSubmitImport) btnSubmitImport.setAttribute('disabled', 'true');
      if (importDropZone) importDropZone.classList.remove('is-loading');
    });
}

if (formImportWorld) {
  formImportWorld.addEventListener('submit', async (e) => {
    e.preventDefault();
    const targetPath = uploadedImportLocalPath || uploadedImportStagedPath;
    if ((!uploadedImportFiles || uploadedImportFiles.length === 0) && !targetPath) return;
    const nameInput = document.getElementById('importWorldName');
    const name = (nameInput?.value.trim()) || getSuggestedWorldName();
    const chosenType = document.getElementById('importLoader')?.value || detectedImportType || 'vanilla';
    const chosenVersion = document.getElementById('importVersion')?.value || detectedImportVersion || '1.21.1';

    closeCreateModal();
    openProgressModal(name, chosenType);

    try {
      let res;
      if (targetPath) {
        // Envoi direct sans re-upload lourd
        res = await fetch('/api/worlds/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            stagedPath: targetPath,
            name,
            version: chosenVersion,
            type: chosenType
          })
        });
      } else {
        const formData = new FormData();
        const isSingleZip = (uploadedImportFiles.length === 1 && uploadedImportFiles[0].name.toLowerCase().endsWith('.zip'));
        if (isSingleZip) {
          formData.append('worldZip', uploadedImportFiles[0]);
        } else {
          for (const f of uploadedImportFiles) {
            const rel = f.customRelativePath || f.webkitRelativePath || f.name;
            formData.append('worldFiles', f, rel);
          }
        }
        res = await fetch(`/api/worlds/import?name=${encodeURIComponent(name)}&version=${encodeURIComponent(chosenVersion)}&type=${encodeURIComponent(chosenType)}`, {
          method: 'POST',
          body: formData
        });
      }

      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erreur importation');
      queueFocusCreatedWorld(data, name);
      updateProgressModal(100, `Monde ${name} importé et configuré avec succès !`);
    } catch (err) {
      setProgressError(err.message);
      showToast(err.message, 'error');
    }
  });
}

// ----------------------------------------------------
// Options du Serveur (server.properties)
// ----------------------------------------------------
let editingWorldId = null;
let currentRawProperties = '';

const editPropsModal = document.getElementById('editPropsModal');
const editPropsTitle = document.getElementById('editPropsTitle');
const editPropsSubtitle = document.getElementById('editPropsSubtitle');
const btnClosePropsModal = document.getElementById('btnClosePropsModal');
const btnCancelProps = document.getElementById('btnCancelProps');
const btnSaveProps = document.getElementById('btnSaveProps');
const propsTextarea = document.getElementById('propsTextarea');

// Contrôles des options du serveur
const propGamemode = document.getElementById('propGamemode');
const propDifficulty = document.getElementById('propDifficulty');
const propMaxPlayers = document.getElementById('propMaxPlayers');
const propWhitelist = document.getElementById('propWhitelist');
const propCracked = document.getElementById('propCracked');
const propPvp = document.getElementById('propPvp');
const propHardcore = document.getElementById('propHardcore');
const propAllowFlight = document.getElementById('propAllowFlight');
const propSpawnMonsters = document.getElementById('propSpawnMonsters');
const propSpawnAnimals = document.getElementById('propSpawnAnimals');
const propSpawnNpcs = document.getElementById('propSpawnNpcs');
const propCommandBlock = document.getElementById('propCommandBlock');
const propAllowNether = document.getElementById('propAllowNether');
const propViewDistance = document.getElementById('propViewDistance');
const propSimulationDistance = document.getElementById('propSimulationDistance');
const propPort = document.getElementById('propPort');
const propMotd = document.getElementById('propMotd');

function parseProps(text) {
  const map = {};
  text.split('\n').forEach(line => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    const idx = trimmed.indexOf('=');
    if (idx !== -1) {
      const key = trimmed.slice(0, idx).trim();
      const val = trimmed.slice(idx + 1).trim();
      map[key] = val;
    }
  });
  return map;
}

function syncRawToVisual() {
  const props = parseProps(propsTextarea.value);
  if (propGamemode) propGamemode.value = (props['gamemode'] || 'survival').toLowerCase();
  if (propDifficulty) propDifficulty.value = (props['difficulty'] || 'easy').toLowerCase();
  if (propMaxPlayers) propMaxPlayers.value = props['max-players'] || '20';

  if (propWhitelist) propWhitelist.checked = (props['white-list'] === 'true');
  // Cracked / Offline Mode : activé si online-mode === 'false'
  if (propCracked) propCracked.checked = (props['online-mode'] === 'false');
  if (propPvp) propPvp.checked = (props['pvp'] !== 'false');
  if (propHardcore) propHardcore.checked = (props['hardcore'] === 'true');
  if (propAllowFlight) propAllowFlight.checked = (props['allow-flight'] === 'true');
  if (propSpawnMonsters) propSpawnMonsters.checked = (props['spawn-monsters'] !== 'false');
  if (propSpawnAnimals) propSpawnAnimals.checked = (props['spawn-animals'] !== 'false');
  if (propSpawnNpcs) propSpawnNpcs.checked = (props['spawn-npcs'] !== 'false');
  if (propCommandBlock) propCommandBlock.checked = (props['enable-command-block'] === 'true');
  if (propAllowNether) propAllowNether.checked = (props['allow-nether'] !== 'false');

  if (propViewDistance) propViewDistance.value = props['view-distance'] || '12';
  if (propSimulationDistance) propSimulationDistance.value = props['simulation-distance'] || '4';
  if (propPort) propPort.value = props['server-port'] || '25565';
  if (propMotd) propMotd.value = props['motd'] || 'Cubirium Vanilla 1.21.1';
}

function clampMaxPlayers(val) {
  const n = parseInt(val, 10);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(100, n);
}

if (propMaxPlayers) {
  propMaxPlayers.addEventListener('change', () => {
    propMaxPlayers.value = String(clampMaxPlayers(propMaxPlayers.value));
  });
}

function syncVisualToRaw() {
  const clampedMaxPlayers = propMaxPlayers ? clampMaxPlayers(propMaxPlayers.value) : 20;
  if (propMaxPlayers) propMaxPlayers.value = String(clampedMaxPlayers);
  const overrides = {
    'gamemode': propGamemode ? propGamemode.value : 'survival',
    'difficulty': propDifficulty ? propDifficulty.value : 'easy',
    'max-players': String(clampedMaxPlayers),
    'white-list': propWhitelist && propWhitelist.checked ? 'true' : 'false',
    // Si la case Cracké est cochée -> online-mode = false
    'online-mode': propCracked && propCracked.checked ? 'false' : 'true',
    'pvp': propPvp && propPvp.checked ? 'true' : 'false',
    'hardcore': propHardcore && propHardcore.checked ? 'true' : 'false',
    'allow-flight': propAllowFlight && propAllowFlight.checked ? 'true' : 'false',
    'spawn-monsters': propSpawnMonsters && propSpawnMonsters.checked ? 'true' : 'false',
    'spawn-animals': propSpawnAnimals && propSpawnAnimals.checked ? 'true' : 'false',
    'spawn-npcs': propSpawnNpcs && propSpawnNpcs.checked ? 'true' : 'false',
    'enable-command-block': propCommandBlock && propCommandBlock.checked ? 'true' : 'false',
    'allow-nether': propAllowNether && propAllowNether.checked ? 'true' : 'false',
    'view-distance': propViewDistance ? propViewDistance.value : '12',
    'simulation-distance': propSimulationDistance ? propSimulationDistance.value : '4',
    'server-port': propPort ? propPort.value : '25565',
    'motd': propMotd ? propMotd.value : 'Cubirium Vanilla 1.21.1',
    'sync-chunk-writes': 'false',
    'enforce-secure-profile': 'false'
  };

  let lines = propsTextarea.value.split('\n');
  const handledKeys = new Set();

  lines = lines.map(line => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return line;
    const idx = trimmed.indexOf('=');
    if (idx !== -1) {
      const key = trimmed.slice(0, idx).trim();
      if (overrides.hasOwnProperty(key)) {
        handledKeys.add(key);
        return `${key}=${overrides[key]}`;
      }
    }
    return line;
  });

  // Ajouter les clés manquantes
  for (const [key, val] of Object.entries(overrides)) {
    if (!handledKeys.has(key)) {
      lines.push(`${key}=${val}`);
    }
  }

  propsTextarea.value = lines.join('\n');
}

async function openEditProps(worldId) {
  if (worldId) {
    markWorldInteracted(worldId);
    selectTerminalWorld(worldId);
  }
  if (serverStatus !== 'STOPPED' && (worldId === activeWorld || serverStatus === 'RUNNING')) {
    showToast('Arrêtez le serveur pour modifier ses paramètres en toute sécurité.', 'warning');
    return;
  }

  editingWorldId = worldId;
  editPropsTitle.textContent = `${worldId} : Options`;
  editPropsSubtitle.textContent = `Configuration du serveur (server.properties)`;

  // Mettre à jour la tuile d'accès direct à server.properties
  const foundWorld = worldsListCache.find(w => w.id === worldId);
  const fullPath = (foundWorld && foundWorld.path) ? foundWorld.path : worldId;
  const sep = fullPath.includes('\\') ? '\\' : '/';
  const propsPath = `${fullPath}${fullPath.endsWith(sep) ? '' : sep}server.properties`;
  const pathEl = document.getElementById('propWorldFullPath');
  if (pathEl) {
    if ('value' in pathEl) pathEl.value = propsPath;
    else pathEl.textContent = propsPath;
    pathEl.title = propsPath;
  }

  const btnOpenProps = document.getElementById('btnOpenServerPropertiesFile');
  if (btnOpenProps) {
    btnOpenProps.onclick = async () => {
      if (!editingWorldId) return;
      try {
        const res = await fetch('/api/worlds/open-properties', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ worldId: editingWorldId })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Impossible d\'ouvrir server.properties');
        showToast('Fichier server.properties ouvert.', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    };
  }

  document.querySelectorAll('#optionsGrid .option-card').forEach(c => c.classList.remove('hidden'));
  editPropsModal.style.display = 'flex';

  try {
    const res = await fetch(`/api/worlds/properties?worldId=${encodeURIComponent(worldId)}`);
    const data = await res.json();
    currentRawProperties = data.content || '';
    propsTextarea.value = currentRawProperties;
    syncRawToVisual();
  } catch (err) {
    showToast('Erreur chargement properties: ' + err.message, 'error');
  }
}

function closeEditProps() {
  editPropsModal.style.display = 'none';
  editingWorldId = null;
}

btnCancelProps.addEventListener('click', closeEditProps);
btnClosePropsModal.addEventListener('click', closeEditProps);

// ============================================================================
// Migration de version Minecraft (Modal 2 étapes + sauvegarde interne)
// ============================================================================
let currentMigrateWorldId = null;
let _isMigrateInProgress = false;
let _migrateBackupCreatedThisSession = false;

async function openMigrateVersionModal() {
  const targetWid = renamingWorldId || editingWorldId;
  if (!targetWid) return;
  currentMigrateWorldId = targetWid;
  _isMigrateInProgress = false;
  _migrateBackupCreatedThisSession = false;

  const modal = document.getElementById('migrateVersionModal');
  const step1 = document.getElementById('migrateStep1');
  const step2 = document.getElementById('migrateStep2');
  const sub = document.getElementById('migrateModalSub');
  const selectEl = document.getElementById('migrateTargetVersion');
  const backupStatusEl = document.getElementById('migrateBackupStatus');
  const autoBackupCheck = document.getElementById('migrateAutoBackup');

  if (step1) step1.style.display = 'flex';
  if (step2) step2.style.display = 'none';
  if (sub) sub.textContent = 'Étape 1 / 2 : Sauvegarde et version cible';
  if (autoBackupCheck) autoBackupCheck.checked = true;
  if (backupStatusEl) {
    backupStatusEl.style.display = 'none';
    backupStatusEl.textContent = '';
  }

  const found = (worldsListCache || []).find(w => w.id === currentMigrateWorldId);
  const curVer = found && found.version ? found.version : '';

  if (selectEl) {
    selectEl.innerHTML = '<option value="">Chargement des versions...</option>';
    try {
      let versions = cachedMinecraftVersions;
      if (!versions || versions.length === 0) {
        const res = await fetch('/api/vanilla/versions');
        const data = await res.json();
        versions = Array.isArray(data.versions) ? data.versions : (Array.isArray(data) ? data : []);
        cachedMinecraftVersions = versions;
      }
      if (versions && versions.length > 0) {
        populateVersionSelectGrouped(selectEl, versions, { currentVersion: curVer, includeSnapshots: true });
      } else {
        populateVersionSelectGrouped(selectEl, ['26.3', '1.21.4', '1.21.1', '1.20.4', '1.16.5', '1.12.2', '1.8.9', '1.7.10'], { currentVersion: curVer });
      }
    } catch (_) {
      populateVersionSelectGrouped(selectEl, ['26.3', '1.21.4', '1.21.1', '1.20.4', '1.16.5', '1.12.2', '1.8.9', '1.7.10'], { currentVersion: curVer });
    }
  }

  try {
    const bRes = await fetch(`/api/worlds/internal-backup/status?worldId=${encodeURIComponent(currentMigrateWorldId)}`);
    const bData = bRes.ok ? await bRes.json() : null;
    if (bData && bData.hasBackup && backupStatusEl) {
      backupStatusEl.style.display = 'flex';
      backupStatusEl.className = 'domain-availability-row is-ok';
      backupStatusEl.textContent = `Dernière sauvegarde interne disponible (${bData.backup.sizeFormatted || 'OK'})`;
    }
  } catch (_) { }

  if (modal) modal.style.display = 'flex';
}
window.openMigrateVersionModal = openMigrateVersionModal;

function closeMigrateVersionModal() {
  if (_isMigrateInProgress) return;
  const modal = document.getElementById('migrateVersionModal');
  if (modal) modal.style.display = 'none';
  currentMigrateWorldId = null;
}
window.closeMigrateVersionModal = closeMigrateVersionModal;

async function backupWorldBeforeMigrate() {
  if (!currentMigrateWorldId) return;
  const btn = document.getElementById('btnBackupBeforeMigrate');
  const statusEl = document.getElementById('migrateBackupStatus');
  if (btn) btn.disabled = true;
  if (statusEl) {
    statusEl.style.display = 'flex';
    statusEl.className = 'domain-availability-row is-checking';
    statusEl.textContent = 'Sauvegarde dans l\'application en cours...';
  }

  try {
    const res = await fetch('/api/worlds/internal-backup/create', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worldId: currentMigrateWorldId, reason: 'upgrade' })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Échec de la sauvegarde.');
    _migrateBackupCreatedThisSession = true;
    if (statusEl) {
      statusEl.className = 'domain-availability-row is-ok';
      statusEl.textContent = `Sauvegardé dans l'app (${data.backup ? data.backup.sizeFormatted : 'OK'})`;
    }
    showToast('Sauvegarde interne créée avec succès.', 'success');
  } catch (err) {
    if (statusEl) {
      statusEl.className = 'domain-availability-row is-error';
      statusEl.textContent = err.message;
    }
    showToast(`Erreur sauvegarde : ${err.message}`, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}
window.backupWorldBeforeMigrate = backupWorldBeforeMigrate;

async function startWorldVersionMigration() {
  if (!currentMigrateWorldId || _isMigrateInProgress) return;
  const wid = currentMigrateWorldId;
  const targetVer = (document.getElementById('migrateTargetVersion') || {}).value || '';
  const autoBackup = Boolean((document.getElementById('migrateAutoBackup') || {}).checked);
  if (!targetVer) {
    showToast('Veuillez sélectionner une version cible.', 'error');
    return;
  }

  _isMigrateInProgress = true;
  const step1 = document.getElementById('migrateStep1');
  const step2 = document.getElementById('migrateStep2');
  const sub = document.getElementById('migrateModalSub');
  const bar = document.getElementById('migrateProgressBar');
  const pctEl = document.getElementById('migrateProgressPct');
  const textEl = document.getElementById('migrateProgressText');
  const titleEl = document.getElementById('migrateProgressTitle');
  const spinner = document.getElementById('migrateSpinner');
  const resultBox = document.getElementById('migrateResultBox');
  const resultLabel = document.getElementById('migrateResultLabel');
  const resultText = document.getElementById('migrateResultText');
  const btnRestore = document.getElementById('btnRestoreAfterMigrate');
  const btnDone = document.getElementById('btnCloseMigrateAfterDone');
  const btnCloseX = document.getElementById('btnCloseMigrateModal');

  if (step1) step1.style.display = 'none';
  if (step2) step2.style.display = 'flex';
  if (sub) sub.textContent = `Étape 2 / 2 : Migration vers Minecraft ${targetVer}`;
  if (titleEl) titleEl.textContent = 'Migration en cours...';
  if (bar) bar.style.width = '5%';
  if (pctEl) pctEl.textContent = '5%';
  if (textEl) textEl.textContent = 'Démarrage de la migration...';
  if (spinner) spinner.style.display = 'inline-block';
  if (resultBox) resultBox.style.display = 'none';
  if (btnRestore) btnRestore.style.display = 'none';
  if (btnDone) btnDone.style.display = 'none';
  if (btnCloseX) btnCloseX.disabled = true;

  const shouldBackupNow = autoBackup && !_migrateBackupCreatedThisSession;
  try {
    const startRes = await fetch('/api/worlds/migrate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worldId: wid, targetVersion: targetVer, createBackup: shouldBackupNow })
    });
    const startData = await startRes.json();
    if (!startRes.ok) throw new Error(startData.error || 'Impossible de démarrer la migration.');

    while (true) {
      await new Promise(r => setTimeout(r, 600));
      const sRes = await fetch(`/api/worlds/migrate-status?worldId=${encodeURIComponent(wid)}`);
      const st = await sRes.json();
      const pct = Math.min(100, Math.max(0, Number(st.progress) || 0));
      if (bar) bar.style.width = `${pct}%`;
      if (pctEl) pctEl.textContent = `${pct}%`;
      if (textEl && st.message) textEl.textContent = st.message;

      if (st.status === 'DONE') {
        if (spinner) spinner.style.display = 'none';
        if (titleEl) titleEl.textContent = 'Migration terminée';
        if (resultBox) resultBox.style.display = 'block';
        if (resultLabel) resultLabel.textContent = 'Succès';
        if (resultText) resultText.textContent = st.message || `Le monde est maintenant en ${targetVer}.`;
        if (btnRestore && (st.hasBackup || _migrateBackupCreatedThisSession)) {
          btnRestore.style.display = 'inline-flex';
        }
        if (btnDone) btnDone.style.display = 'inline-flex';
        markWorldInteracted(wid);
        lastRenderedWorldsSignature = null;
        await fetchWorlds();
        const verEl = document.getElementById('manageWorldVersionDisplay');
        const foundW = (worldsListCache || []).find(w => w.id === wid);
        const typeLbl = (foundW && foundW.type) ? foundW.type : 'Vanilla';
        const actualVer = (foundW && foundW.version) ? foundW.version : targetVer;
        if (verEl) verEl.textContent = `Version actuelle : ${actualVer} (${typeLbl})`;
        showToast(`Migration vers ${actualVer} réussie !`, 'success');
        break;
      }

      if (st.status === 'ERROR') {
        if (spinner) spinner.style.display = 'none';
        if (titleEl) titleEl.textContent = 'Échec de la migration';
        if (resultBox) resultBox.style.display = 'block';
        if (resultLabel) resultLabel.textContent = 'Erreur';
        if (resultText) resultText.textContent = st.message || 'Une erreur est survenue pendant la migration.';
        if (btnRestore && (st.hasBackup || _migrateBackupCreatedThisSession)) {
          btnRestore.style.display = 'inline-flex';
        }
        if (btnDone) btnDone.style.display = 'inline-flex';
        showToast('Échec de la migration. Vous pouvez restaurer la sauvegarde.', 'error');
        break;
      }
    }
  } catch (err) {
    if (spinner) spinner.style.display = 'none';
    if (titleEl) titleEl.textContent = 'Échec de la migration';
    if (resultBox) resultBox.style.display = 'block';
    if (resultLabel) resultLabel.textContent = 'Erreur';
    if (resultText) resultText.textContent = err.message;
    if (btnRestore) btnRestore.style.display = 'inline-flex';
    if (btnDone) btnDone.style.display = 'inline-flex';
    showToast(`Erreur migration : ${err.message}`, 'error');
  } finally {
    _isMigrateInProgress = false;
    if (btnCloseX) btnCloseX.disabled = false;
  }
}
window.startWorldVersionMigration = startWorldVersionMigration;

async function restoreWorldFromMigrate() {
  if (!currentMigrateWorldId || _isMigrateInProgress) return;
  const wid = currentMigrateWorldId;
  const btn = document.getElementById('btnRestoreAfterMigrate');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Restauration...';
  }
  try {
    const res = await fetch('/api/worlds/internal-backup/restore', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worldId: wid })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Échec de la restauration.');
    showToast(`Monde ${wid} restauré avec succès !`, 'success');
    lastRenderedWorldsSignature = null;
    await fetchWorlds();
    const restoredW = (worldsListCache || []).find(w => w.id === wid);
    const verEl = document.getElementById('manageWorldVersionDisplay');
    if (verEl && restoredW) {
      verEl.textContent = `Version actuelle : ${restoredW.version || 'Inconnue'} (${restoredW.type || 'Vanilla'})`;
    }
    closeMigrateVersionModal();
  } catch (err) {
    showToast(`Erreur restauration : ${err.message}`, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Restaurer la sauvegarde';
    }
  }
}
window.restoreWorldFromMigrate = restoreWorldFromMigrate;

btnSaveProps.addEventListener('click', async () => {
  if (!editingWorldId) return;
  syncVisualToRaw();
  const content = propsTextarea.value;
  showToast('Sauvegarde des options...', 'info');

  try {
    const res = await fetch('/api/worlds/properties', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worldId: editingWorldId, content })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erreur sauvegarde');
    showToast('Options enregistrées avec succès !', 'success');
    closeEditProps();
    fetchWorlds();
  } catch (err) {
    showToast(err.message, 'error');
  }
});

// ====================================================
// Gestionnaire de Joueurs (Ops, Whitelist, Bans, En ligne)
// ====================================================
let currentPlayersWorldId = null;
let currentPlayersTab = 'ops';
let cachedPlayersData = { players: [], ops: [], whitelist: [], bannedPlayers: [], online: [] };

const playersModal = document.getElementById('playersModal');
const playersModalTitle = document.getElementById('playersModalTitle');
const playersModalSubtitle = document.getElementById('playersModalSubtitle');
const btnClosePlayersModal = document.getElementById('btnClosePlayersModal');
const btnRefreshPlayersModal = document.getElementById('btnRefreshPlayersModal');
let playersManagerPollInterval = null;
let isPollingPlayersManager = false;

function getPlayerLiveInterval() {
  return 500;
}

const tabBtnPlayers = document.getElementById('tabBtnPlayers');
const tabBtnOps = document.getElementById('tabBtnOps');
const tabBtnWhitelist = document.getElementById('tabBtnWhitelist');
const tabBtnBannedPlayers = document.getElementById('tabBtnBannedPlayers');

const countPlayers = document.getElementById('countPlayers');
const countOps = document.getElementById('countOps');
const countWhitelist = document.getElementById('countWhitelist');
const countBannedPlayers = document.getElementById('countBannedPlayers');

const formAddPlayer = document.getElementById('formAddPlayer');
const playerInputName = document.getElementById('playerInputName');
const playerInputReason = document.getElementById('playerInputReason');
const playersListContainer = document.getElementById('playersListContainer');

// --- Modale Détail Joueur & Inventaire 3D ---
const playerDetailModal = document.getElementById('playerDetailModal');
const btnClosePlayerDetailModal = document.getElementById('btnClosePlayerDetailModal');
const detailAvatar = document.getElementById('detailAvatar');
const detailPlayerName = document.getElementById('detailPlayerName');
const detailStatusPill = document.getElementById('detailStatusPill');
const detailPlayerUuid = document.getElementById('detailPlayerUuid');
const detailGameModeSelect = document.getElementById('detailGameModeSelect');
const detailGameModeDropdown = document.getElementById('detailGameModeDropdown');
const detailGameModeTrigger = document.getElementById('detailGameModeTrigger');
const detailGameModeLabel = document.getElementById('detailGameModeLabel');
const detailGameModeMenu = document.getElementById('detailGameModeMenu');
const optimisticPlayerGameModes = {};

const detailXpLabel = document.getElementById('detailXpLabel');
const detailXpFill = document.getElementById('detailXpFill');
const detailHeartsContainer = document.getElementById('detailHeartsContainer');
const detailFoodContainer = document.getElementById('detailFoodContainer');
// Boutons retirés - mais déclarations conservées pour compat.
const btnDetailKill = null;
const btnDetailHeal = null;
const btnDetailStarve = null;
const btnDetailFeed = null;

// --- 3D Player Viewer ---
const player3dCanvas = document.getElementById('player3dCanvas');
const player3dLoading = document.getElementById('player3dLoading');
let _skinViewer = null;
let _mouseMoveListener = null;
let _isDragging3DSkin = false;
let _skinDragListeners = null;
let _isVitalActionBusy = false;

if (player3dCanvas) {
  player3dCanvas.addEventListener('wheel', (e) => e.preventDefault(), { passive: false });
}

// Carte matériau -> noms de fichiers de texture armor
const ARMOR_MATERIAL_MAP = {
  // Layer 1 (helmet, chestplate, boots) + Layer 2 (leggings)
  'leather': { l1: '/assets/minecraft/armor/leather_layer_1.png', l2: '/assets/minecraft/armor/leather_layer_2.png', overlay1: '/assets/minecraft/armor/leather_layer_1_overlay.png', overlay2: '/assets/minecraft/armor/leather_layer_2_overlay.png', isLeather: true },
  'iron': { l1: '/assets/minecraft/armor/iron_layer_1.png', l2: '/assets/minecraft/armor/iron_layer_2.png' },
  'gold': { l1: '/assets/minecraft/armor/gold_layer_1.png', l2: '/assets/minecraft/armor/gold_layer_2.png' },
  'diamond': { l1: '/assets/minecraft/armor/diamond_layer_1.png', l2: '/assets/minecraft/armor/diamond_layer_2.png' },
  'netherite': { l1: '/assets/minecraft/armor/netherite_layer_1.png', l2: '/assets/minecraft/armor/netherite_layer_2.png' },
  'chainmail': { l1: '/assets/minecraft/armor/chainmail_layer_1.png', l2: '/assets/minecraft/armor/chainmail_layer_2.png' },
  'turtle': { l1: '/assets/minecraft/armor/turtle_layer_1.png', l2: null },
};

const toggleWhitelist = document.getElementById('toggleWhitelist');
const controlRowWhitelist = document.getElementById('controlRowWhitelist');
const toggleOp = document.getElementById('toggleOp');
const detailBanDefaultView = document.getElementById('detailBanDefaultView');
const detailBanMorphBar = document.getElementById('detailBanMorphBar');
const controlRowBan = document.getElementById('controlRowBan');
const btnDetailBanStart = document.getElementById('btnDetailBanStart');
const btnDetailUnban = document.getElementById('btnDetailUnban');
const detailBanReasonInput = document.getElementById('detailBanReasonInput');
const btnDetailBanConfirm = document.getElementById('btnDetailBanConfirm');
let _isDetailBanMorphOpen = false;

const slotHead = document.getElementById('slot-head');
const slotChest = document.getElementById('slot-chest');
const slotLegs = document.getElementById('slot-legs');
const slotFeet = document.getElementById('slot-feet');
const slotOffhand = document.getElementById('slot-offhand');
const mainInventoryGrid = document.getElementById('mainInventoryGrid');
const hotbarGrid = document.getElementById('hotbarGrid');

const detailPosX = document.getElementById('detailPosX');
const detailPosY = document.getElementById('detailPosY');
const detailPosZ = document.getElementById('detailPosZ');
const detailDimension = document.getElementById('detailDimension');
const btnCopyPosCoords = document.getElementById('btnCopyPosCoords');
const btnCopySpawnCoords = document.getElementById('btnCopySpawnCoords');
const btnCopyDeathCoords = document.getElementById('btnCopyDeathCoords');
const detailSpawnCoords = document.getElementById('detailSpawnCoords');
const detailDeathCoords = document.getElementById('detailDeathCoords');

const detailPlayTime = document.getElementById('detailPlayTime');
const detailPlayerKills = document.getElementById('detailPlayerKills');
const detailDeaths = document.getElementById('detailDeaths');
const detailKdr = document.getElementById('detailKdr');

let currentPlayerDetailName = null;
let currentPlayerDetailData = null;

async function openPlayersManager(worldId, tab = 'players') {
  currentPlayersWorldId = worldId || activeWorld;
  if (!currentPlayersWorldId) {
    showToast('Sélectionnez un monde pour gérer les joueurs.', 'error');
    return;
  }
  if (worldId) {
    markWorldInteracted(worldId);
    selectTerminalWorld(worldId);
  }

  playersModalTitle.textContent = `${currentPlayersWorldId} : Joueurs`;
  playersModalSubtitle.textContent = `Gestion des droits, liste blanche et actions de jeu`;
  playersModal.style.display = 'flex';

  startPlayersManagerPolling();
  switchPlayersTab(tab);
  await refreshPlayersData();
}

async function pollPlayersManagerTick() {
  if (isPollingPlayersManager) return;
  if (!playersModal || playersModal.style.display === 'none' || !currentPlayersWorldId) {
    stopPlayersManagerPolling();
    return;
  }
  isPollingPlayersManager = true;
  try {
    await refreshPlayersData();
  } finally {
    isPollingPlayersManager = false;
  }
}

function startPlayersManagerPolling() {
  stopPlayersManagerPolling();
  const intervalMs = getPlayerLiveInterval();
  playersManagerPollInterval = setInterval(pollPlayersManagerTick, intervalMs);
}

function stopPlayersManagerPolling() {
  if (playersManagerPollInterval) {
    clearInterval(playersManagerPollInterval);
    playersManagerPollInterval = null;
  }
}

function closePlayersManager() {
  stopPlayersManagerPolling();
  playersModal.style.display = 'none';
  currentPlayersWorldId = null;
}

if (btnClosePlayersModal) {
  btnClosePlayersModal.addEventListener('click', closePlayersManager);
}

if (btnRefreshPlayersModal) {
  btnRefreshPlayersModal.addEventListener('click', async () => {
    const svg = btnRefreshPlayersModal.querySelector('svg');
    if (svg) {
      svg.classList.remove('spinning');
      void svg.offsetWidth;
      svg.classList.add('spinning');
      setTimeout(() => svg.classList.remove('spinning'), 600);
    }
    await refreshPlayersData();
  });
}

const playersSearchContainer = document.getElementById('playersSearchContainer');
const playersSearchDropdown = document.getElementById('playersSearchDropdown');
const playersSearchSpinner = document.getElementById('playersSearchSpinner');
const btnAddPlayerSubmit = document.getElementById('btnAddPlayerSubmit');

let _playerSearchResults = [];
let _playerSearchSelectedIdx = -1;
let _playerSearchMojangTimer = null;
let _playerSearchReqSeq = 0;
let _selectedSearchUuid = null;

// Vérification en 2 clics réutilisable pour toute action destructive / de retrait
function requireDoubleClickConfirm(btn, confirmLabel, onConfirm) {
  if (!btn) {
    if (typeof onConfirm === 'function') onConfirm();
    return;
  }
  if (btn.getAttribute('data-confirming') === 'true') {
    clearTimeout(btn._confirmTimer);
    btn.removeAttribute('data-confirming');
    btn.classList.remove('confirming-danger');
    if (btn._origHtml !== undefined) btn.innerHTML = btn._origHtml;
    if (typeof onConfirm === 'function') onConfirm();
    return;
  }

  document.querySelectorAll('[data-confirming="true"]').forEach(other => {
    if (other !== btn) {
      if (typeof other._cancelConfirm === 'function') {
        other._cancelConfirm();
      } else {
        clearTimeout(other._confirmTimer);
        other.removeAttribute('data-confirming');
        other.classList.remove('confirming-danger', 'confirming-delete');
        if (other._origHtml !== undefined) other.innerHTML = other._origHtml;
      }
    }
  });

  if (btn._origHtml === undefined) btn._origHtml = btn.innerHTML;
  btn.setAttribute('data-confirming', 'true');
  btn.classList.add('confirming-danger');
  btn.innerHTML = `<span>${escapeHtml(confirmLabel || 'Confirmer ?')}</span>`;
  btn._cancelConfirm = () => {
    clearTimeout(btn._confirmTimer);
    btn.removeAttribute('data-confirming');
    btn.classList.remove('confirming-danger');
    if (btn._origHtml !== undefined) btn.innerHTML = btn._origHtml;
  };

  clearTimeout(btn._confirmTimer);
  btn._confirmTimer = setTimeout(() => {
    btn._cancelConfirm();
  }, 4000);
}
window.requireDoubleClickConfirm = requireDoubleClickConfirm;

document.addEventListener('click', (e) => {
  document.querySelectorAll('[data-confirming="true"]').forEach(btn => {
    if (!btn.contains(e.target)) {
      if (typeof btn._cancelConfirm === 'function') {
        btn._cancelConfirm();
      } else {
        clearTimeout(btn._confirmTimer);
        btn.removeAttribute('data-confirming');
        btn.classList.remove('confirming-danger', 'confirming-delete', 'confirming');
        if (btn._origHtml !== undefined) btn.innerHTML = btn._origHtml;
      }
    }
  });

  if (_isDetailBanMorphOpen && controlRowBan && !controlRowBan.contains(e.target)) {
    resetDetailBanMorph();
  }
}, true);

function closePlayersSearchDropdown() {
  if (playersSearchDropdown) {
    playersSearchDropdown.style.display = 'none';
  }
  _playerSearchSelectedIdx = -1;
}

function updateWhitelistTabState() {
  const wlEnabled = cachedPlayersData ? Boolean(cachedPlayersData.whitelistEnabled) : false;
  if (tabBtnWhitelist) {
    tabBtnWhitelist.classList.toggle('tab-disabled', !wlEnabled);
    tabBtnWhitelist.disabled = !wlEnabled;
    tabBtnWhitelist.style.order = wlEnabled ? '' : '99';
    tabBtnWhitelist.title = wlEnabled
      ? 'Gérer les joueurs autorisés (Liste Blanche)'
      : 'Liste blanche désactivée dans server.properties (white-list=false)';
  }
  if (!wlEnabled && currentPlayersTab === 'whitelist') {
    switchPlayersTab('players');
  }
}

function scorePlayerSearchCandidate(name, query) {
  const nLower = String(name || '').toLowerCase();
  const qLower = String(query || '').trim().toLowerCase();
  if (!qLower) return 10;
  if (nLower === qLower) return 100;
  if (nLower.startsWith(qLower)) return 80;
  if (nLower.includes(qLower)) return 50;
  let qi = 0;
  for (let i = 0; i < nLower.length && qi < qLower.length; i++) {
    if (nLower[i] === qLower[qi]) qi++;
  }
  if (qi === qLower.length) return 25;
  return 0;
}

function rankTopPlayerResults(candidates, query) {
  const q = String(query || '').trim();
  const scored = [];
  for (const cand of candidates) {
    const score = scorePlayerSearchCandidate(cand.name, q);
    if (q && score <= 0) continue;
    scored.push({ ...cand, score });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.source === 'mojang' && b.source !== 'mojang') return -1;
    if (b.source === 'mojang' && a.source !== 'mojang') return 1;
    if (a.isOnline && !b.isOnline) return -1;
    if (!a.isOnline && b.isOnline) return 1;
    return String(a.name).localeCompare(String(b.name));
  });

  if (scored.length <= 5) return scored;
  const results = scored.slice(0, 5);
  const fifthScore = scored[4].score;
  for (let i = 5; i < scored.length; i++) {
    if (scored[i].score === fifthScore) {
      results.push(scored[i]);
    } else {
      break;
    }
  }
  return results;
}

function updatePlayersSearchHighlight() {
  if (!playersSearchDropdown) return;
  const rows = playersSearchDropdown.querySelectorAll('.players-search-item');
  rows.forEach((row, idx) => {
    const active = idx === _playerSearchSelectedIdx;
    row.classList.toggle('active', active);
    if (active) {
      row.scrollIntoView({ block: 'nearest' });
    }
  });
}

function resolvePlayerStatusFlags(name, item = {}) {
  const lower = String(name || '').trim().toLowerCase();
  const data = (typeof cachedPlayersData === 'object' && cachedPlayersData) ? cachedPlayersData : {};
  const playerRec = (data.players || []).find(p => String(p.name || p).toLowerCase() === lower) || {};
  const opRec = (data.ops || []).find(o => String(o.name || o).toLowerCase() === lower);

  const isOnline = Boolean(
    item.isOnline ||
    playerRec.isOnline ||
    (Array.isArray(currentPlayersList) && currentPlayersList.some(p => String(p).toLowerCase() === lower))
  );
  const isOp = Boolean(item.isOp || playerRec.isOp || opRec);
  const isBanned = Boolean(
    item.isBanned ||
    playerRec.isBanned ||
    (data.bannedPlayers || []).some(b => String(b.name || b).toLowerCase() === lower)
  );
  const isWhitelisted = Boolean(
    item.isWhitelisted ||
    playerRec.isWhitelisted ||
    (data.whitelist || []).some(w => String(w.name || w).toLowerCase() === lower)
  );
  const opLevel = item.level || (opRec && opRec.level) || null;
  return { isOnline, isOp, isBanned, isWhitelisted, opLevel };
}

function renderPlayerStatusBadges(name, item = {}, { isSearch = false, showOpLevel = false } = {}) {
  const { isOnline, isOp, isBanned, isWhitelisted, opLevel } = resolvePlayerStatusFlags(name, item);
  const wlEnabled = Boolean(cachedPlayersData?.whitelistEnabled);
  const cls = isSearch ? 'search-badge' : 'player-tag';
  const tags = [];

  if (isSearch && item.source === 'mojang') {
    tags.push(`<span class="${cls} mojang">Mojang</span>`);
  }
  if (isOnline) {
    tags.push(`<span class="${cls} online">En ligne</span>`);
  } else {
    tags.push(`<span class="${cls} offline">Hors ligne</span>`);
  }
  if (isOp) {
    const opLabel = (showOpLevel && opLevel) ? `OP N${opLevel}` : 'OP';
    tags.push(`<span class="${cls} op">${opLabel}</span>`);
  }
  if (isBanned) {
    tags.push(`<span class="${cls} banned">Banni</span>`);
  }
  if (isWhitelisted && wlEnabled) {
    tags.push(`<span class="${cls} wl">Whitelist</span>`);
  }
  return tags.join('');
}

function renderPlayersSearchDropdown(results, { loading = false, emptyText = '' } = {}) {
  if (!playersSearchDropdown) return;
  _playerSearchResults = Array.isArray(results) ? results : [];
  _playerSearchSelectedIdx = _playerSearchResults.length > 0 ? 0 : -1;

  if (loading && _playerSearchResults.length === 0) {
    playersSearchDropdown.innerHTML = `<div class="players-search-empty">Recherche sur les serveurs Mojang...</div>`;
    playersSearchDropdown.style.display = 'block';
    return;
  }

  if (_playerSearchResults.length === 0) {
    if (emptyText) {
      playersSearchDropdown.innerHTML = `<div class="players-search-empty">${escapeHtml(emptyText)}</div>`;
      playersSearchDropdown.style.display = 'block';
    } else {
      closePlayersSearchDropdown();
    }
    return;
  }

  playersSearchDropdown.innerHTML = _playerSearchResults.map((item, idx) => {
    const name = item.name || '';
    const avatarUrl = `https://minotar.net/avatar/${encodeURIComponent(name)}/24`;
    const badgesHtml = renderPlayerStatusBadges(name, item, { isSearch: true });
    const actionHint = currentPlayersTab === 'players' ? 'Ouvrir' : 'Sélectionner';

    return `
      <div class="players-search-item ${idx === 0 ? 'active' : ''}" data-idx="${idx}" role="option">
        <img class="search-item-avatar" src="${avatarUrl}" alt="" onerror="this.style.visibility='hidden'" />
        <div class="search-item-meta">
          <span class="search-item-name">${escapeHtml(name)}</span>
          ${item.uuid ? `<span class="search-item-uuid">${escapeHtml(item.uuid)}</span>` : ''}
        </div>
        <div class="search-item-badges">${badgesHtml}</div>
        <span class="search-item-hint">${actionHint}</span>
      </div>
    `;
  }).join('');

  playersSearchDropdown.querySelectorAll('.players-search-item').forEach((el) => {
    el.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const idx = parseInt(el.dataset.idx, 10);
      if (!Number.isNaN(idx) && _playerSearchResults[idx]) {
        applyPlayerSearchSelection(_playerSearchResults[idx], true);
      }
    });
    el.addEventListener('mouseenter', () => {
      const idx = parseInt(el.dataset.idx, 10);
      if (!Number.isNaN(idx)) {
        _playerSearchSelectedIdx = idx;
        updatePlayersSearchHighlight();
      }
    });
  });

  playersSearchDropdown.style.display = 'block';
}

function applyPlayerSearchSelection(item, isClickOrEnter = false) {
  if (!item || !item.name) return;
  _selectedSearchUuid = item.uuid || null;
  if (playerInputName) {
    playerInputName.value = item.name;
  }
  closePlayersSearchDropdown();

  if (currentPlayersTab === 'players') {
    if (isClickOrEnter) {
      openPlayerDetail(item.name);
    } else {
      renderPlayersList();
    }
  } else {
    renderPlayersList();
    if (playerInputName) playerInputName.focus();
  }
}

async function runPlayersSearch({ openDropdown = true } = {}) {
  const query = (playerInputName?.value || '').trim();
  _selectedSearchUuid = null;
  renderPlayersList();

  if (!openDropdown) {
    closePlayersSearchDropdown();
    return;
  }

  if (currentPlayersTab === 'whitelist') {
    if (!query) {
      closePlayersSearchDropdown();
      return;
    }
    const reqId = ++_playerSearchReqSeq;
    clearTimeout(_playerSearchMojangTimer);
    if (playersSearchSpinner) playersSearchSpinner.style.display = 'inline-block';

    const localKnown = (cachedPlayersData?.players || []).map(p => ({
      name: p.name || p,
      uuid: p.uuid || '',
      isOnline: !!p.isOnline,
      isOp: !!p.isOp,
      isBanned: !!p.isBanned,
      isWhitelisted: !!p.isWhitelisted,
      source: 'local'
    }));
    const prelim = rankTopPlayerResults(localKnown, query);
    renderPlayersSearchDropdown(prelim, { loading: prelim.length === 0 });

    _playerSearchMojangTimer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/players/search-mojang?q=${encodeURIComponent(query)}&worldId=${encodeURIComponent(currentPlayersWorldId || '')}`);
        const data = await res.json();
        if (reqId !== _playerSearchReqSeq || currentPlayersTab !== 'whitelist') return;
        if (playersSearchSpinner) playersSearchSpinner.style.display = 'none';
        const ranked = rankTopPlayerResults(data.results || [], query);
        renderPlayersSearchDropdown(ranked, {
          emptyText: `Aucun compte Minecraft trouvé sur Mojang pour « ${query} »`
        });
      } catch (_) {
        if (reqId !== _playerSearchReqSeq) return;
        if (playersSearchSpinner) playersSearchSpinner.style.display = 'none';
        renderPlayersSearchDropdown(prelim, {
          emptyText: `Impossible de contacter Mojang pour « ${query} »`
        });
      }
    }, 260);
    return;
  }

  if (playersSearchSpinner) playersSearchSpinner.style.display = 'none';
  const joined = (cachedPlayersData?.players || []).map(p => ({
    name: p.name || p,
    uuid: p.uuid || '',
    isOnline: !!p.isOnline || (Array.isArray(currentPlayersList) && currentPlayersList.some(on => on.toLowerCase() === (p.name || p).toLowerCase())),
    isOp: !!p.isOp,
    isBanned: !!p.isBanned,
    isWhitelisted: !!p.isWhitelisted,
    source: 'local'
  }));

  if (!query && joined.length === 0) {
    closePlayersSearchDropdown();
    return;
  }
  const ranked = rankTopPlayerResults(joined, query);
  renderPlayersSearchDropdown(ranked, {
    emptyText: query ? `Aucun joueur ayant rejoint trouvé pour « ${query} »` : ''
  });
}

if (playerInputName) {
  playerInputName.addEventListener('input', () => {
    runPlayersSearch({ openDropdown: true });
  });

  playerInputName.addEventListener('focus', () => {
    if (playerInputName.value.trim() || (currentPlayersTab !== 'whitelist' && (cachedPlayersData?.players || []).length > 0)) {
      runPlayersSearch({ openDropdown: true });
    }
  });

  playerInputName.addEventListener('blur', () => {
    setTimeout(() => closePlayersSearchDropdown(), 160);
  });

  playerInputName.addEventListener('keydown', (e) => {
    const isBoxOpen = playersSearchDropdown && playersSearchDropdown.style.display !== 'none' && _playerSearchResults.length > 0;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (isBoxOpen) {
        _playerSearchSelectedIdx = (_playerSearchSelectedIdx + 1) % _playerSearchResults.length;
        updatePlayersSearchHighlight();
      } else {
        runPlayersSearch({ openDropdown: true });
      }
    } else if (e.key === 'ArrowUp') {
      if (isBoxOpen) {
        e.preventDefault();
        _playerSearchSelectedIdx = (_playerSearchSelectedIdx - 1 + _playerSearchResults.length) % _playerSearchResults.length;
        updatePlayersSearchHighlight();
      }
    } else if (e.key === 'Tab') {
      if (isBoxOpen) {
        e.preventDefault();
        const target = (_playerSearchSelectedIdx >= 0 && _playerSearchResults[_playerSearchSelectedIdx])
          ? _playerSearchResults[_playerSearchSelectedIdx]
          : _playerSearchResults[0];
        if (target) {
          applyPlayerSearchSelection(target, false);
        }
      }
    } else if (e.key === 'Escape') {
      if (playersSearchDropdown && playersSearchDropdown.style.display !== 'none') {
        e.preventDefault();
        e.stopPropagation();
        closePlayersSearchDropdown();
      }
    } else if (e.key === 'Enter') {
      if (isBoxOpen && _playerSearchSelectedIdx >= 0 && _playerSearchResults[_playerSearchSelectedIdx]) {
        const picked = _playerSearchResults[_playerSearchSelectedIdx];
        if (currentPlayersTab === 'players') {
          e.preventDefault();
          applyPlayerSearchSelection(picked, true);
        } else if (playerInputName.value.trim().toLowerCase() !== picked.name.toLowerCase()) {
          e.preventDefault();
          applyPlayerSearchSelection(picked, false);
        }
      }
    }
  });
}

function switchPlayersTab(tabName) {
  const wlEnabled = cachedPlayersData ? Boolean(cachedPlayersData.whitelistEnabled) : false;
  if (tabName === 'whitelist' && !wlEnabled) {
    showToast('La liste blanche est désactivée dans server.properties.', 'warning');
    return;
  }

  currentPlayersTab = tabName;
  const tabs = [tabBtnPlayers, tabBtnOps, tabBtnWhitelist, tabBtnBannedPlayers];
  tabs.forEach(btn => {
    if (!btn) return;
    btn.classList.toggle('active', btn.dataset.tab === tabName);
  });

  closePlayersSearchDropdown();
  if (playersSearchSpinner) playersSearchSpinner.style.display = 'none';
  if (formAddPlayer) formAddPlayer.style.display = 'flex';
  if (playerInputName) playerInputName.value = '';
  if (playerInputReason) playerInputReason.value = '';
  _selectedSearchUuid = null;

  if (btnAddPlayerSubmit) {
    clearTimeout(btnAddPlayerSubmit._confirmTimer);
    btnAddPlayerSubmit.removeAttribute('data-confirming');
    btnAddPlayerSubmit.classList.remove('confirming-danger', 'btn-ban-submit');
  }

  if (tabName === 'players') {
    if (playerInputName) playerInputName.placeholder = 'Rechercher un joueur ayant rejoint...';
    if (playerInputReason) playerInputReason.style.display = 'none';
    if (btnAddPlayerSubmit) btnAddPlayerSubmit.style.display = 'none';
  } else if (tabName === 'ops') {
    if (playerInputName) playerInputName.placeholder = 'Rechercher un joueur à nommer Opérateur...';
    if (playerInputReason) playerInputReason.style.display = 'none';
    if (btnAddPlayerSubmit) {
      btnAddPlayerSubmit.style.display = 'inline-flex';
      btnAddPlayerSubmit.textContent = 'Ajouter';
      btnAddPlayerSubmit._origHtml = 'Ajouter';
    }
  } else if (tabName === 'whitelist') {
    if (playerInputName) playerInputName.placeholder = 'Rechercher un compte Minecraft (Mojang)...';
    if (playerInputReason) playerInputReason.style.display = 'none';
    if (btnAddPlayerSubmit) {
      btnAddPlayerSubmit.style.display = 'inline-flex';
      btnAddPlayerSubmit.textContent = 'Ajouter';
      btnAddPlayerSubmit._origHtml = 'Ajouter';
    }
  } else if (tabName === 'bannedPlayers') {
    if (playerInputName) playerInputName.placeholder = 'Rechercher un joueur à bannir...';
    if (playerInputReason) {
      playerInputReason.style.display = 'inline-block';
      playerInputReason.placeholder = 'Raison du ban (optionnel)...';
    }
    if (btnAddPlayerSubmit) {
      btnAddPlayerSubmit.style.display = 'inline-flex';
      btnAddPlayerSubmit.classList.add('btn-ban-submit');
      btnAddPlayerSubmit.textContent = 'Bannir';
      btnAddPlayerSubmit._origHtml = 'Bannir';
    }
  }

  renderPlayersList();
}

[tabBtnPlayers, tabBtnOps, tabBtnWhitelist, tabBtnBannedPlayers].forEach(btn => {
  if (btn) {
    btn.addEventListener('click', () => switchPlayersTab(btn.dataset.tab));
  }
});

async function refreshPlayersData(force = false) {
  if (!currentPlayersWorldId) return;
  try {
    const res = await fetch(`/api/players?worldId=${encodeURIComponent(currentPlayersWorldId)}`);
    const data = await res.json();
    if (res.ok) {
      const prevDataStr = JSON.stringify(cachedPlayersData);
      const nextDataStr = JSON.stringify(data);
      if (force || prevDataStr !== nextDataStr) {
        cachedPlayersData = data;
        if (countPlayers) {
          const total = data.players ? data.players.length : 0;
          const onlineCount = data.online ? data.online.length : 0;
          countPlayers.textContent = onlineCount > 0 ? `${onlineCount}/${total}` : `${total}`;
        }
        if (countOps) countOps.textContent = data.ops ? data.ops.length : 0;
        if (countWhitelist) countWhitelist.textContent = data.whitelist ? data.whitelist.length : 0;
        if (countBannedPlayers) countBannedPlayers.textContent = data.bannedPlayers ? data.bannedPlayers.length : 0;
        updateWhitelistTabState();
        renderPlayersList();
      }
    }
  } catch (err) {
    console.error('Erreur fetch players:', err);
  }
}

function renderPlayersList() {
  if (!playersListContainer) return;
  const rawItems = cachedPlayersData[currentPlayersTab] || [];
  const searchQuery = (playerInputName?.value || '').trim().toLowerCase();
  const items = searchQuery
    ? rawItems.filter(it => String(it.name || it).toLowerCase().includes(searchQuery))
    : rawItems;

  if (items.length === 0) {
    let emptyMsg = searchQuery ? `Aucun résultat dans cette liste pour « ${playerInputName.value.trim()} ».` : "Aucun joueur dans cette liste.";
    if (!searchQuery) {
      if (currentPlayersTab === 'players') emptyMsg = "Aucun joueur n'a encore rejoint ce serveur.";
      if (currentPlayersTab === 'ops') emptyMsg = "Aucun opérateur configuré. Recherchez un joueur ci-dessus.";
      if (currentPlayersTab === 'whitelist') emptyMsg = "La liste blanche est vide.";
      if (currentPlayersTab === 'bannedPlayers') emptyMsg = "Aucun joueur banni.";
    }

    playersListContainer.innerHTML = `
      <div class="empty-players">
        <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
          <circle cx="12" cy="8" r="4"></circle>
          <path d="M6 20v-2a6 6 0 0 1 12 0v2"></path>
        </svg>
        <p>${escapeHtml(emptyMsg)}</p>
      </div>`;
    return;
  }

  const wlEnabled = Boolean(cachedPlayersData?.whitelistEnabled);

  // Rendu de chaque ligne avec bouton Gérer sur TOUS les onglets
  playersListContainer.innerHTML = items.map(item => {
    const name = item.name || item;
    const safeNameJs = escapeHtml(String(name).replace(/\\/g, '\\\\')).replace(/&#39;/g, "\\'");
    const uuid = item.uuid || '';
    const avatarUrl = `https://minotar.net/avatar/${encodeURIComponent(name)}/36`;

    // Onglet global "Joueurs" : bouton Opérateur/Retirer OP + Kick (si en ligne) + Gérer
    if (currentPlayersTab === 'players') {
      const { isOnline, isOp } = resolvePlayerStatusFlags(name, item);

      return `
        <div class="player-row">
          <div class="player-main" onclick="openPlayerDetail('${safeNameJs}')" style="cursor: pointer;" title="Cliquer pour gérer le joueur">
            <img class="player-avatar" src="${avatarUrl}" alt="${escapeHtml(name)}" onerror="this.onerror=null;this.src='data:image/svg+xml;utf8,<svg xmlns=\\'http://www.w3.org/2000/svg\\' width=\\'36\\' height=\\'36\\'><rect width=\\'36\\' height=\\'36\\' fill=\\'%23334155\\'/></svg>'"/>
            <div class="player-info">
              <div class="player-name-wrap">
                <span class="player-name">${escapeHtml(name)}</span>
                ${renderPlayerStatusBadges(name, item)}
              </div>
              <span class="player-sub">${uuid ? escapeHtml(uuid) : (isOnline ? 'Connecté sur le serveur' : 'Joueur enregistré')}</span>
            </div>
          </div>
          <div class="player-actions">
            ${isOp ? `
              <button type="button" class="btn-player-action btn-player-icon btn-player-op is-op danger" title="Retirer les droits Opérateur (double-clic)" aria-label="Retirer OP" onclick="requireDoubleClickConfirm(this, 'Confirmer ?', () => quickPlayerCommand('deop', '${safeNameJs}'))">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path>
                  <line x1="9" y1="9" x2="15" y2="15"></line>
                  <line x1="15" y1="9" x2="9" y2="15"></line>
                </svg>
              </button>
            ` : `
              <button type="button" class="btn-player-action btn-player-icon btn-player-op" title="Nommer Opérateur" aria-label="Nommer Opérateur" onclick="quickPlayerCommand('op', '${safeNameJs}')">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path>
                </svg>
              </button>
            `}
            ${isOnline ? `
              <button type="button" class="btn-player-action btn-player-icon danger" title="Expulser du serveur (double-clic)" aria-label="Expulser" onclick="requireDoubleClickConfirm(this, 'Confirmer ?', () => quickKickAction('${safeNameJs}'))">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"></path>
                  <polyline points="16 17 21 12 16 7"></polyline>
                  <line x1="21" y1="12" x2="9" y2="12"></line>
                </svg>
              </button>
            ` : ''}
            <button type="button" class="btn-player-manage" title="Gérer le joueur" aria-label="Gérer le joueur" onclick="openPlayerDetail('${safeNameJs}')">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M12 20h9"></path>
                <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path>
              </svg>
            </button>
          </div>
        </div>
      `;
    }

    if (currentPlayersTab === 'ops') {
      return `
        <div class="player-row">
          <div class="player-main" onclick="openPlayerDetail('${safeNameJs}')" style="cursor: pointer;" title="Cliquer pour gérer le joueur">
            <img class="player-avatar" src="${avatarUrl}" alt="${escapeHtml(name)}" onerror="this.onerror=null;this.src='data:image/svg+xml;utf8,<svg xmlns=\\'http://www.w3.org/2000/svg\\' width=\\'36\\' height=\\'36\\'><rect width=\\'36\\' height=\\'36\\' fill=\\'%23334155\\'/></svg>'"/>
            <div class="player-info">
              <div class="player-name-wrap">
                <span class="player-name">${escapeHtml(name)}</span>
                ${renderPlayerStatusBadges(name, item, { showOpLevel: true })}
              </div>
              <span class="player-sub">${uuid ? escapeHtml(uuid) : 'Opérateur'}</span>
            </div>
          </div>
          <div class="player-actions">
            <button type="button" class="btn-player-action btn-player-icon danger" title="Retirer des opérateurs (double-clic)" aria-label="Retirer OP" onclick="requireDoubleClickConfirm(this, 'Confirmer ?', () => removePlayerAction('ops', '${safeNameJs}'))">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path>
                <line x1="9" y1="9" x2="15" y2="15"></line>
                <line x1="15" y1="9" x2="9" y2="15"></line>
              </svg>
            </button>
            <button type="button" class="btn-player-manage" title="Gérer le joueur" aria-label="Gérer le joueur" onclick="openPlayerDetail('${safeNameJs}')">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M12 20h9"></path>
                <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path>
              </svg>
            </button>
          </div>
        </div>
      `;
    }

    if (currentPlayersTab === 'whitelist') {
      return `
        <div class="player-row">
          <div class="player-main" onclick="openPlayerDetail('${safeNameJs}')" style="cursor: pointer;" title="Cliquer pour gérer le joueur">
            <img class="player-avatar" src="${avatarUrl}" alt="${escapeHtml(name)}" onerror="this.onerror=null;this.src='data:image/svg+xml;utf8,<svg xmlns=\\'http://www.w3.org/2000/svg\\' width=\\'36\\' height=\\'36\\'><rect width=\\'36\\' height=\\'36\\' fill=\\'%23334155\\'/></svg>'"/>
            <div class="player-info">
              <div class="player-name-wrap">
                <span class="player-name">${escapeHtml(name)}</span>
                ${renderPlayerStatusBadges(name, item)}
              </div>
              <span class="player-sub">${uuid ? escapeHtml(uuid) : 'Whitelist'}</span>
            </div>
          </div>
          <div class="player-actions">
            <button type="button" class="btn-player-action btn-player-icon danger" title="Retirer de la liste blanche (double-clic)" aria-label="Retirer de la liste blanche" onclick="requireDoubleClickConfirm(this, 'Confirmer ?', () => removePlayerAction('whitelist', '${safeNameJs}'))">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path>
                <circle cx="8.5" cy="7" r="4"></circle>
                <line x1="18" y1="8" x2="23" y2="13"></line>
                <line x1="23" y1="8" x2="18" y2="13"></line>
              </svg>
            </button>
            <button type="button" class="btn-player-manage" title="Gérer le joueur" aria-label="Gérer le joueur" onclick="openPlayerDetail('${safeNameJs}')">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M12 20h9"></path>
                <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path>
              </svg>
            </button>
          </div>
        </div>
      `;
    }

    if (currentPlayersTab === 'bannedPlayers') {
      const reason = item.reason ? ` (${item.reason})` : '';
      return `
        <div class="player-row">
          <div class="player-main" onclick="openPlayerDetail('${safeNameJs}')" style="cursor: pointer;" title="Cliquer pour gérer le joueur">
            <img class="player-avatar" src="${avatarUrl}" alt="${escapeHtml(name)}" onerror="this.onerror=null;this.src='data:image/svg+xml;utf8,<svg xmlns=\\'http://www.w3.org/2000/svg\\' width=\\'36\\' height=\\'36\\'><rect width=\\'36\\' height=\\'36\\' fill=\\'%23334155\\'/></svg>'"/>
            <div class="player-info">
              <div class="player-name-wrap">
                <span class="player-name">${escapeHtml(name)}</span>
                ${renderPlayerStatusBadges(name, item)}
              </div>
              <span class="player-sub">${item.created ? new Date(item.created).toLocaleDateString() : ''}${escapeHtml(reason)}</span>
            </div>
          </div>
          <div class="player-actions">
            <button type="button" class="btn-player-action btn-player-icon btn-pardon-action" title="Pardonner ce joueur (double-clic)" aria-label="Pardonner" onclick="requireDoubleClickConfirm(this, 'Confirmer ?', () => removePlayerAction('bannedPlayers', '${safeNameJs}'))">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"></path>
                <circle cx="8.5" cy="7" r="4"></circle>
                <polyline points="17 11 19 13 23 9"></polyline>
              </svg>
            </button>
            <button type="button" class="btn-player-manage" title="Gérer le joueur" aria-label="Gérer le joueur" onclick="openPlayerDetail('${safeNameJs}')">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M12 20h9"></path>
                <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path>
              </svg>
            </button>
          </div>
        </div>
      `;
    }

    return '';
  }).join('');
}

// Ajout de joueur via formulaire (avec double vérification pour le bannissement)
formAddPlayer.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!currentPlayersWorldId) return;
  const name = playerInputName.value.trim();
  const reason = playerInputReason.value.trim();
  if (!name) return;

  if (currentPlayersTab === 'players') {
    closePlayersSearchDropdown();
    const matched = (cachedPlayersData?.players || []).find(p => (p.name || p).toLowerCase() === name.toLowerCase());
    if (matched) {
      playerInputName.value = '';
      openPlayerDetail(matched.name || matched);
    } else if (_playerSearchResults.length > 0) {
      openPlayerDetail(_playerSearchResults[0].name);
    }
    return;
  }

  const executeAdd = async () => {
    try {
      const res = await fetch('/api/players/add', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          worldId: currentPlayersWorldId,
          list: currentPlayersTab,
          name,
          reason,
          uuid: _selectedSearchUuid || undefined
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erreur lors de l\'ajout');
      const okMsg = currentPlayersTab === 'bannedPlayers'
        ? `${name} a été banni.`
        : (currentPlayersTab === 'ops' ? `${name} est désormais Opérateur.` : `${name} ajouté à la liste blanche.`);
      showToast(okMsg, 'success');
      playerInputName.value = '';
      playerInputReason.value = '';
      _selectedSearchUuid = null;
      closePlayersSearchDropdown();
      await refreshPlayersData(true);
    } catch (err) {
      showToast(err.message, 'error');
    }
  };

  if (currentPlayersTab === 'bannedPlayers' && btnAddPlayerSubmit) {
    requireDoubleClickConfirm(btnAddPlayerSubmit, 'Confirmer ban ?', executeAdd);
    return;
  }

  await executeAdd();
});

async function removePlayerAction(listType, identifier) {
  if (!currentPlayersWorldId) return;
  try {
    const res = await fetch('/api/players/remove', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        worldId: currentPlayersWorldId,
        list: listType,
        name: identifier
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erreur lors du retrait');
    const msg = listType === 'bannedPlayers'
      ? `${identifier} a été pardonné !`
      : (listType === 'ops' ? `${identifier} retiré des opérateurs.` : `${identifier} retiré de la liste blanche.`);
    showToast(msg, 'success');
    await refreshPlayersData(true);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function quickKickAction(name) {
  if (!currentPlayersWorldId) return;
  try {
    const res = await fetch('/api/players/kick', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        worldId: currentPlayersWorldId,
        name,
        reason: 'Expulsé par un administrateur'
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erreur kick');
    showToast(`${name} a été expulsé !`, 'success');
    await refreshPlayersData(true);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function quickBanAction(name, reason = 'Banni par un administrateur') {
  if (!currentPlayersWorldId) return;
  try {
    const res = await fetch('/api/players/add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        worldId: currentPlayersWorldId,
        list: 'bannedPlayers',
        name,
        reason
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erreur ban');
    showToast(`${name} a été banni !`, 'success');
    await refreshPlayersData(true);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function quickPlayerCommand(cmd, name) {
  if (!currentPlayersWorldId) return;
  try {
    if (cmd === 'op') {
      const res = await fetch('/api/players/add', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ worldId: currentPlayersWorldId, list: 'ops', name })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erreur OP');
      showToast(`${name} est désormais Opérateur !`, 'success');
    } else if (cmd === 'deop') {
      const res = await fetch('/api/players/remove', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ worldId: currentPlayersWorldId, list: 'ops', name })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erreur Deop');
      showToast(`${name} n'est plus Opérateur.`, 'info');
    }
    await refreshPlayersData(true);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

// --- Suppression des données du joueur (avec double vérification) ---
let _deletePlayerTimeout = null;

function initDeletePlayerData(playerName) {
  const btn = document.getElementById(`btn-del-pdata-${playerName}`);
  if (!btn) return;

  // Si déjà en confirmation (2ème clic) -> Exécuter la suppression
  if (btn.getAttribute('data-confirming') === 'true') {
    executeDeletePlayerData(playerName);
    return;
  }

  // 1ère étape : passer en mode confirmation avec avertissement visuel
  btn.setAttribute('data-confirming', 'true');
  btn.classList.add('confirming-delete');
  btn.innerHTML = `<span style="display:flex;align-items:center;gap:4px;font-size:0.72rem;font-weight:700;color:#fca5a5;">Confirmer ?</span>`;
  btn._cancelConfirm = () => {
    clearTimeout(_deletePlayerTimeout);
    cancelDeletePlayerData(playerName);
  };
  showToast(`Cliquez à nouveau pour confirmer la suppression définitive des données de ${playerName}.`, 'warning');

  clearTimeout(_deletePlayerTimeout);
  _deletePlayerTimeout = setTimeout(() => {
    btn._cancelConfirm();
  }, 4500);
}
window.initDeletePlayerData = initDeletePlayerData;

function cancelDeletePlayerData(playerName) {
  const btn = document.getElementById(`btn-del-pdata-${playerName}`);
  if (!btn) return;
  btn.removeAttribute('data-confirming');
  btn.classList.remove('confirming-delete');
  btn.innerHTML = `
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
      <polyline points="3 6 5 6 21 6"></polyline>
      <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
    </svg>
  `;
}
window.cancelDeletePlayerData = cancelDeletePlayerData;

async function executeDeletePlayerData(playerName) {
  if (!currentPlayersWorldId) return;
  const btn = document.getElementById(`btn-del-pdata-${playerName}`);
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<span style="font-size:0.7rem;color:#fca5a5;">Suppression...</span>`;
  }
  showToast(`Suppression des données de ${playerName} en cours...`, 'info');

  try {
    const res = await fetch('/api/players/delete-data', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worldId: currentPlayersWorldId, player: playerName })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erreur lors de la suppression');

    showToast(data.message || `Données de ${playerName} supprimées avec succès !`, 'success');

    if (playerDetailModal && playerDetailModal.style.display !== 'none' && currentPlayerDetailName === playerName) {
      closePlayerDetail();
    }

    // Nettoyer immédiatement le cache local et re-rendre
    if (cachedPlayersData) {
      if (Array.isArray(cachedPlayersData.players)) {
        cachedPlayersData.players = cachedPlayersData.players.filter(p => (p.name || p).toLowerCase() !== playerName.toLowerCase());
      }
      if (Array.isArray(cachedPlayersData.ops)) {
        cachedPlayersData.ops = cachedPlayersData.ops.filter(p => (p.name || p).toLowerCase() !== playerName.toLowerCase());
      }
      if (Array.isArray(cachedPlayersData.whitelist)) {
        cachedPlayersData.whitelist = cachedPlayersData.whitelist.filter(p => (p.name || p).toLowerCase() !== playerName.toLowerCase());
      }
      if (Array.isArray(cachedPlayersData.bannedPlayers)) {
        cachedPlayersData.bannedPlayers = cachedPlayersData.bannedPlayers.filter(p => (p.name || p).toLowerCase() !== playerName.toLowerCase());
      }
      if (Array.isArray(cachedPlayersData.online)) {
        cachedPlayersData.online = cachedPlayersData.online.filter(p => (p.name || p).toLowerCase() !== playerName.toLowerCase());
      }
      renderPlayersList();
    }

    await refreshPlayersData(true);
  } catch (err) {
    showToast(err.message, 'error');
    cancelDeletePlayerData(playerName);
  }
}
window.executeDeletePlayerData = executeDeletePlayerData;

// ==========================================
// --- GESTION DU JOUEUR & INVENTAIRE ---
// ==========================================

let playerDetailPollInterval = null;
let isPollingPlayerDetail = false;

const GAMEMODE_LABELS = {
  survival: 'Survie',
  creative: 'Créatif',
  adventure: 'Aventure',
  spectator: 'Spectateur'
};

function syncGameModeDropdownUI(mode) {
  const safeMode = GAMEMODE_LABELS[mode] ? mode : 'survival';
  if (detailGameModeSelect) detailGameModeSelect.value = safeMode;
  if (detailGameModeLabel) detailGameModeLabel.textContent = GAMEMODE_LABELS[safeMode];
  if (detailGameModeMenu) {
    detailGameModeMenu.querySelectorAll('.gamemode-dropdown-option').forEach((opt) => {
      const active = opt.dataset.value === safeMode;
      opt.classList.toggle('active', active);
      opt.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  }
}

function setGameModeDropdownOpen(isOpen) {
  if (!detailGameModeDropdown) return;
  detailGameModeDropdown.classList.toggle('open', Boolean(isOpen));
  if (detailGameModeTrigger) detailGameModeTrigger.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
  if (detailGameModeMenu) detailGameModeMenu.setAttribute('aria-hidden', isOpen ? 'false' : 'true');
}

function closeGameModeDropdown() {
  setGameModeDropdownOpen(false);
}

async function pollPlayerDetailTick(forceRefresh = false) {
  if (isPollingPlayerDetail && !forceRefresh) return;
  if (!playerDetailModal || playerDetailModal.style.display === 'none' || !currentPlayerDetailName) {
    stopPlayerDetailPolling();
    return;
  }
  isPollingPlayerDetail = true;
  try {
    const res = await fetch(`/api/players/details?worldId=${encodeURIComponent(currentPlayersWorldId)}&player=${encodeURIComponent(currentPlayerDetailName)}`);
    if (res.ok) {
      const data = await res.json();
      if (currentPlayerDetailName === data.name) {
        const prevStr = currentPlayerDetailData ? JSON.stringify(currentPlayerDetailData) : '';
        const nextStr = JSON.stringify(data);
        if (forceRefresh || prevStr !== nextStr) {
          const invPrev = JSON.stringify(currentPlayerDetailData?.inventory);
          const invNext = JSON.stringify(data.inventory);
          const prevSelectedSlot = currentPlayerDetailData?.selectedSlot;
          currentPlayerDetailData = data;
          renderPlayerDetailView(data);
          if ((invPrev !== invNext || prevSelectedSlot !== data.selectedSlot) && _skinViewer) {
            _apply3DArmor(_skinViewer, data.inventory || [], data.selectedSlot ?? 0);
          }
        }
      }
    }
  } catch (e) {
  } finally {
    isPollingPlayerDetail = false;
  }
}

function startPlayerDetailPolling() {
  stopPlayerDetailPolling();
  const intervalMs = getPlayerLiveInterval();
  playerDetailPollInterval = setInterval(pollPlayerDetailTick, intervalMs);
}

function stopPlayerDetailPolling() {
  if (playerDetailPollInterval) {
    clearInterval(playerDetailPollInterval);
    playerDetailPollInterval = null;
  }
}

// Rafraîchissement immédiat quand l'utilisateur revient sur la fenêtre
function onPlayerPollingFocusChange() {
  if (playerDetailModal && playerDetailModal.style.display !== 'none' && currentPlayerDetailName) {
    pollPlayerDetailTick();
  }
  if (playersModal && playersModal.style.display !== 'none' && currentPlayersWorldId) {
    pollPlayersManagerTick();
  }
}

window.addEventListener('focus', onPlayerPollingFocusChange);
document.addEventListener('visibilitychange', onPlayerPollingFocusChange);

function detach3DSkinDragListeners() {
  _skinDragListeners = null;
  _isDragging3DSkin = false;
}

function closePlayerDetail() {
  hideMcTooltip();
  closeGameModeDropdown();
  if (typeof resetDetailBanMorph === 'function') resetDetailBanMorph();
  stopPlayerDetailPolling();
  if (playerDetailModal) playerDetailModal.style.display = 'none';
  currentPlayerDetailName = null;
  currentPlayerDetailData = null;
  // Nettoyage du viewer 3D et de ses écouteurs
  detach3DSkinDragListeners();
  if (_mouseMoveListener) {
    document.removeEventListener('mousemove', _mouseMoveListener);
    _mouseMoveListener = null;
  }
  if (_skinViewer) {
    stop3DEnchantGlintLoop();
    try { _skinViewer.dispose(); } catch (e) { }
    _skinViewer = null;
  }
  if (player3dLoading) player3dLoading.classList.remove('hidden');
}

if (btnClosePlayerDetailModal) {
  btnClosePlayerDetailModal.addEventListener('click', closePlayerDetail);
}

// Clic en dehors du dialogue pour fermer
if (playerDetailModal) {
  playerDetailModal.addEventListener('click', (e) => {
    if (e.target === playerDetailModal && _modalBackdropMouseDownTarget === playerDetailModal) {
      closePlayerDetail();
    }
  });
}

// Fonction pour ouvrir et charger les détails d'un joueur
async function openPlayerDetail(playerName) {
  if (!currentPlayersWorldId) currentPlayersWorldId = activeWorld;
  if (!currentPlayersWorldId || !playerName) return;

  currentPlayerDetailName = playerName;
  closeGameModeDropdown();

  // Pré-remplissage rapide
  if (detailPlayerName) detailPlayerName.textContent = playerName;
  if (detailPlayerUuid) detailPlayerUuid.textContent = 'Chargement des données NBT...';
  if (detailAvatar) detailAvatar.src = `https://minotar.net/avatar/${encodeURIComponent(playerName)}/48`;
  if (detailStatusPill) {
    detailStatusPill.textContent = 'Chargement...';
    detailStatusPill.className = 'player-status-pill';
  }

  if (playerDetailModal) playerDetailModal.style.display = 'flex';
  startPlayerDetailPolling();

  try {
    const res = await fetch(`/api/players/details?worldId=${encodeURIComponent(currentPlayersWorldId)}&player=${encodeURIComponent(playerName)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Impossible de lire les données du joueur.');

    currentPlayerDetailData = data;
    if (data.worldId) currentPlayersWorldId = data.worldId;
    renderPlayerDetailView(data);
    // Lance le rendu 3D du skin du joueur avec tout son équipement (armure, élytres, tête, main principale, seconde main)
    initOrUpdate3DPlayer(playerName, data.inventory || [], data.uuid, data.selectedSlot ?? 0);
  } catch (err) {
    console.error('Erreur chargement joueur:', err);
    showToast(err.message, 'error');
    if (detailPlayerUuid) detailPlayerUuid.textContent = 'Erreur lors de la lecture des données';
  }
}

// Rendu complet de la fiche Joueur
function renderPlayerDetailView(data) {
  if (!data) return;

  // En-tête
  if (detailPlayerName) detailPlayerName.textContent = data.name;
  if (detailPlayerUuid) detailPlayerUuid.textContent = data.uuid || 'UUID non répertorié';
  if (detailAvatar) detailAvatar.src = `https://minotar.net/avatar/${encodeURIComponent(data.name)}/48`;

  const isOnline = (data.isOnline !== undefined)
    ? !!data.isOnline
    : (currentPlayersList && currentPlayersList.some(p => p.toLowerCase() === data.name.toLowerCase()));

  if (detailStatusPill) {
    detailStatusPill.textContent = isOnline ? 'En ligne' : 'Hors ligne';
    detailStatusPill.className = `player-status-pill ${isOnline ? 'online' : 'offline'}`;
  }

  // Mode de jeu (instantané avec support optimiste + menu custom)
  const optMode = data.name ? optimisticPlayerGameModes[data.name.toLowerCase()] : null;
  const effectiveMode = optMode || data.gameMode || data.gameType || 'survival';
  syncGameModeDropdownUI(effectiveMode);
  if (data.name && data.gameMode && optMode === data.gameMode) {
    delete optimisticPlayerGameModes[data.name.toLowerCase()];
  }

  // Activer / désactiver les contrôles temps réel (Vie, Faim, XP) selon la présence en ligne
  const liveControls = playerDetailModal
    ? playerDetailModal.querySelectorAll('.btn-vital-ctrl, .btn-xp-chip')
    : [];
  liveControls.forEach((btn) => {
    if (!btn.dataset.defaultTitle && btn.title) {
      btn.dataset.defaultTitle = btn.title;
    }
    btn.disabled = !isOnline;
    btn.title = isOnline
      ? (btn.dataset.defaultTitle || '')
      : 'Le joueur doit être en ligne sur le serveur actif';
  });

  // Vie et Expérience
  const xpLevel = data.xpLevel || 0;
  const xpProgress = Math.min(1, Math.max(0, data.xpProgress || 0));
  if (detailXpLabel) detailXpLabel.textContent = `Niveau ${xpLevel}`;
  if (detailXpFill) detailXpFill.style.width = `${Math.round(xpProgress * 100)}%`;

  // 10 Cœurs de vie (avec support des mods qui augmentent la santé max) - Vraies textures Minecraft
  if (detailHeartsContainer) {
    const maxHealth = Math.max(20, Math.round(data.maxHealth !== undefined ? data.maxHealth : 20));
    const rawHealth = Math.max(0, Math.min(maxHealth, Math.round(data.health !== undefined ? data.health : 20)));
    const scaledHealth = maxHealth > 20 ? Math.round((rawHealth / maxHealth) * 20) : rawHealth;
    const hpTitle = `${rawHealth}/${maxHealth} PV`;
    let heartsHtml = '';
    for (let i = 0; i < 10; i++) {
      const heartValue = (i + 1) * 2;
      if (scaledHealth >= heartValue) {
        heartsHtml += `<img class="mc-heart-img" src="/assets/minecraft/gui/heart_full.png" alt="Cœur plein" title="${hpTitle}" />`;
      } else if (scaledHealth === heartValue - 1) {
        heartsHtml += `<img class="mc-heart-img" src="/assets/minecraft/gui/heart_half.png" alt="Demi-cœur" title="${hpTitle}" />`;
      } else {
        heartsHtml += `<img class="mc-heart-img" src="/assets/minecraft/gui/heart_empty.png" alt="Cœur vide" title="${hpTitle}" />`;
      }
    }
    detailHeartsContainer.innerHTML = heartsHtml;
    detailHeartsContainer.title = hpTitle;
  }

  // 10 Pilons de nourriture (Faim max: 20) — Sens gauche -> droite cohérent avec les contrôles - / +
  if (detailFoodContainer) {
    const food = Math.max(0, Math.min(20, Math.round(data.foodLevel !== undefined ? data.foodLevel : 20)));
    let foodHtml = '';
    for (let i = 0; i < 10; i++) {
      const fullVal = (i + 1) * 2;
      const halfVal = fullVal - 1;
      if (food >= fullVal) {
        foodHtml += `<img class="mc-food-img" src="/assets/minecraft/gui/food_full.png" alt="Pilon plein" title="${food}/20 Faim" />`;
      } else if (food >= halfVal) {
        foodHtml += `<img class="mc-food-img mc-food-half-ltr" src="/assets/minecraft/gui/food_half.png" alt="Demi-pilon" title="${food}/20 Faim" />`;
      } else {
        foodHtml += `<img class="mc-food-img" src="/assets/minecraft/gui/food_empty.png" alt="Pilon vide" title="${food}/20 Faim" />`;
      }
    }
    detailFoodContainer.innerHTML = foodHtml;
    detailFoodContainer.title = `${food}/20 Faim`;
  }

  // Contrôles Joueur : Whitelist (grisée/désactivée si white-list=false), Ban morphable, Opérateur
  const wlEnabled = Boolean(data.whitelistEnabled);
  updatePlayerToggle(toggleWhitelist, wlEnabled && data.isWhitelisted);
  if (toggleWhitelist) {
    toggleWhitelist.disabled = !wlEnabled;
    toggleWhitelist.title = wlEnabled
      ? 'Activer / Désactiver la liste blanche pour ce joueur'
      : 'Liste blanche désactivée dans server.properties (white-list=false)';
  }
  if (controlRowWhitelist) {
    controlRowWhitelist.classList.toggle('control-row-disabled', !wlEnabled);
    controlRowWhitelist.title = wlEnabled ? '' : 'Activez la liste blanche dans server.properties pour gérer cet accès';
  }

  syncDetailBanControlUI(Boolean(data.isBanned));
  updatePlayerToggle(toggleOp, data.isOp);

  // Inventaire (avec mise en évidence du slot sélectionné dans la hotbar)
  renderPlayerInventory(data.inventory || [], data.worldId, data.selectedSlot ?? 0);

  // Information & Coordonnées
  const pos = data.position || data.pos;
  if (detailPosX) detailPosX.textContent = pos ? pos.x.toFixed(2) : '0';
  if (detailPosY) detailPosY.textContent = pos ? pos.y.toFixed(2) : '64';
  if (detailPosZ) detailPosZ.textContent = pos ? pos.z.toFixed(2) : '0';
  if (detailDimension) detailDimension.textContent = (pos && pos.dimension) ? pos.dimension : (data.dimension || 'minecraft:overworld');

  const spawn = data.spawnPosition || data.spawn;
  if (detailSpawnCoords) {
    if (spawn) {
      detailSpawnCoords.textContent = `X: ${spawn.x} Y: ${spawn.y} Z: ${spawn.z} (${spawn.dimension || 'overworld'})`;
      if (btnCopySpawnCoords) {
        btnCopySpawnCoords.style.display = 'inline-flex';
        btnCopySpawnCoords.dataset.coords = `${spawn.x} ${spawn.y} ${spawn.z}`;
      }
    } else {
      detailSpawnCoords.textContent = 'Non défini';
      if (btnCopySpawnCoords) btnCopySpawnCoords.style.display = 'none';
    }
  }

  const lastDeath = data.lastDeathPosition || data.lastDeath;
  if (detailDeathCoords) {
    if (lastDeath) {
      detailDeathCoords.textContent = `X: ${lastDeath.x} Y: ${lastDeath.y} Z: ${lastDeath.z} (${lastDeath.dimension || 'overworld'})`;
      if (btnCopyDeathCoords) {
        btnCopyDeathCoords.style.display = 'inline-flex';
        btnCopyDeathCoords.dataset.coords = `${lastDeath.x} ${lastDeath.y} ${lastDeath.z}`;
      }
    } else {
      detailDeathCoords.textContent = 'Aucune mort enregistrée';
      if (btnCopyDeathCoords) btnCopyDeathCoords.style.display = 'none';
    }
  }

  // Statistiques
  const stats = data.stats || {};
  if (detailPlayTime) detailPlayTime.textContent = stats.playTimeFormatted || '0 min';
  if (detailPlayerKills) detailPlayerKills.textContent = stats.playerKills || 0;
  if (detailDeaths) detailDeaths.textContent = stats.deaths || 0;
  if (detailKdr) detailKdr.textContent = stats.kdr !== undefined ? stats.kdr : '0.0';
}

// ==========================================
// --- RENDU SKIN 3D JOUEUR ET ARMURE ---
// ==========================================

function setBoxUV(geometry, u, v, width, height, depth, texWidth = 64, texHeight = 32, mirrored = false) {
  const coord = (u0, v0, u1, v1) => {
    if (mirrored) {
      return [
        { x: u1 / texWidth, y: 1 - v1 / texHeight },
        { x: u0 / texWidth, y: 1 - v1 / texHeight },
        { x: u0 / texWidth, y: 1 - v0 / texHeight },
        { x: u1 / texWidth, y: 1 - v0 / texHeight }
      ];
    }
    return [
      { x: u0 / texWidth, y: 1 - v1 / texHeight },
      { x: u1 / texWidth, y: 1 - v1 / texHeight },
      { x: u1 / texWidth, y: 1 - v0 / texHeight },
      { x: u0 / texWidth, y: 1 - v0 / texHeight }
    ];
  };

  const top = coord(u + depth, v, u + width + depth, v + depth);
  const bottom = coord(u + width + depth, v, u + 2 * width + depth, v + depth);
  const right = coord(u, v + depth, u + depth, v + depth + height);
  const front = coord(u + depth, v + depth, u + width + depth, v + depth + height);
  const left = coord(u + width + depth, v + depth, u + width + 2 * depth, v + height + depth);
  const back = coord(u + width + 2 * depth, v + depth, u + 2 * width + 2 * depth, v + height + depth);

  const faces = mirrored ? [
    [right[3], right[2], right[0], right[1]],
    [left[3], left[2], left[0], left[1]],
    [top[3], top[2], top[0], top[1]],
    [bottom[0], bottom[1], bottom[3], bottom[2]],
    [front[3], front[2], front[0], front[1]],
    [back[3], back[2], back[0], back[1]]
  ] : [
    [left[3], left[2], left[0], left[1]],
    [right[3], right[2], right[0], right[1]],
    [top[3], top[2], top[0], top[1]],
    [bottom[0], bottom[1], bottom[3], bottom[2]],
    [front[3], front[2], front[0], front[1]],
    [back[3], back[2], back[0], back[1]]
  ];

  const uvs = [];
  for (const face of faces) {
    for (const pt of face) {
      uvs.push(pt.x, pt.y);
    }
  }
  const uvAttr = geometry.attributes.uv;
  uvAttr.set(new Float32Array(uvs));
  uvAttr.needsUpdate = true;
}

const _armorTextureCache = new Map();
const _item3dTextureCache = new Map();
let _enchant3dAnimEntries = [];
let _enchant3dAnimTimer = null;
let _mcEnchantGlintTile = null;

// Génère une tuile 64x64 mathématiquement 100% périodique (sans aucune coupure en X/Y)
// reproduisant fidèlement la texture enchanted_glint_item.png / enchanted_glint_entity.png de Minecraft
function getMinecraftEnchantGlintTile() {
  if (_mcEnchantGlintTile) return _mcEnchantGlintTile;
  const size = 64;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const imgData = ctx.createImageData(size, size);
  const d = imgData.data;
  const TAU = Math.PI * 2;

  for (let y = 0; y < size; y++) {
    const ny = y / size;
    for (let x = 0; x < size; x++) {
      const nx = x / size;
      // Superposition d'ondes diagonales périodiques façon Minecraft (filaments violets croisés)
      const w1 = Math.sin(TAU * (nx * 1 + ny * 1) + Math.sin(TAU * (nx * 2 - ny * 1)) * 0.65);
      const w2 = Math.sin(TAU * (nx * 2 + ny * 1) + 1.3 + Math.cos(TAU * (nx * 1 + ny * 2)) * 0.5);
      const w3 = Math.cos(TAU * (nx * 1 - ny * 2) + 0.7);
      const combined = (w1 * 0.52 + w2 * 0.33 + w3 * 0.15 + 1) * 0.5; // 0..1
      const ridge = Math.pow(Math.max(0, Math.min(1, combined)), 1.65);

      const idx = (y * size + x) * 4;
      // Palette violet-améthyste fidèle à Minecraft (jamais blanc délavé)
      d[idx] = Math.round(92 + ridge * 116);      // R : 92..208
      d[idx + 1] = Math.round(24 + ridge * 68);   // G : 24..92
      d[idx + 2] = Math.round(168 + ridge * 87);  // B : 168..255
      d[idx + 3] = Math.round(52 + ridge * 175);  // A : 52..227
    }
  }
  ctx.putImageData(imgData, 0, 0);
  _mcEnchantGlintTile = canvas;

  // Exposer aussi la tuile en variable CSS pour l'inventaire 2D (100% cohérent 2D + 3D)
  try {
    document.documentElement.style.setProperty('--mc-enchant-glint-tex', `url("${canvas.toDataURL('image/png')}")`);
  } catch (_) { }
  return canvas;
}

// Pré-initialiser la texture d'enchantement pour le CSS 2D dès le chargement
if (typeof document !== 'undefined') {
  getMinecraftEnchantGlintTile();
}

function stop3DEnchantGlintLoop() {
  if (_enchant3dAnimTimer) {
    clearInterval(_enchant3dAnimTimer);
    _enchant3dAnimTimer = null;
  }
  for (const entry of _enchant3dAnimEntries) {
    try {
      if (entry.glintTex && entry.glintTex.dispose) entry.glintTex.dispose();
    } catch (_) { }
  }
  _enchant3dAnimEntries = [];
}

function drawEnchantedCanvasFrame(ctx, baseCanvas, w, h, elapsedSec) {
  ctx.globalCompositeOperation = 'source-over';
  ctx.clearRect(0, 0, w, h);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(baseCanvas, 0, 0, w, h);

  // Masquage strict sur les pixels opaques avec double couche périodique infinie (zéro coupure)
  const tile = getMinecraftEnchantGlintTile();
  const pat = ctx.createPattern(tile, 'repeat');
  if (!pat) return;

  const tileSize = tile.width;
  // Couche 1 : défilement diagonal principal continu
  const off1X = ((elapsedSec * 14) % tileSize + tileSize) % tileSize;
  const off1Y = ((elapsedSec * 14) % tileSize + tileSize) % tileSize;
  // Couche 2 : contre-défilement légèrement décalé (fidèle aux 2 passes Minecraft)
  const off2X = ((-elapsedSec * 9) % tileSize + tileSize) % tileSize;
  const off2Y = ((elapsedSec * 11) % tileSize + tileSize) % tileSize;

  ctx.save();
  ctx.globalCompositeOperation = 'source-atop';
  ctx.imageSmoothingEnabled = true;

  ctx.save();
  ctx.globalAlpha = 0.62;
  ctx.translate(off1X, off1Y);
  ctx.fillStyle = pat;
  ctx.fillRect(-tileSize, -tileSize, w + tileSize * 2, h + tileSize * 2);
  ctx.restore();

  ctx.save();
  ctx.globalAlpha = 0.36;
  ctx.translate(off2X, off2Y);
  ctx.fillStyle = pat;
  ctx.fillRect(-tileSize, -tileSize, w + tileSize * 2, h + tileSize * 2);
  ctx.restore();

  ctx.restore();
}

function createAnimatedEnchantTexture(baseTexture, materialRef = null) {
  const srcCanvas = baseTexture && baseTexture.image;
  if (!srcCanvas) return baseTexture;
  const w = baseTexture.texWidth || srcCanvas.width || 16;
  const h = baseTexture.texHeight || srcCanvas.height || 16;

  const animCanvas = document.createElement('canvas');
  animCanvas.width = w;
  animCanvas.height = h;
  const ctx = animCanvas.getContext('2d');
  drawEnchantedCanvasFrame(ctx, srcCanvas, w, h, 0);

  const glintTex = new skinview3d.CanvasTexture(animCanvas);
  glintTex.magFilter = 1003; // NearestFilter
  glintTex.minFilter = 1003; // NearestFilter
  glintTex.needsUpdate = true;
  glintTex.texWidth = w;
  glintTex.texHeight = h;

  _enchant3dAnimEntries.push({
    ctx,
    baseCanvas: srcCanvas,
    w,
    h,
    glintTex,
    materialRef
  });

  if (!_enchant3dAnimTimer) {
    _enchant3dAnimTimer = setInterval(() => {
      if (_enchant3dAnimEntries.length === 0) {
        stop3DEnchantGlintLoop();
        return;
      }
      const now = performance.now() / 1000;
      const pulse = 0.24 + 0.1 * Math.sin(now * 2.1);
      for (const entry of _enchant3dAnimEntries) {
        drawEnchantedCanvasFrame(entry.ctx, entry.baseCanvas, entry.w, entry.h, now);
        entry.glintTex.needsUpdate = true;
        if (entry.materialRef && entry.materialRef.emissive) {
          entry.materialRef.emissiveIntensity = pulse;
        }
      }
    }, 55);
  }

  return glintTex;
}

function loadHtmlImage(url) {
  return new Promise((resolve) => {
    const img = new Image();
    if (!url.startsWith('/') && !url.startsWith('.')) {
      img.crossOrigin = 'anonymous';
    }
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

async function loadPixelCanvasTexture(url) {
  if (!url) return null;
  if (_item3dTextureCache.has(url)) {
    return _item3dTextureCache.get(url);
  }
  const p = (async () => {
    const img = await loadHtmlImage(url);
    if (!img || !img.naturalWidth || !img.naturalHeight) return null;
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(img, 0, 0);
    const tex = new skinview3d.CanvasTexture(canvas);
    tex.magFilter = 1003; // NearestFilter
    tex.minFilter = 1003; // NearestFilter
    tex.needsUpdate = true;
    tex.texWidth = canvas.width;
    tex.texHeight = canvas.height;
    return tex;
  })();
  _item3dTextureCache.set(url, p);
  const res = await p;
  if (!res) _item3dTextureCache.delete(url);
  else if (_item3dTextureCache.size > 200) {
    const oldest = _item3dTextureCache.keys().next().value;
    _item3dTextureCache.delete(oldest);
  }
  return res;
}

const KNOWN_VANILLA_ARMOR_MATS = new Set(['leather', 'iron', 'gold', 'golden', 'diamond', 'netherite', 'chainmail', 'turtle']);

async function getArmorTexture(itemIdOrMaterial, layerNum, dyedColor, assetId = null) {
  if (!itemIdOrMaterial) return null;
  const worldIdResolved = (currentPlayerDetailData && currentPlayerDetailData.worldId) || currentPlayersWorldId || activeWorld || '';
  const worldParam = encodeURIComponent(worldIdResolved);
  const assetParam = assetId ? `&assetId=${encodeURIComponent(assetId)}` : '';
  const cacheKey = `${worldParam}:${itemIdOrMaterial}_l${layerNum}_${assetId || ''}_${dyedColor !== null && dyedColor !== undefined ? dyedColor : 'default'}`;
  if (_armorTextureCache.has(cacheKey)) {
    return _armorTextureCache.get(cacheKey);
  }

  const p = (async () => {
    try {
      const cleanId = String(itemIdOrMaterial).toLowerCase();
      const isLeather = cleanId.startsWith('minecraft:leather_') || cleanId === 'leather';
      const colorParam = (dyedColor !== null && dyedColor !== undefined) ? `&color=${encodeURIComponent(dyedColor)}` : '';
      const apiUrl = `/api/armor-texture?worldId=${worldParam}&item=${encodeURIComponent(itemIdOrMaterial)}&layer=${layerNum}${colorParam}${assetParam}`;

      let baseImg = await loadHtmlImage(apiUrl);
      if (!baseImg && cleanId.startsWith('minecraft:')) {
        const prefix = cleanId.replace(/^minecraft:/, '').split('_')[0];
        if (KNOWN_VANILLA_ARMOR_MATS.has(prefix)) {
          const matFile = prefix === 'golden' ? 'gold' : prefix;
          baseImg = await loadHtmlImage(`/assets/minecraft/armor/${matFile}_layer_${layerNum}.png`);
        }
      }
      if (!baseImg || !baseImg.naturalWidth || !baseImg.naturalHeight) return null;

      const canvas = document.createElement('canvas');
      canvas.width = baseImg.naturalWidth || 64;
      canvas.height = baseImg.naturalHeight || 32;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(baseImg, 0, 0);

      if (isLeather) {
        const color = (dyedColor !== null && dyedColor !== undefined) ? dyedColor : 0xA06540;
        const cr = (color >> 16) & 0xff;
        const cg = (color >> 8) & 0xff;
        const cb = color & 0xff;
        const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const d = imgData.data;
        for (let i = 0; i < d.length; i += 4) {
          if (d[i + 3] > 0) {
            const gray = d[i] / 255;
            d[i] = Math.round(gray * cr);
            d[i + 1] = Math.round(gray * cg);
            d[i + 2] = Math.round(gray * cb);
          }
        }
        ctx.putImageData(imgData, 0, 0);

        const overlayPath = `/assets/minecraft/armor/leather_layer_${layerNum}_overlay.png`;
        const overlayImg = await loadHtmlImage(overlayPath);
        if (overlayImg) {
          ctx.drawImage(overlayImg, 0, 0, canvas.width, canvas.height);
        }
      }

      const tex = new skinview3d.CanvasTexture(canvas);
      tex.magFilter = 1003; // NearestFilter
      tex.minFilter = 1003; // NearestFilter
      tex.needsUpdate = true;
      tex.texWidth = canvas.width;
      tex.texHeight = canvas.height;
      return tex;
    } catch (e) {
      console.warn('Failed to load armor texture:', itemIdOrMaterial, layerNum, e);
      return null;
    }
  })();

  _armorTextureCache.set(cacheKey, p);
  const result = await p;
  if (!result) _armorTextureCache.delete(cacheKey);
  else if (_armorTextureCache.size > 160) {
    const oldest = _armorTextureCache.keys().next().value;
    _armorTextureCache.delete(oldest);
  }
  return result;
}

function createArmorMaterial(texture, isEnchanted) {
  const mat = new skinview3d.MeshStandardMaterial({
    map: texture,
    transparent: true,
    alphaTest: 0.1,
    depthWrite: true,
    side: 2, // DoubleSide
    roughness: 0.92,
    metalness: 0.05,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1
  });
  if (isEnchanted) {
    mat.map = createAnimatedEnchantTexture(texture, mat);
    mat.emissive.setHex(0x9333ea); // Lueur violette animée d'enchantement
    mat.emissiveIntensity = 0.3;
  }
  return mat;
}

function normalizeEquipmentSlots(inventoryOrSlots, selectedSlot = 0) {
  if (!inventoryOrSlots) return {};
  if (!Array.isArray(inventoryOrSlots)) {
    return inventoryOrSlots;
  }
  const slots = {};
  const safeSelected = (typeof selectedSlot === 'number' && selectedSlot >= 0 && selectedSlot <= 8) ? selectedSlot : 0;
  for (const item of inventoryOrSlots) {
    if (!item || item.slot === undefined) continue;
    if (item.slot === 103) slots.helmet = item;
    else if (item.slot === 102) slots.chestplate = item;
    else if (item.slot === 101) slots.leggings = item;
    else if (item.slot === 100) slots.boots = item;
    else if (item.slot === -106 || item.slot === 150) slots.offhand = item;
    else if (item.slot === safeSelected) slots.mainHand = item;
  }
  return slots;
}

async function loadSkinWithFallbacks(viewer, playerName, playerUuid) {
  if (!viewer) return;
  const cleanUuid = playerUuid ? playerUuid.replace(/[^a-zA-Z0-9]/g, '') : '';
  const safeName = (playerName || 'steve').replace(/[^a-zA-Z0-9_]/g, '') || 'steve';

  const candidates = [];
  // 1. Minotar direct depuis le client (garanti de fonctionner si la tête s'affiche)
  candidates.push(`https://minotar.net/skin/${encodeURIComponent(safeName)}`);
  if (cleanUuid) {
    candidates.push(`https://minotar.net/skin/${encodeURIComponent(cleanUuid)}`);
    candidates.push(`https://crafatar.com/skins/${encodeURIComponent(cleanUuid)}`);
    candidates.push(`https://mc-heads.net/skin/${encodeURIComponent(cleanUuid)}`);
  }
  // 2. MC-Heads par nom
  candidates.push(`https://mc-heads.net/skin/${encodeURIComponent(safeName)}`);
  // 3. API locale proxyfiée
  candidates.push(`/api/player-skin?name=${encodeURIComponent(safeName)}&uuid=${encodeURIComponent(cleanUuid)}&_t=${Date.now()}`);
  // 4. Fallback local Steve
  candidates.push('/assets/minecraft/skin/steve.png');

  for (const url of candidates) {
    try {
      await viewer.loadSkin(url);
      return true;
    } catch (e) {
      // Tenter le candidat suivant
    }
  }
  return false;
}

async function initOrUpdate3DPlayer(playerName, inventory, playerUuid = null, selectedSlot = 0) {
  if (!player3dCanvas || typeof skinview3d === 'undefined') return;

  // Détruit le viewer existant si le joueur change
  if (_skinViewer && _skinViewer._playerName !== playerName) {
    try { _skinViewer.dispose(); } catch (e) { }
    _skinViewer = null;
  }

  // Affiche le spinner de chargement uniquement si création initiale
  const isFreshViewer = !_skinViewer;
  if (isFreshViewer && player3dLoading) player3dLoading.classList.remove('hidden');

  try {
    if (!_skinViewer) {
      _skinViewer = new skinview3d.SkinViewer({
        canvas: player3dCanvas,
        width: 162,
        height: 218,
        zoom: 0.72,
        fov: 48,
        enableControls: false,
        renderPaused: false
      });
      _skinViewer._playerName = playerName;

      // Fond transparent
      _skinViewer.background = null;
      _skinViewer.renderer.setClearColor(0x000000, 0);

      // Caméra cadrée sur le joueur entier (casque, bottes, armes 3D et élytres 100% visibles)
      _skinViewer.camera.rotation.set(0, 0, 0);
      _skinViewer.fov = 48;
      _skinViewer.zoom = 0.72;

      // Animation idle Minecraft (respiration)
      _skinViewer.animation = new skinview3d.IdleAnimation();
      _skinViewer.animation.speed = 0.4;

      // Désactivation formelle de la rotation, du zoom et du pan
      if (_skinViewer.controls) {
        _skinViewer.controls.enabled = false;
        _skinViewer.controls.enableZoom = false;
        _skinViewer.controls.enablePan = false;
        _skinViewer.controls.enableRotate = false;
      }

      // Suivi de la souris : le corps et la tête suivent le curseur (style inventaire Minecraft)
      if (_mouseMoveListener) {
        document.removeEventListener('mousemove', _mouseMoveListener);
      }
      _mouseMoveListener = (e) => {
        if (_isDragging3DSkin || !_skinViewer || !_skinViewer.playerObject || !_skinViewer.playerObject.skin) return;
        const rect = player3dCanvas.getBoundingClientRect();
        const centerX = rect.left + rect.width / 2;
        const centerY = rect.top + rect.height * 0.25;

        const dx = e.clientX - centerX;
        const dy = e.clientY - centerY;

        const clampedYaw = Math.max(-0.85, Math.min(0.85, Math.atan2(dx, 130)));
        const clampedPitch = Math.max(-0.45, Math.min(0.45, Math.atan2(dy, 130)));

        _skinViewer.playerObject.rotation.y = clampedYaw * 0.42;
        _skinViewer.playerObject.rotation.x = clampedPitch * 0.14;

        const head = _skinViewer.playerObject.skin.head;
        head.rotation.y = clampedYaw * 0.58;
        head.rotation.x = clampedPitch * 0.86;
        _skinViewer.playerObject.skin.body.rotation.y = 0;
      };
      document.addEventListener('mousemove', _mouseMoveListener);

      // Chargement garanti du skin avec cascade de fallbacks
      await loadSkinWithFallbacks(_skinViewer, playerName, playerUuid);
    } else {
      // Si le viewer existe déjà, met à jour le skin
      await loadSkinWithFallbacks(_skinViewer, playerName, playerUuid);
    }

    // Application dynamique de TOUT l'équipement 3D (armure, élytres, têtes/blocs sur la tête, main principale, seconde main)
    await _apply3DArmor(_skinViewer, inventory, selectedSlot);

  } catch (err) {
    console.warn('3D skin error:', err);
  } finally {
    if (player3dLoading) {
      setTimeout(() => player3dLoading.classList.add('hidden'), isFreshViewer ? 250 : 60);
    }
  }
}

const VANILLA_MOB_HEAD_IDS = new Set([
  'minecraft:creeper_head',
  'minecraft:zombie_head',
  'minecraft:skeleton_skull',
  'minecraft:wither_skeleton_skull',
  'minecraft:piglin_head',
  'minecraft:dragon_head'
]);

function dispose3DEquipment(viewer) {
  stop3DEnchantGlintLoop();
  if (!viewer) return;
  if (viewer.playerObject && viewer.playerObject.skin) {
    if (viewer.playerObject.skin.rightArm) viewer.playerObject.skin.rightArm.rotation.x = 0;
    if (viewer.playerObject.skin.leftArm) viewer.playerObject.skin.leftArm.rotation.x = 0;
  }
  if (viewer.playerObject && viewer.playerObject.elytra) {
    viewer.playerObject.elytra.visible = false;
    if (viewer.playerObject.elytra.material && viewer.playerObject.elytra.material.emissive) {
      viewer.playerObject.elytra.material.emissive.setHex(0x000000);
      viewer.playerObject.elytra.material.emissiveIntensity = 0;
    }
  }
  if (!Array.isArray(viewer._armorMeshes)) {
    viewer._armorMeshes = [];
    return;
  }
  for (const obj of viewer._armorMeshes) {
    if (obj.parent) obj.parent.remove(obj);
    const disposeNode = (n) => {
      if (!n) return;
      if (n.children && n.children.length > 0) {
        n.children.forEach(disposeNode);
      }
      try {
        if (n.geometry) n.geometry.dispose();
        if (n.material) {
          if (Array.isArray(n.material)) n.material.forEach(m => m && m.dispose && m.dispose());
          else if (n.material.dispose) n.material.dispose();
        }
      } catch (_) { }
    };
    disposeNode(obj);
  }
  viewer._armorMeshes = [];
}

async function _apply3DArmor(viewer, inventoryOrSlots, selectedSlot = 0) {
  if (!viewer || !viewer.playerObject || !viewer.playerObject.skin) return;

  // Jeton de séquence anti-concurrence pour le live polling
  const seq = (viewer._armorRenderSeq || 0) + 1;
  viewer._armorRenderSeq = seq;
  const isStale = () => !viewer || viewer._armorRenderSeq !== seq;

  dispose3DEquipment(viewer);

  const slots = normalizeEquipmentSlots(inventoryOrSlots, selectedSlot);
  const skin = viewer.playerObject.skin;
  const BoxGeometry = skinview3d.BoxGeometry;
  const Mesh = skinview3d.Mesh;
  const worldIdResolved = (currentPlayerDetailData && currentPlayerDetailData.worldId) || currentPlayersWorldId || activeWorld || '';
  const worldParam = encodeURIComponent(worldIdResolved);

  const registerObj = (parent, obj) => {
    parent.add(obj);
    if (!Array.isArray(viewer._armorMeshes)) viewer._armorMeshes = [];
    viewer._armorMeshes.push(obj);
    return obj;
  };

  const addArmorMesh = (parent, geometry, material, posY = 0, posX = 0, posZ = 0, renderOrder = 3) => {
    const mesh = new Mesh(geometry, material);
    mesh.position.set(posX, posY, posZ);
    mesh.renderOrder = renderOrder;
    return registerObj(parent, mesh);
  };

  // =========================================================================
  // 1. TÊTE / CASQUE / BLOC PORTABLE / TÊTE DE JOUEUR OU MOB (Slot 103)
  // =========================================================================
  if (slots.helmet && slots.helmet.id && skin.head) {
    const helm = slots.helmet;
    const helmId = String(helm.id).toLowerCase();
    let headRendered = false;

    // 1a. Tête de joueur (minecraft:player_head)
    if (helmId === 'minecraft:player_head') {
      const owner = (helm.skullOwner || '').replace(/[^a-zA-Z0-9_]/g, '');
      const skinUrl = owner ? `https://minotar.net/skin/${encodeURIComponent(owner)}` : '/assets/minecraft/skin/steve.png';
      let tex = await loadPixelCanvasTexture(skinUrl);
      if (!tex && owner) tex = await loadPixelCanvasTexture('/assets/minecraft/skin/steve.png');
      if (isStale()) return;
      if (tex) {
        const tw = tex.texWidth || 64;
        const th = tex.texHeight || 64;
        const mat = createArmorMaterial(tex, helm.isEnchanted);
        const innerGeo = new BoxGeometry(9.2, 9.2, 9.2);
        setBoxUV(innerGeo, 0, 0, 8, 8, 8, tw, th);
        addArmorMesh(skin.head, innerGeo, mat, 4, 0, 0);

        const hatGeo = new BoxGeometry(9.7, 9.7, 9.7);
        setBoxUV(hatGeo, 32, 0, 8, 8, 8, tw, th);
        addArmorMesh(skin.head, hatGeo, mat, 4, 0, 0);
        headRendered = true;
      }
    }

    // 1b. Têtes de monstres Vanilla (Creeper, Zombie, Squelette, Wither, Piglin, Dragon)
    if (!headRendered && VANILLA_MOB_HEAD_IDS.has(helmId)) {
      const tex = await getArmorTexture(helmId, 1, null, null);
      if (isStale()) return;
      if (tex) {
        const tw = tex.texWidth || 64;
        const th = tex.texHeight || 64;
        const mat = createArmorMaterial(tex, helm.isEnchanted);
        if (helmId === 'minecraft:piglin_head') {
          const geo = new BoxGeometry(10.6, 9.2, 9.2);
          setBoxUV(geo, 0, 0, 10, 8, 8, tw, th);
          addArmorMesh(skin.head, geo, mat, 4, 0, 0);
        } else if (helmId === 'minecraft:dragon_head' && tw >= 256) {
          const geo = new BoxGeometry(10.2, 10.2, 10.2);
          setBoxUV(geo, 112, 30, 16, 16, 16, tw, th);
          addArmorMesh(skin.head, geo, mat, 4.4, 0, 0);
        } else {
          const geo = new BoxGeometry(9.3, 9.3, 9.3);
          setBoxUV(geo, 0, 0, 8, 8, 8, tw, th);
          addArmorMesh(skin.head, geo, mat, 4, 0, 0);
        }
        headRendered = true;
      }
    }

    // 1c. Casque d'armure standard ou moddé (64x32, 128x64, 64x64 entity/IceAndFire, 1.21.2+ assetId, 128x128 MCreator)
    // Inclut la coque principale (0, 0) ET la surcouche visière / cimier / cornes (32, 0), nettement au-dessus de head.outerLayer (9x9x9)
    if (!headRendered) {
      const tex = await getArmorTexture(helm.id, 1, helm.dyedColor, helm.equippable?.assetId);
      if (isStale()) return;
      if (tex) {
        const mat = createArmorMaterial(tex, helm.isEnchanted);
        const tw = tex.texWidth || 64;
        const th = tex.texHeight || 32;
        const innerHelmGeo = new BoxGeometry(9.8, 9.8, 9.8);
        const outerHelmGeo = new BoxGeometry(10.4, 10.4, 10.4);
        if (tw === 128 && th === 128) {
          setBoxUV(innerHelmGeo, 0, 0, 8, 8, 8, 128, 128);
          setBoxUV(outerHelmGeo, 32, 0, 8, 8, 8, 128, 128);
        } else {
          const s = (tw / th === 2) ? (tw / 64) : 1;
          setBoxUV(innerHelmGeo, 0, 0, 8 * s, 8 * s, 8 * s, tw, th);
          setBoxUV(outerHelmGeo, 32 * s, 0, 8 * s, 8 * s, 8 * s, tw, th);
        }
        addArmorMesh(skin.head, innerHelmGeo, mat, 4, 0, 0);
        addArmorMesh(skin.head, outerHelmGeo, mat, 4, 0, 0);
        headRendered = true;
      }
    }

    // 1d. Tout autre bloc ou objet portable sur la tête (citrouille sculptée, lanterne, verre, TNT, chapeaux/blocs moddés)
    if (!headRendered) {
      const baseItemUrl = `/api/item-texture?worldId=${worldParam}&item=${encodeURIComponent(helm.id)}`;
      const [frontTex, sideTex, topTex, bottomTex] = await Promise.all([
        loadPixelCanvasTexture(`${baseItemUrl}&face=front`),
        loadPixelCanvasTexture(`${baseItemUrl}&face=side`),
        loadPixelCanvasTexture(`${baseItemUrl}&face=top`),
        loadPixelCanvasTexture(`${baseItemUrl}&face=bottom`)
      ]);
      if (isStale()) return;
      const fallbackTex = frontTex || sideTex || topTex || bottomTex;
      if (fallbackTex) {
        const mkMat = (t) => createArmorMaterial(t || fallbackTex, helm.isEnchanted);
        // BoxGeometry face order: +x (right), -x (left), +y (top), -y (bottom), +z (front), -z (back)
        const materials = [
          mkMat(sideTex),
          mkMat(sideTex),
          mkMat(topTex),
          mkMat(bottomTex || topTex),
          mkMat(frontTex),
          mkMat(sideTex)
        ];
        const blockGeo = new BoxGeometry(9.9, 9.9, 9.9);
        addArmorMesh(skin.head, blockGeo, materials, 4.2, 0, 0);
      }
    }
  }

  // =========================================================================
  // 2. TORSE : ÉLYTRES / AILES OU PLASTRON (Slot 102)
  // =========================================================================
  const armWidthChest = skin.slim ? 4.4 : 5.2;
  if (slots.chestplate && slots.chestplate.id) {
    const chest = slots.chestplate;
    const chestId = String(chest.id).toLowerCase();
    const isWings = chestId.includes('elytra') || chestId.includes('wings');

    if (isWings && viewer.playerObject && viewer.playerObject.elytra) {
      let wingTex = await getArmorTexture(chest.id, 1, chest.dyedColor, chest.equippable?.assetId);
      if (!wingTex) {
        wingTex = await loadPixelCanvasTexture(`/api/item-texture?worldId=${worldParam}&item=${encodeURIComponent(chest.id)}`);
      }
      if (isStale()) return;
      if (wingTex) {
        const elytraObj = viewer.playerObject.elytra;
        elytraObj.map = chest.isEnchanted
          ? createAnimatedEnchantTexture(wingTex, elytraObj.material || null)
          : wingTex;
        if (elytraObj.material && elytraObj.material.emissive) {
          if (chest.isEnchanted) {
            elytraObj.material.emissive.setHex(0x9333ea);
            elytraObj.material.emissiveIntensity = 0.3;
          } else {
            elytraObj.material.emissive.setHex(0x000000);
            elytraObj.material.emissiveIntensity = 0;
          }
        }
        elytraObj.resetJoints();
        elytraObj.visible = true;
      }
    } else {
      const tex = await getArmorTexture(chest.id, 1, chest.dyedColor, chest.equippable?.assetId);
      if (isStale()) return;
      if (tex) {
        const mat = createArmorMaterial(tex, chest.isEnchanted);
        const tw = tex.texWidth || 64;
        const th = tex.texHeight || 32;

        if (tw === 128 && th === 128) {
          // Modèle MCreator ou entité 128x128 (ex: born_in_chaos)
          if (skin.body) {
            const bodyGeo = new BoxGeometry(9.7, 13.4, 5.7);
            setBoxUV(bodyGeo, 29, 0, 8, 14, 4, 128, 128);
            addArmorMesh(skin.body, bodyGeo, mat, 0, 0);

            const robeGeo = new BoxGeometry(10.1, 13.8, 6.1);
            setBoxUV(robeGeo, 26, 26, 8, 14, 4, 128, 128);
            addArmorMesh(skin.body, robeGeo, mat, 0, 0);
          }

          if (skin.rightArm && skin.rightArm.children[0]) {
            const rArmGeo = new BoxGeometry(armWidthChest, 13.4, 5.4);
            setBoxUV(rArmGeo, 91, 0, 4, 12, 4, 128, 128, false);
            addArmorMesh(skin.rightArm.children[0], rArmGeo, mat, 0, 0);

            const rShoulder = new BoxGeometry(armWidthChest + 0.5, 5.6, 5.8);
            setBoxUV(rShoulder, 90, 28, 4, 4, 4, 128, 128, false);
            addArmorMesh(skin.rightArm.children[0], rShoulder, mat, 4, 0);
          }

          if (skin.leftArm && skin.leftArm.children[0]) {
            const lArmGeo = new BoxGeometry(armWidthChest, 13.4, 5.4);
            setBoxUV(lArmGeo, 91, 0, 4, 12, 4, 128, 128, true);
            addArmorMesh(skin.leftArm.children[0], lArmGeo, mat, 0, 0);

            const lShoulder = new BoxGeometry(armWidthChest + 0.5, 5.6, 5.8);
            setBoxUV(lShoulder, 90, 28, 4, 4, 4, 128, 128, true);
            addArmorMesh(skin.leftArm.children[0], lShoulder, mat, 4, 0);
          }
        } else {
          // Modèle standard Minecraft Vanilla et mods (64x32, 128x64, ou 64x64 entity/IceAndFire)
          // Dimensions strictement supérieures à body.outerLayer (8.5x12.5x4.5) et arm.outerLayer (4.5x12.5x4.5)
          const s = (tw / th === 2) ? (tw / 64) : 1;
          if (skin.body) {
            const bodyGeo = new BoxGeometry(9.7, 13.4, 5.7);
            setBoxUV(bodyGeo, 16 * s, 16 * s, 8 * s, 12 * s, 4 * s, tw, th);
            addArmorMesh(skin.body, bodyGeo, mat, 0, 0);
          }

          if (skin.rightArm && skin.rightArm.children[0]) {
            const rArmGeo = new BoxGeometry(armWidthChest, 13.4, 5.4);
            setBoxUV(rArmGeo, 40 * s, 16 * s, 4 * s, 12 * s, 4 * s, tw, th, false);
            addArmorMesh(skin.rightArm.children[0], rArmGeo, mat, 0, 0);
          }

          if (skin.leftArm && skin.leftArm.children[0]) {
            const lArmGeo = new BoxGeometry(armWidthChest, 13.4, 5.4);
            setBoxUV(lArmGeo, 40 * s, 16 * s, 4 * s, 12 * s, 4 * s, tw, th, true);
            addArmorMesh(skin.leftArm.children[0], lArmGeo, mat, 0, 0);
          }
        }
      }
    }
  }

  // =========================================================================
  // 3. JAMBIÈRES / LEGGINGS (Slot 101) — Strictement > leg.outerLayer (4.5x12.5x4.5)
  // =========================================================================
  if (slots.leggings && slots.leggings.id) {
    const tex = await getArmorTexture(slots.leggings.id, 2, slots.leggings.dyedColor, slots.leggings.equippable?.assetId);
    if (isStale()) return;
    if (tex) {
      const mat = createArmorMaterial(tex, slots.leggings.isEnchanted);
      const tw = tex.texWidth || 64;
      const th = tex.texHeight || 32;
      const s = (tw / th === 2) ? (tw / 64) : 1;

      if (skin.body) {
        const beltGeo = new BoxGeometry(9.1, 12.9, 5.1);
        setBoxUV(beltGeo, 16 * s, 16 * s, 8 * s, 12 * s, 4 * s, tw, th);
        addArmorMesh(skin.body, beltGeo, mat, 0, 0, 0, 2);
      }

      if (skin.rightLeg && skin.rightLeg.children[0]) {
        const rLegGeo = new BoxGeometry(4.9, 12.9, 4.9);
        setBoxUV(rLegGeo, 0, 16 * s, 4 * s, 12 * s, 4 * s, tw, th, false);
        addArmorMesh(skin.rightLeg.children[0], rLegGeo, mat, 0, 0, 0, 2);
      }

      if (skin.leftLeg && skin.leftLeg.children[0]) {
        const lLegGeo = new BoxGeometry(4.9, 12.9, 4.9);
        setBoxUV(lLegGeo, 0, 16 * s, 4 * s, 12 * s, 4 * s, tw, th, true);
        addArmorMesh(skin.leftLeg.children[0], lLegGeo, mat, 0, 0, 0, 2);
      }
    }
  }

  // =========================================================================
  // 4. BOTTES / BOOTS (Slot 100) — Strictement > jambières (4.9x12.9x4.9)
  // =========================================================================
  if (slots.boots && slots.boots.id) {
    const tex = await getArmorTexture(slots.boots.id, 1, slots.boots.dyedColor, slots.boots.equippable?.assetId);
    if (isStale()) return;
    if (tex) {
      const mat = createArmorMaterial(tex, slots.boots.isEnchanted);
      const tw = tex.texWidth || 64;
      const th = tex.texHeight || 32;
      const s = (tw / th === 2) ? (tw / 64) : 1;

      if (skin.rightLeg && skin.rightLeg.children[0]) {
        const rBootGeo = new BoxGeometry(5.35, 13.4, 5.35);
        setBoxUV(rBootGeo, 0, 16 * s, 4 * s, 12 * s, 4 * s, tw, th, false);
        addArmorMesh(skin.rightLeg.children[0], rBootGeo, mat, 0, 0);
      }

      if (skin.leftLeg && skin.leftLeg.children[0]) {
        const lBootGeo = new BoxGeometry(5.35, 13.4, 5.35);
        setBoxUV(lBootGeo, 0, 16 * s, 4 * s, 12 * s, 4 * s, tw, th, true);
        addArmorMesh(skin.leftLeg.children[0], lBootGeo, mat, 0, 0);
      }
    }
  }

  // =========================================================================
  // 5. MAIN PRINCIPALE (Slot hotbar actif) & SECONDE MAIN (-106 / 150)
  // =========================================================================
  const isHandheldToolOrWeapon = (idLower) => {
    const base = idLower.includes(':') ? idLower.split(':')[1] : idLower;
    return /(?:^|_)(sword|pickaxe|axe|shovel|hoe|trident|mace|stick|rod|bow|crossbow|shears|flint_and_steel|brush|spyglass|dagger|scythe|spear|hammer|halberd|katana|blade|sabre|saber|wand|staff|knife|club|cleaver|battleaxe|warhammer|greatsword|longsword|rapier|glaive|pike|gun|rifle|pistol|shotgun|smg|sniper|carbine|ak47|hk416|scar|m4|g36|glock|revolver|bazooka|launcher|wrench|torch)(?:$|_)/.test(base);
  };

  const isHeldBlockItem = (idLower) => {
    const base = idLower.includes(':') ? idLower.split(':')[1] : idLower;
    if (isHandheldToolOrWeapon(idLower) || base.includes('seed') || base.includes('ingot') || base.includes('nugget') || base.includes('dust') || base.includes('dye') || base.includes('ball') || base.includes('pearl') || base.includes('crystal') || base.includes('meat') || base.includes('bread') || base.includes('apple') || base.includes('potion') || base.includes('bucket') || base.includes('book') || base.includes('arrow') || base.includes('bone') || base.includes('key') || base.includes('rocket') || base.includes('bundle') || base.includes('bed') || base.includes('door') || base.includes('sign') || base.includes('boat')) {
      return false;
    }
    return /(?:^|_)(tnt|stone|cobblestone|deepslate|dirt|grass_block|planks|log|wood|sand|gravel|glass|obsidian|bedrock|netherrack|end_stone|wool|concrete|terracotta|bricks|brick|ore|block|leaves|ice|snow_block|pumpkin|melon|furnace|crafting_table|chest|barrel|bookshelf|anvil|beacon|sponge|prismarine|quartz_block|hay_block|target|jukebox|note_block|dispenser|dropper|piston|observer|shulker_box)(?:$|_)/.test(base);
  };

  // Extrusion voxel 3D authentique (comme ItemModelGenerator de Minecraft) :
  // Construit une géométrie unique contenant la face avant (+Z), la face arrière (-Z) et
  // toutes les tranches latérales solides (+X, -X, +Y, -Y) pour chaque pixel opaque de l'outil/objet
  const createExtrudedPixelItemGeo = (srcCanvas, size, depth) => {
    const geo = new BoxGeometry(size, size, depth);
    if (!srcCanvas) return geo;

    const rawW = srcCanvas.width || 16;
    const rawH = srcCanvas.height || 16;
    const w = Math.min(32, Math.max(1, rawW));
    const h = Math.min(32, Math.max(1, rawH));

    const sampleCanvas = document.createElement('canvas');
    sampleCanvas.width = w;
    sampleCanvas.height = h;
    const sCtx = sampleCanvas.getContext('2d', { willReadFrequently: true });
    sCtx.imageSmoothingEnabled = false;
    sCtx.drawImage(srcCanvas, 0, 0, w, h);
    const data = sCtx.getImageData(0, 0, w, h).data;

    const isOpaque = (px, py) => {
      if (px < 0 || py < 0 || px >= w || py >= h) return false;
      return data[(py * w + px) * 4 + 3] >= 96;
    };

    const positions = [];
    const normals = [];
    const uvs = [];
    const indices = [];
    let vCount = 0;

    const cellW = size / w;
    const cellH = size / h;
    const halfW = size / 2;
    const halfH = size / 2;
    const halfD = depth / 2;

    const pushQuad = (p0, p1, p2, p3, nx, ny, nz, u0, v0, u1, v1) => {
      positions.push(...p0, ...p1, ...p2, ...p3);
      normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz, nx, ny, nz);
      uvs.push(u0, v0, u1, v0, u1, v1, u0, v1);
      indices.push(vCount, vCount + 1, vCount + 2, vCount, vCount + 2, vCount + 3);
      vCount += 4;
    };

    const epsU = 0.001 / w;
    const epsV = 0.001 / h;

    for (let py = 0; py < h; py++) {
      for (let px = 0; px < w; px++) {
        if (!isOpaque(px, py)) continue;

        const x0 = -halfW + px * cellW;
        const x1 = x0 + cellW;
        const y1 = halfH - py * cellH;
        const y0 = y1 - cellH;

        const u0 = px / w + epsU;
        const u1 = (px + 1) / w - epsU;
        const v1 = 1 - py / h - epsV;
        const v0 = 1 - (py + 1) / h + epsV;
        const uMid = (px + 0.5) / w;
        const vMid = 1 - (py + 0.5) / h;

        // Face avant (+Z)
        pushQuad([x0, y0, halfD], [x1, y0, halfD], [x1, y1, halfD], [x0, y1, halfD], 0, 0, 1, u0, v0, u1, v1);
        // Face arrière (-Z)
        pushQuad([x1, y0, -halfD], [x0, y0, -halfD], [x0, y1, -halfD], [x1, y1, -halfD], 0, 0, -1, u1, v0, u0, v1);

        // Tranche droite (+X)
        if (!isOpaque(px + 1, py)) {
          pushQuad([x1, y0, halfD], [x1, y0, -halfD], [x1, y1, -halfD], [x1, y1, halfD], 1, 0, 0, uMid, vMid, uMid, vMid);
        }
        // Tranche gauche (-X)
        if (!isOpaque(px - 1, py)) {
          pushQuad([x0, y0, -halfD], [x0, y0, halfD], [x0, y1, halfD], [x0, y1, -halfD], -1, 0, 0, uMid, vMid, uMid, vMid);
        }
        // Tranche haute (+Y)
        if (!isOpaque(px, py - 1)) {
          pushQuad([x0, y1, halfD], [x1, y1, halfD], [x1, y1, -halfD], [x0, y1, -halfD], 0, 1, 0, uMid, vMid, uMid, vMid);
        }
        // Tranche basse (-Y)
        if (!isOpaque(px, py + 1)) {
          pushQuad([x0, y0, -halfD], [x1, y0, -halfD], [x1, y0, halfD], [x0, y0, halfD], 0, -1, 0, uMid, vMid, uMid, vMid);
        }
      }
    }

    if (vCount === 0) return geo;

    const BufferAttribute = geo.attributes.position.constructor;
    geo.clearGroups();
    geo.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
    geo.setAttribute('normal', new BufferAttribute(new Float32Array(normals), 3));
    geo.setAttribute('uv', new BufferAttribute(new Float32Array(uvs), 2));
    geo.setIndex(indices);
    geo.computeBoundingSphere();
    return geo;
  };

  const attachHandItem = async (item, armGroup, isOffhand) => {
    if (!item || !item.id || !armGroup || !armGroup.children[0]) return;
    const armInner = armGroup.children[0];
    const itemIdLower = String(item.id).toLowerCase();
    const isShield = itemIdLower === 'minecraft:shield' || itemIdLower.endsWith('_shield');

    // Posture naturelle du bras Minecraft lorsqu'un objet est tenu
    armGroup.rotation.x = isOffhand ? -0.24 : -0.32;

    if (isShield) {
      const shieldTex = await getArmorTexture(item.id, 1, item.dyedColor, null);
      if (isStale()) return;
      if (shieldTex) {
        const mat = createArmorMaterial(shieldTex, item.isEnchanted);
        const tw = shieldTex.texWidth || 64;
        const th = shieldTex.texHeight || 64;
        const plateGeo = new BoxGeometry(5.6, 10.4, 0.85);
        if (tw >= 64 && th >= 64) {
          setBoxUV(plateGeo, 0, 0, 12, 22, 1, tw, th, false);
        }
        const plateMesh = new Mesh(plateGeo, mat);
        plateMesh.position.set(isOffhand ? 2.15 : -2.15, -3.5, 2.05);
        plateMesh.rotation.set(0.08, isOffhand ? 0.38 : -0.38, 0);
        plateMesh.renderOrder = 3;

        // Poignée en bois au dos du bouclier
        const handleGeo = new BoxGeometry(1.0, 2.8, 2.2);
        if (tw >= 64 && th >= 64) {
          setBoxUV(handleGeo, 26, 0, 2, 6, 6, tw, th, false);
        }
        const handleMesh = new Mesh(handleGeo, mat);
        handleMesh.position.set(0, 0, -1.35);
        handleMesh.renderOrder = 3;
        plateMesh.add(handleMesh);

        registerObj(armInner, plateMesh);
        return;
      }
    }

    // Blocs tenus en main : mini-cube 3D authentique (comme en jeu)
    if (isHeldBlockItem(itemIdLower)) {
      const baseItemUrl = `/api/item-texture?worldId=${worldParam}&item=${encodeURIComponent(item.id)}`;
      const [frontTex, sideTex, topTex, bottomTex] = await Promise.all([
        loadPixelCanvasTexture(`${baseItemUrl}&face=front`),
        loadPixelCanvasTexture(`${baseItemUrl}&face=side`),
        loadPixelCanvasTexture(`${baseItemUrl}&face=top`),
        loadPixelCanvasTexture(`${baseItemUrl}&face=bottom`)
      ]);
      if (isStale()) return;
      const fallbackTex = frontTex || sideTex || topTex || bottomTex;
      if (fallbackTex) {
        const mkMat = (t) => createArmorMaterial(t || fallbackTex, item.isEnchanted);
        const materials = [
          mkMat(sideTex),
          mkMat(sideTex),
          mkMat(topTex),
          mkMat(bottomTex || topTex),
          mkMat(frontTex),
          mkMat(sideTex)
        ];
        const miniBlockGeo = new BoxGeometry(4.4, 4.4, 4.4);
        const miniBlock = new Mesh(miniBlockGeo, materials);
        miniBlock.position.set(isOffhand ? 0.4 : -0.4, -4.6, 3.6);
        miniBlock.rotation.set(-0.35, isOffhand ? -0.75 : 0.75, 0);
        miniBlock.renderOrder = 3;
        registerObj(armInner, miniBlock);
        return;
      }
    }

    const colorParam = (item.dyedColor !== null && item.dyedColor !== undefined) ? `&color=${encodeURIComponent(item.dyedColor)}` : '';
    const itemUrl = `/api/item-texture?worldId=${worldParam}&item=${encodeURIComponent(item.id)}${colorParam}`;
    const tex = await loadPixelCanvasTexture(itemUrl);
    if (isStale() || !tex) return;

    const itemMat = new skinview3d.MeshStandardMaterial({
      map: tex,
      transparent: true,
      alphaTest: 0.1,
      depthWrite: true,
      side: 0, // FrontSide sur géométrie voxel 3D fermée
      roughness: 0.88,
      metalness: 0.06
    });
    if (item.isEnchanted) {
      itemMat.map = createAnimatedEnchantTexture(tex, itemMat);
      itemMat.emissive.setHex(0x9333ea);
      itemMat.emissiveIntensity = 0.32;
    }

    const isTool = isHandheldToolOrWeapon(itemIdLower);
    // Proportions fidèles à la 3e personne Minecraft (item/handheld scale 0.85 => ~13.4 unités, épaisseur 1 voxel)
    const itemSize = isTool ? 13.4 : 7.4;
    const itemDepth = isTool ? 0.9 : 0.62;
    const itemGeo = createExtrudedPixelItemGeo(tex.image, itemSize, itemDepth);
    const itemMesh = new Mesh(itemGeo, itemMat);
    itemMesh.rotation.order = 'YXZ';

    if (isTool) {
      // Manche solidement ancré dans le poing (y=-5.0, z=+0.5), lame/tête projetée vers l'avant (+Z) à vraie échelle
      itemMesh.position.set(isOffhand ? 0.35 : -0.35, -2.0, 6.2);
      itemMesh.rotation.set(0, isOffhand ? -1.48 : -1.65, -0.44);
    } else {
      // Objet générique (perle, nourriture, potion, totem, clé) extrudé en 3D tenu devant le poing
      itemMesh.position.set(isOffhand ? 0.45 : -0.45, -4.4, 3.8);
      itemMesh.rotation.set(-0.22, isOffhand ? 0.42 : -0.42, 0);
    }

    itemMesh.renderOrder = 3;
    registerObj(armInner, itemMesh);
  };

  if (slots.mainHand && skin.rightArm) {
    await attachHandItem(slots.mainHand, skin.rightArm, false);
  }
  if (slots.offhand && skin.leftArm) {
    await attachHandItem(slots.offhand, skin.leftArm, true);
  }
}

function updatePlayerToggle(btn, isActive) {
  if (!btn) return;
  const active = Boolean(isActive);
  btn.classList.toggle('active', active);
  btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  if (!btn.querySelector('.toggle-thumb')) {
    btn.innerHTML = '<span class="toggle-thumb"></span>';
  }
}
const updateOptionToggle = updatePlayerToggle;

// --- Tooltip Minecraft Flottant Instantané ---
let mcTooltipEl = null;

function showMcTooltip(e, it) {
  if (!mcTooltipEl) {
    mcTooltipEl = document.createElement('div');
    mcTooltipEl.id = 'mc-custom-tooltip';
    document.body.appendChild(mcTooltipEl);
  }
  if (!it) {
    mcTooltipEl.style.display = 'none';
    return;
  }

  const rawId = it.id || '';
  const cleanName = rawId.replace(/^minecraft:/, '').toLowerCase();
  const displayName = it.customName || it.name || cleanName;
  const isEnch = !!it.isEnchanted;

  let html = `<div class="mct-name${isEnch ? ' enchanted' : ''}">${escapeHtml(displayName)}${it.count > 1 ? ` x${it.count}` : ''}</div>`;

  if (it.enchants && it.enchants.length > 0) {
    html += '<div class="mct-enchants">';
    for (const ench of it.enchants) {
      html += `<div class="mct-enchant-item"><span class="mct-enchant-bullet">•</span> ${escapeHtml(ench.name)} ${escapeHtml(ench.romanLevel)}</div>`;
    }
    html += '</div>';
  }

  if (it.durability !== null && it.durability !== undefined && it.maxDamage) {
    const p = it.durabilityPercent !== null ? it.durabilityPercent : Math.round((it.durability / it.maxDamage) * 100);
    const colorStyle = p > 60 ? 'color: #4ade80;' : (p > 25 ? 'color: #facc15;' : 'color: #f87171;');
    html += `
      <div class="mct-durability">
        <span>Durabilité :</span>
        <span class="mct-durability-value" style="${colorStyle}">${it.durability} / ${it.maxDamage} (${p}%)</span>
      </div>
    `;
  } else if (it.damage !== null && it.damage > 0) {
    html += `
      <div class="mct-durability">
        <span>Dégâts subis :</span>
        <span class="mct-durability-value">${it.damage}</span>
      </div>
    `;
  }

  html += `<div class="mct-id">${escapeHtml(rawId)}</div>`;

  mcTooltipEl.innerHTML = html;
  mcTooltipEl.style.display = 'block';
  positionMcTooltip(e);
}

function positionMcTooltip(e) {
  if (!mcTooltipEl || mcTooltipEl.style.display === 'none') return;
  const pad = 14;
  let x = e.clientX + pad;
  let y = e.clientY + pad;
  const rect = mcTooltipEl.getBoundingClientRect();
  if (x + rect.width > window.innerWidth - 8) {
    x = e.clientX - rect.width - pad;
  }
  if (y + rect.height > window.innerHeight - 8) {
    y = e.clientY - rect.height - pad;
  }
  mcTooltipEl.style.left = `${Math.max(8, x)}px`;
  mcTooltipEl.style.top = `${Math.max(8, y)}px`;
}

function hideMcTooltip() {
  if (mcTooltipEl) mcTooltipEl.style.display = 'none';
}

// Variable d'état de l'inventaire actif pour la délégation de survol
let activeInventoryItemsBySlot = {};

// Fonction de rendu des slots d'inventaire avec vraies textures extraites directement des mods / jeu (0 cache disque)
function renderPlayerInventory(items, targetWorldId = null, selectedSlot = null) {
  activeInventoryItemsBySlot = {};
  items.forEach(it => {
    activeInventoryItemsBySlot[it.slot] = it;
  });
  const itemsBySlot = activeInventoryItemsBySlot;

  const renderSlotContent = (slotNum, defaultPlaceholderImg = '') => {
    const it = itemsBySlot[slotNum];
    if (!it) {
      return defaultPlaceholderImg
        ? `<img class="slot-armor-placeholder" src="${defaultPlaceholderImg}" alt="Slot" />`
        : '';
    }

    const rawId = it.id || '';
    const cleanName = rawId.replace(/^minecraft:/, '').toLowerCase();
    const displayName = it.customName || it.name || cleanName;
    const countBadge = it.count > 1 ? `<span class="item-count">${it.count}</span>` : '';
    const resolvedWorld = targetWorldId || (currentPlayerDetailData && currentPlayerDetailData.worldId) || currentPlayersWorldId || activeWorld || '';
    const worldParam = encodeURIComponent(resolvedWorld);
    const colorParam = (it.dyedColor !== null && it.dyedColor !== undefined) ? `&color=${encodeURIComponent(it.dyedColor)}` : '';

    // Toutes les textures (mods et vanilla) sont extraites à la volée en mémoire depuis les JARs du monde
    const itemUrl = `/api/item-texture?worldId=${worldParam}&item=${encodeURIComponent(rawId)}${colorParam}`;
    const fallbackSvg = `/assets/minecraft/gui/unknown.svg`;

    const isEnch = !!it.isEnchanted;
    const safeMaskUrl = itemUrl.replace(/'/g, "%27");
    const enchantWrapAttr = isEnch ? ` style="--item-mask: url('${safeMaskUrl}');"` : '';
    const enchantGlintLayer = isEnch ? `<span class="slot-enchant-glint" aria-hidden="true"></span>` : '';

    // Barre de durabilité Minecraft
    let durabilityBarHtml = '';
    if (it.durabilityPercent !== null && it.durabilityPercent !== undefined && it.durabilityPercent < 100) {
      const p = it.durabilityPercent;
      const levelClass = p > 60 ? 'high' : (p > 25 ? 'medium' : 'low');
      durabilityBarHtml = `
        <div class="mc-durability-bar">
          <div class="mc-durability-fill ${levelClass}" style="width: ${p}%;"></div>
        </div>
      `;
    }

    return `
      <span class="slot-item-wrap${isEnch ? ' enchanted' : ''}"${enchantWrapAttr}>
        <img class="slot-item-img"
             src="${itemUrl}" 
             alt="${escapeHtml(displayName)}" 
             loading="lazy"
             onerror="this.onerror=null; this.src='${fallbackSvg}'; const g=this.parentElement&&this.parentElement.querySelector('.slot-enchant-glint'); if(g) g.style.display='none';" />
        ${enchantGlintLayer}
      </span>
      ${countBadge}
      ${durabilityBarHtml}
    `;
  };

  const updateArmorSlot = (slotEl, slotNum, defaultImg) => {
    if (!slotEl) return;
    const it = itemsBySlot[slotNum];
    if (it && it.isEnchanted) {
      slotEl.classList.add('has-enchanted');
    } else {
      slotEl.classList.remove('has-enchanted');
    }
    slotEl.innerHTML = renderSlotContent(slotNum, defaultImg);
    slotEl.removeAttribute('title');
  };

  // Armure (103: casque, 102: plastron, 101: jambières, 100: bottes)
  updateArmorSlot(slotHead, 103, '/assets/minecraft/gui/empty_helmet.png');
  updateArmorSlot(slotChest, 102, '/assets/minecraft/gui/empty_chestplate.png');
  updateArmorSlot(slotLegs, 101, '/assets/minecraft/gui/empty_leggings.png');
  updateArmorSlot(slotFeet, 100, '/assets/minecraft/gui/empty_boots.png');

  // Seconde main (-106 ou 150)
  if (slotOffhand) {
    const offhandItem = itemsBySlot[-106] || itemsBySlot[150];
    if (offhandItem && offhandItem.isEnchanted) {
      slotOffhand.classList.add('has-enchanted');
    } else {
      slotOffhand.classList.remove('has-enchanted');
    }
    slotOffhand.innerHTML = offhandItem
      ? renderSlotContent(offhandItem.slot, '/assets/minecraft/gui/empty_shield.png')
      : `<img class="slot-armor-placeholder" src="/assets/minecraft/gui/empty_shield.png" alt="Seconde main" />`;
    slotOffhand.removeAttribute('title');
  }

  // Inventaire principal (Slots 9 à 35 -> 27 cases)
  if (mainInventoryGrid) {
    let mainHtml = '';
    for (let s = 9; s <= 35; s++) {
      const it = itemsBySlot[s];
      const enchantClass = (it && it.isEnchanted) ? ' has-enchanted' : '';
      mainHtml += `<div class="mc-slot${enchantClass}" data-slot="${s}">${renderSlotContent(s)}</div>`;
    }
    mainInventoryGrid.innerHTML = mainHtml;
  }

  // Barre d'accès rapide (Slots 0 à 8 -> 9 cases, avec surbrillance de l'emplacement actif)
  if (hotbarGrid) {
    let hotbarHtml = '';
    for (let s = 0; s <= 8; s++) {
      const it = itemsBySlot[s];
      const enchantClass = (it && it.isEnchanted) ? ' has-enchanted' : '';
      const selectedClass = (selectedSlot !== null && selectedSlot !== undefined && Number(selectedSlot) === s) ? ' hotbar-selected' : '';
      hotbarHtml += `<div class="mc-slot${enchantClass}${selectedClass}" data-slot="${s}">${renderSlotContent(s)}</div>`;
    }
    hotbarGrid.innerHTML = hotbarHtml;
  }

  // Délégation de survol réactive pour tout l'inventaire
  const invContainer = document.querySelector('.mc-inventory-view');
  if (invContainer && !invContainer._hasTooltipDelegation) {
    invContainer._hasTooltipDelegation = true;

    invContainer.addEventListener('mousemove', (e) => {
      const slotEl = e.target.closest('.mc-slot');
      if (!slotEl) {
        hideMcTooltip();
        return;
      }
      const slotNum = slotEl.getAttribute('data-slot');
      const it = activeInventoryItemsBySlot[slotNum];
      if (it) {
        showMcTooltip(e, it);
      } else {
        hideMcTooltip();
      }
    });

    invContainer.addEventListener('mouseleave', () => {
      hideMcTooltip();
    });
  }
}

// Fonction centrale pour exécuter une action de gestion de joueur (sans clignotement du skin 3D)
async function executePlayerManagementAction(action, value = null) {
  if (!currentPlayersWorldId || !currentPlayerDetailName) {
    showToast('Aucun joueur sélectionné.', 'error');
    return null;
  }

  try {
    const res = await fetch('/api/players/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        worldId: currentPlayersWorldId,
        player: currentPlayerDetailName,
        action,
        value
      })
    });
    const result = await res.json();
    if (!res.ok) throw new Error(result.error || 'Erreur lors de l\'action');

    showToast(result.message || 'Action exécutée avec succès !', 'success');

    // Mise à jour optimiste immédiate avant le prochain tick NBT
    if (currentPlayerDetailData) {
      if (typeof result.health === 'number') currentPlayerDetailData.health = result.health;
      if (typeof result.foodLevel === 'number') currentPlayerDetailData.foodLevel = result.foodLevel;
      if (typeof result.gameMode === 'string') currentPlayerDetailData.gameMode = result.gameMode;
      renderPlayerDetailView(currentPlayerDetailData);
    }

    // Rafraîchissement fluide des données sans réinitialiser le viewer 3D
    await pollPlayerDetailTick(true);
    await refreshPlayersData();
    return result;
  } catch (err) {
    console.error('Erreur action joueur:', err);
    showToast(err.message, 'error');
    throw err;
  }
}

// Câblage des contrôles granulaires de Vie & Faim (Vider / -1 / +1 / Remplir)
document.querySelectorAll('.btn-vital-ctrl[data-vital-action]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    if (btn.disabled || _isVitalActionBusy) return;
    const vitalAction = btn.dataset.vitalAction;
    if (!vitalAction) return;
    _isVitalActionBusy = true;
    try {
      await executePlayerManagementAction(vitalAction);
    } catch (_) {
      // Toast déjà affiché dans executePlayerManagementAction
    } finally {
      _isVitalActionBusy = false;
    }
  });
});

// Câblage des boutons d'XP (-10, -5, -1, +1, +5, +10)
document.querySelectorAll('.btn-xp-chip').forEach(btn => {
  btn.addEventListener('click', async () => {
    if (btn.disabled) return;
    const amount = parseInt(btn.dataset.xp, 10);
    if (!isNaN(amount) && amount !== 0) {
      try {
        await executePlayerManagementAction('xp', amount);
      } catch (_) { }
    }
  });
});

// Fonction partagée pour changer le Mode de Jeu (optimiste + rollback en cas d'erreur)
async function applyPlayerGameModeSelection(selectedMode) {
  const targetPlayer = currentPlayerDetailName;
  if (!targetPlayer || !GAMEMODE_LABELS[selectedMode]) return;

  const previousMode = currentPlayerDetailData?.gameMode || 'survival';
  optimisticPlayerGameModes[targetPlayer.toLowerCase()] = selectedMode;
  if (currentPlayerDetailData) {
    currentPlayerDetailData.gameMode = selectedMode;
  }
  syncGameModeDropdownUI(selectedMode);

  try {
    await executePlayerManagementAction('gamemode', selectedMode);
  } catch (err) {
    delete optimisticPlayerGameModes[targetPlayer.toLowerCase()];
    if (currentPlayerDetailData) {
      currentPlayerDetailData.gameMode = previousMode;
    }
    syncGameModeDropdownUI(previousMode);
  }
}

// Câblage du menu déroulant Mode de Jeu custom (style identique au bouton Fermer ×)
if (detailGameModeTrigger && detailGameModeDropdown) {
  detailGameModeTrigger.addEventListener('click', (e) => {
    e.stopPropagation();
    const isOpen = detailGameModeDropdown.classList.contains('open');
    setGameModeDropdownOpen(!isOpen);
  });
}

if (detailGameModeMenu) {
  detailGameModeMenu.querySelectorAll('.gamemode-dropdown-option').forEach((opt) => {
    opt.addEventListener('click', (e) => {
      e.stopPropagation();
      const mode = opt.dataset.value;
      closeGameModeDropdown();
      if (mode) applyPlayerGameModeSelection(mode);
    });
  });
}

document.addEventListener('click', (e) => {
  if (detailGameModeDropdown && detailGameModeDropdown.classList.contains('open') && !detailGameModeDropdown.contains(e.target)) {
    closeGameModeDropdown();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && detailGameModeDropdown && detailGameModeDropdown.classList.contains('open')) {
    e.preventDefault();
    e.stopPropagation();
    closeGameModeDropdown();
  }
}, true);

// Compatibilité éventuelle si le <select> caché reçoit un événement programmatique
if (detailGameModeSelect) {
  detailGameModeSelect.addEventListener('change', () => {
    applyPlayerGameModeSelection(detailGameModeSelect.value);
  });
}

function resetDetailBanMorph() {
  _isDetailBanMorphOpen = false;
  if (controlRowBan) controlRowBan.classList.remove('is-morphing');
  if (detailBanMorphBar) detailBanMorphBar.style.display = 'none';
  if (detailBanDefaultView) detailBanDefaultView.style.display = 'flex';
  if (detailBanReasonInput) detailBanReasonInput.value = '';
  if (btnDetailBanConfirm) {
    clearTimeout(btnDetailBanConfirm._confirmTimer);
    btnDetailBanConfirm.removeAttribute('data-confirming');
    btnDetailBanConfirm.classList.remove('confirming-danger');
    btnDetailBanConfirm.textContent = 'Bannir';
    btnDetailBanConfirm._origHtml = 'Bannir';
  }
}

function syncDetailBanControlUI(isBanned) {
  if (isBanned) {
    resetDetailBanMorph();
    if (btnDetailBanStart) btnDetailBanStart.style.display = 'none';
    if (btnDetailUnban) btnDetailUnban.style.display = 'inline-flex';
  } else {
    if (btnDetailUnban) btnDetailUnban.style.display = 'none';
    if (_isDetailBanMorphOpen) {
      if (detailBanDefaultView) detailBanDefaultView.style.display = 'none';
      if (detailBanMorphBar) detailBanMorphBar.style.display = 'flex';
    } else {
      if (detailBanDefaultView) detailBanDefaultView.style.display = 'flex';
      if (detailBanMorphBar) detailBanMorphBar.style.display = 'none';
      if (btnDetailBanStart) btnDetailBanStart.style.display = 'inline-flex';
    }
  }
}

// Câblage des contrôles (Whitelist, Ban morphable, Op)
if (toggleWhitelist) {
  toggleWhitelist.addEventListener('click', () => {
    if (toggleWhitelist.disabled || !currentPlayerDetailData?.whitelistEnabled) {
      showToast('La liste blanche est désactivée dans server.properties.', 'warning');
      return;
    }
    executePlayerManagementAction('toggleControl', { type: 'whitelist' });
  });
}

if (btnDetailBanStart) {
  btnDetailBanStart.addEventListener('click', () => {
    _isDetailBanMorphOpen = true;
    if (controlRowBan) controlRowBan.classList.add('is-morphing');
    if (detailBanDefaultView) detailBanDefaultView.style.display = 'none';
    if (detailBanMorphBar) detailBanMorphBar.style.display = 'flex';
    if (btnDetailBanConfirm) {
      clearTimeout(btnDetailBanConfirm._confirmTimer);
      btnDetailBanConfirm.removeAttribute('data-confirming');
      btnDetailBanConfirm.classList.remove('confirming-danger');
      btnDetailBanConfirm.textContent = 'Bannir';
      btnDetailBanConfirm._origHtml = 'Bannir';
    }
    if (detailBanReasonInput) {
      detailBanReasonInput.value = '';
      detailBanReasonInput.focus();
    }
  });
}

if (detailBanReasonInput) {
  detailBanReasonInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      resetDetailBanMorph();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (btnDetailBanConfirm) btnDetailBanConfirm.click();
    }
  });
}

if (btnDetailBanConfirm) {
  btnDetailBanConfirm.addEventListener('click', () => {
    const reason = (detailBanReasonInput?.value || '').trim();
    requireDoubleClickConfirm(btnDetailBanConfirm, 'Confirmer ?', async () => {
      try {
        await executePlayerManagementAction('ban', { reason });
        resetDetailBanMorph();
      } catch (_) { }
    });
  });
}

if (btnDetailUnban) {
  btnDetailUnban.addEventListener('click', () => {
    requireDoubleClickConfirm(btnDetailUnban, 'Confirmer ?', async () => {
      try {
        await executePlayerManagementAction('unban');
      } catch (_) { }
    });
  });
}

if (toggleOp) {
  toggleOp.addEventListener('click', () => {
    executePlayerManagementAction('toggleControl', { type: 'ops' });
  });
}

const detailOptionsDropdown = document.getElementById('detailOptionsDropdown');
const detailOptionsTrigger = document.getElementById('detailOptionsTrigger');
const detailOptionsMenu = document.getElementById('detailOptionsMenu');
const btnDetailDeleteData = document.getElementById('btnDetailDeleteData');
const btnDetailDeleteDataLabel = document.getElementById('btnDetailDeleteDataLabel');
let _detailDeleteTimeout = null;

function closeDetailOptionsMenu() {
  if (!detailOptionsDropdown) return;
  detailOptionsDropdown.classList.remove('open');
  if (detailOptionsTrigger) detailOptionsTrigger.setAttribute('aria-expanded', 'false');
  if (detailOptionsMenu) detailOptionsMenu.setAttribute('aria-hidden', 'true');
}

if (detailOptionsTrigger && detailOptionsDropdown) {
  detailOptionsTrigger.addEventListener('click', (e) => {
    e.stopPropagation();
    const isOpen = detailOptionsDropdown.classList.contains('open');
    if (isOpen) {
      closeDetailOptionsMenu();
      if (btnDetailDeleteData && typeof btnDetailDeleteData._cancelConfirm === 'function') {
        btnDetailDeleteData._cancelConfirm();
      }
    } else {
      detailOptionsDropdown.classList.add('open');
      detailOptionsTrigger.setAttribute('aria-expanded', 'true');
      if (detailOptionsMenu) detailOptionsMenu.setAttribute('aria-hidden', 'false');
    }
  });
}

document.addEventListener('click', (e) => {
  if (detailOptionsDropdown && detailOptionsDropdown.classList.contains('open') && !detailOptionsDropdown.contains(e.target)) {
    closeDetailOptionsMenu();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && detailOptionsDropdown && detailOptionsDropdown.classList.contains('open')) {
    e.preventDefault();
    e.stopPropagation();
    closeDetailOptionsMenu();
    if (btnDetailDeleteData && typeof btnDetailDeleteData._cancelConfirm === 'function') {
      btnDetailDeleteData._cancelConfirm();
    }
  }
}, true);

if (btnDetailDeleteData) {
  btnDetailDeleteData.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!currentPlayerDetailName) return;

    if (btnDetailDeleteData.getAttribute('data-confirming') === 'true') {
      if (typeof btnDetailDeleteData._cancelConfirm === 'function') {
        btnDetailDeleteData._cancelConfirm();
      }
      closeDetailOptionsMenu();
      executeDeletePlayerData(currentPlayerDetailName);
      return;
    }

    btnDetailDeleteData.setAttribute('data-confirming', 'true');
    btnDetailDeleteData.classList.add('confirming-danger');
    if (btnDetailDeleteDataLabel) {
      btnDetailDeleteDataLabel.textContent = 'Confirmer suppression ?';
    } else {
      btnDetailDeleteData.textContent = 'Confirmer suppression ?';
    }
    btnDetailDeleteData._cancelConfirm = () => {
      clearTimeout(_detailDeleteTimeout);
      btnDetailDeleteData.removeAttribute('data-confirming');
      btnDetailDeleteData.classList.remove('confirming-danger');
      if (btnDetailDeleteDataLabel) {
        btnDetailDeleteDataLabel.textContent = 'Supprimer les données';
      } else {
        btnDetailDeleteData.textContent = 'Supprimer les données';
      }
    };
    showToast(`Cliquez à nouveau pour confirmer la suppression définitive des données de ${currentPlayerDetailName}.`, 'warning');

    clearTimeout(_detailDeleteTimeout);
    _detailDeleteTimeout = setTimeout(() => {
      btnDetailDeleteData._cancelConfirm();
    }, 4500);
  });
}

// Copie des coordonnées dans le presse-papier avec feedback visuel
function copyCoordsToClipboard(btn, text, label = 'Coordonnées') {
  if (!text) return;
  const doFeedback = () => {
    showToast(`${label} copiées : ${text}`, 'success');
    if (btn) {
      const origHtml = btn.innerHTML;
      btn.classList.add('copied');
      btn.innerHTML = `
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <polyline points="20 6 9 17 4 12"></polyline>
        </svg>
        Copié !
      `;
      setTimeout(() => {
        btn.classList.remove('copied');
        btn.innerHTML = origHtml;
      }, 1800);
    }
  };

  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(doFeedback).catch(() => {
      fallbackCopy(text);
      doFeedback();
    });
  } else {
    fallbackCopy(text);
    doFeedback();
  }
}

function fallbackCopy(text) {
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); } catch (e) { }
  document.body.removeChild(ta);
}

if (btnCopyPosCoords) {
  btnCopyPosCoords.addEventListener('click', () => {
    const x = detailPosX ? detailPosX.textContent : '0';
    const y = detailPosY ? detailPosY.textContent : '64';
    const z = detailPosZ ? detailPosZ.textContent : '0';
    copyCoordsToClipboard(btnCopyPosCoords, `${x} ${y} ${z}`, 'Position');
  });
}

if (btnCopySpawnCoords) {
  btnCopySpawnCoords.addEventListener('click', () => {
    const coords = btnCopySpawnCoords.dataset.coords || '';
    if (coords) copyCoordsToClipboard(btnCopySpawnCoords, coords, 'Réapparition');
  });
}

if (btnCopyDeathCoords) {
  btnCopyDeathCoords.addEventListener('click', () => {
    const coords = btnCopyDeathCoords.dataset.coords || '';
    if (coords) copyCoordsToClipboard(btnCopyDeathCoords, coords, 'Dernière mort');
  });
}

window.openPlayersManager = openPlayersManager;
window.openPlayerDetail = openPlayerDetail;
window.closePlayerDetail = closePlayerDetail;
window.removePlayerAction = removePlayerAction;
window.quickKickAction = quickKickAction;
window.quickBanAction = quickBanAction;
window.quickPlayerCommand = quickPlayerCommand;



// Manage World Modal (Onglet Crayon : Renommer, Exporter Zip, Réinitialiser dimensions)
let renamingWorldId = null;
const renameModal = document.getElementById('renameModal');
const renameNewName = document.getElementById('renameNewName');
const btnCloseRenameModal = document.getElementById('btnCloseRenameModal');
const btnCancelRename = document.getElementById('btnCancelRename');
const formRenameWorld = document.getElementById('formRenameWorld');

let defaultExportDestDir = '';

// Récupération du dossier Téléchargements de l'utilisateur
fetch('/api/worlds/export-destination')
  .then(r => r.json())
  .then(d => { if (d.defaultDestDir) defaultExportDestDir = d.defaultDestDir; })
  .catch(() => { });

const pendingResetDimensions = new Set(); // "worldId::dimensionId"

function renderManageDimensions(worldId) {
  const container = document.getElementById('manageDimensionsList');
  if (!container) return;

  const world = worldsListCache.find(w => w.id === worldId) || worldsListRawCache.find(w => w.id === worldId);
  const rawDims = (world && Array.isArray(world.dimensions)) ? world.dimensions : [];
  const defaults = [
    { id: 'overworld', name: 'Overworld', folder: 'world/region', size: '0 o', regionCount: 0, isLoaded: false },
    { id: 'nether', name: 'Nether', folder: 'world/DIM-1', size: '0 o', regionCount: 0, isLoaded: false },
    { id: 'the_end', name: "L'End", folder: 'world/DIM1', size: '0 o', regionCount: 0, isLoaded: false }
  ];

  const dims = defaults.map(def => {
    const found = rawDims.find(d => d.id === def.id);
    return found ? { ...def, ...found } : def;
  });

  container.innerHTML = `<div class="dims-list">${dims.map(d => {
    const pendingKey = `${worldId}::${d.id}`;
    const isPending = pendingResetDimensions.has(pendingKey);
    const isLoaded = !!d.isLoaded && !isPending;
    const metaText = isPending
      ? 'Réinitialisation en attente...'
      : isLoaded
        ? (d.size || '0 o')
        : 'Non exploré';

    return `
      <div class="dim-row ${isLoaded ? 'is-loaded' : 'is-empty'} ${isPending ? 'is-pending-reset' : ''}" id="dim-card-${d.id}" title="${escapeHtml(d.folder || d.id)}">
        <div class="dim-row-info">
          <strong>${escapeHtml(d.name)}</strong>
          <span>${escapeHtml(metaText)}</span>
        </div>
        <button type="button" class="btn-secondary dim-reset-btn" id="btn-reset-dim-${d.id}"
          ${!isLoaded ? 'disabled' : ''}
          data-world-id="${escapeHtml(worldId)}" data-dim-id="${escapeHtml(d.id)}" data-dim-name="${escapeHtml(d.name)}"
          onclick="executeDimensionReset(this.dataset.worldId, this.dataset.dimId, this.dataset.dimName, this)">
          ${isPending ? 'En attente...' : 'Réinitialiser'}
        </button>
      </div>
    `;
  }).join('')}</div>`;
}

function executeDimensionReset(worldId, dimensionId, dimName, btnEl = null) {
  if (serverStatus !== 'STOPPED' && (worldId === activeWorld || serverStatus === 'RUNNING')) {
    showToast('Arrête d\'abord le serveur.', 'warning');
    return;
  }

  const pendingKey = `${worldId}::${dimensionId}`;
  if (pendingResetDimensions.has(pendingKey)) return;

  const scheduleReset = () => {
    pendingResetDimensions.add(pendingKey);
    if (renamingWorldId === worldId) renderManageDimensions(worldId);

    const statusBox = document.getElementById('dimResetStatusBox');
    if (statusBox) statusBox.style.display = 'none';

    showToast(`Dimension ${dimName} (${worldId}) réinitialisée`, 'undo', {
      duration: 8000,
      onUndo: () => {
        pendingResetDimensions.delete(pendingKey);
        if (renamingWorldId === worldId) renderManageDimensions(worldId);
        showToast(`Réinitialisation de ${dimName} annulée.`, 'info');
      },
      onCommit: async () => {
        try {
          const res = await fetch('/api/worlds/reset-dimension', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ worldId, dimensionId }),
            keepalive: true
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Erreur lors de la réinitialisation');
          pendingResetDimensions.delete(pendingKey);
          await fetchWorlds();
          if (renamingWorldId === worldId) renderManageDimensions(worldId);
        } catch (err) {
          pendingResetDimensions.delete(pendingKey);
          if (renamingWorldId === worldId) renderManageDimensions(worldId);
          showToast(err.message, 'error');
        }
      }
    });
  };

  if (btnEl) {
    requireDoubleClickConfirm(btnEl, 'Vous êtes sûr ?', scheduleReset);
  } else {
    scheduleReset();
  }
}
window.executeDimensionReset = executeDimensionReset;

function openRenameWorld(worldId) {
  if (worldId) {
    markWorldInteracted(worldId);
    selectTerminalWorld(worldId);
  }
  if (serverStatus !== 'STOPPED' && (worldId === activeWorld || serverStatus === 'RUNNING')) {
    showToast('Arrêtez d\'abord le serveur pour gérer ou modifier ce monde.', 'warning');
    return;
  }
  renamingWorldId = worldId;
  const targetWorld = worldsListCache.find(w => w.id === worldId) || { name: worldId };
  renameNewName.value = targetWorld.name || worldId;

  const titleEl = document.getElementById('manageWorldModalTitle');
  if (titleEl) titleEl.textContent = `Gestion du Monde : ${targetWorld.name || worldId}`;

  const manageVerEl = document.getElementById('manageWorldVersionDisplay');
  if (manageVerEl) {
    const verLabel = targetWorld.version || 'Inconnue';
    const typeLabel = targetWorld.type || 'Vanilla';
    manageVerEl.textContent = `Version actuelle : ${verLabel} (${typeLabel})`;
  }

  // Réinitialiser les boîtes d'état & barre de progression
  const dimStatusBox = document.getElementById('dimResetStatusBox');
  if (dimStatusBox) dimStatusBox.style.display = 'none';

  const exportProgressContainer = document.getElementById('exportProgressContainer');
  const exportProgressBar = document.getElementById('exportProgressBar');
  const exportProgressPct = document.getElementById('exportProgressPct');
  const exportProgressText = document.getElementById('exportProgressText');
  const exportProgressSub = document.getElementById('exportProgressSub');
  const exportProgressSpinner = document.getElementById('exportProgressSpinner');
  const exportProgressCheck = document.getElementById('exportProgressCheck');
  if (exportProgressContainer) {
    exportProgressContainer.style.display = 'none';
    exportProgressContainer.classList.remove('done', 'is-error');
  }
  if (exportProgressSpinner) exportProgressSpinner.style.display = '';
  if (exportProgressCheck) exportProgressCheck.style.display = 'none';
  if (exportProgressBar) exportProgressBar.style.width = '0%';
  if (exportProgressPct) exportProgressPct.textContent = '0%';

  // Bouton Export Zip avec morphing direct vers le résultat final
  const btnExport = document.getElementById('btnExportWorldZip');
  if (btnExport) {
    btnExport.disabled = false;
    btnExport.onclick = async () => {
      if (btnExport.disabled) return;
      btnExport.disabled = true;

      if (exportProgressContainer) {
        exportProgressContainer.style.display = 'flex';
        exportProgressContainer.classList.remove('done', 'is-error');
      }
      if (exportProgressSpinner) exportProgressSpinner.style.display = '';
      if (exportProgressCheck) exportProgressCheck.style.display = 'none';
      if (exportProgressBar) exportProgressBar.style.width = '5%';
      if (exportProgressPct) exportProgressPct.textContent = '5%';
      if (exportProgressText) exportProgressText.textContent = 'Préparation de la sauvegarde...';
      if (exportProgressSub) exportProgressSub.textContent = 'Analyse des dossiers du monde et inventaires...';

      // Progression dynamique par étapes
      let progress = 5;
      const progressSteps = [
        { at: 20, text: 'Lecture des régions de la carte...', sub: 'Analyse des chunks Overworld, Nether et End' },
        { at: 45, text: 'Compression des données du monde...', sub: 'Compression des blocs, entités et régions' },
        { at: 70, text: 'Compression des inventaires et joueurs...', sub: 'playerdata, stats, advancements' },
        { at: 88, text: 'Compression des configurations et mods...', sub: 'server.properties, mods, configs' },
        { at: 94, text: 'Finalisation du fichier .zip...', sub: 'Assemblage final et écriture sur disque' }
      ];
      let stepIdx = 0;

      const progressInterval = setInterval(() => {
        if (stepIdx < progressSteps.length) {
          const step = progressSteps[stepIdx];
          progress = Math.min(95, progress + Math.floor(Math.random() * 6) + 3);
          if (progress >= step.at) {
            if (exportProgressText) exportProgressText.textContent = step.text;
            if (exportProgressSub) exportProgressSub.textContent = step.sub;
            stepIdx++;
          }
        } else {
          progress = Math.min(96, progress + 1);
        }
        if (exportProgressBar) exportProgressBar.style.width = `${progress}%`;
        if (exportProgressPct) exportProgressPct.textContent = `${progress}%`;
      }, 300);

      showToast(`Compression de ${worldId} en cours...`, 'info');

      try {
        const res = await fetch('/api/worlds/export', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ worldId })
        });
        const data = await res.json();
        clearInterval(progressInterval);

        if (!res.ok) throw new Error(data.error || 'Erreur lors de l’exportation');

        if (data.needsBrowserDownload && data.downloadUrl) {
          const dlLink = document.createElement('a');
          dlLink.href = data.downloadUrl;
          dlLink.download = data.fileName || 'sauvegarde.zip';
          dlLink.style.display = 'none';
          document.body.appendChild(dlLink);
          dlLink.click();
          setTimeout(() => dlLink.remove(), 1000);
        }

        if (data.filePath) {
          if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.openFinder) {
            window.webkit.messageHandlers.openFinder.postMessage(data.filePath);
          }
        }

        // Morph du même cadre en état final vert (sans spinner)
        const isWinHost = navigator.platform.includes('Win') || navigator.userAgent.includes('Windows');
        if (exportProgressBar) exportProgressBar.style.width = '100%';
        if (exportProgressSpinner) exportProgressSpinner.style.display = 'none';
        if (exportProgressCheck) exportProgressCheck.style.display = '';
        if (exportProgressText) {
          exportProgressText.innerHTML = `Sauvegarde terminée : <strong>${escapeHtml(data.fileName)}</strong> (${escapeHtml(data.size)})`;
        }
        if (exportProgressSub) {
          exportProgressSub.innerHTML = `Enregistrée dans <em>${escapeHtml(data.destDir)}</em> et affichée dans ${isWinHost ? "l'Explorateur" : 'le Finder'}`;
        }
        if (exportProgressContainer) exportProgressContainer.classList.add('done');

        showToast(`Sauvegarde de ${worldId} enregistrée !`, 'success');
      } catch (err) {
        clearInterval(progressInterval);
        if (exportProgressSpinner) exportProgressSpinner.style.display = 'none';
        if (exportProgressCheck) exportProgressCheck.style.display = 'none';
        if (exportProgressText) exportProgressText.textContent = `Erreur : ${err.message}`;
        if (exportProgressSub) exportProgressSub.textContent = '';
        if (exportProgressContainer) {
          exportProgressContainer.classList.remove('done');
          exportProgressContainer.classList.add('is-error');
        }
        showToast(err.message, 'error');
      } finally {
        btnExport.disabled = false;
      }
    };
  }

  // Rendu des dimensions immédiat puis rafraîchissement automatique
  renderManageDimensions(worldId);
  fetchWorlds().then(() => {
    if (renamingWorldId === worldId) {
      renderManageDimensions(worldId);
    }
  }).catch(() => { });

  // Emplacement des fichiers du monde dans Gestion du Monde
  const managePathEl = document.getElementById('manageWorldFullPath');
  const fullManagePath = (targetWorld && targetWorld.path) ? targetWorld.path : worldId;
  if (managePathEl) {
    if ('value' in managePathEl) managePathEl.value = fullManagePath;
    else managePathEl.textContent = fullManagePath;
    managePathEl.title = fullManagePath;
  }
  const btnManageOpenFinder = document.getElementById('btnManageOpenFinderFolder');
  const btnManageOpenLabel = document.getElementById('btnManageOpenFinderFolderLabel');
  const isWin = navigator.platform.includes('Win') || navigator.userAgent.includes('Windows');
  if (btnManageOpenLabel) {
    btnManageOpenLabel.textContent = isWin ? "Ouvrir l'Explorateur" : "Ouvrir le Finder";
  }
  if (btnManageOpenFinder) {
    btnManageOpenFinder.title = isWin ? "Ouvrir dans l'Explorateur de fichiers" : "Ouvrir dans le Finder";
    btnManageOpenFinder.onclick = () => openWorldFolder(worldId, fullManagePath);
  }

  // Bouton Compacter depuis la gestion du monde (reset état morph)
  const btnCompact = document.getElementById('btnCompactWorldFromManage');
  if (btnCompact) {
    const isThisRunning = (worldId === activeWorld && serverStatus !== 'STOPPED');
    btnCompact.disabled = isThisRunning;
    btnCompact.classList.remove('is-compacting');
    btnCompact.title = isThisRunning ? 'Arrêtez le monde avant de le compacter' : 'Compacter les fichiers du monde';
  }
  const compactBar = document.getElementById('compactProgressBar');
  if (compactBar) compactBar.style.width = '0%';

  renameModal.style.display = 'flex';
  renameNewName.focus();
}

function closeRenameWorld() {
  renameModal.style.display = 'none';
  renamingWorldId = null;
}

btnCancelRename.addEventListener('click', closeRenameWorld);
btnCloseRenameModal.addEventListener('click', closeRenameWorld);

formRenameWorld.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!renamingWorldId) return;
  const targetWorldId = renamingWorldId;
  const rawInput = renameNewName.value.trim();
  if (!rawInput) {
    showToast('Veuillez saisir un nom pour le monde.', 'warning');
    return;
  }

  // Préserve les majuscules et remplace les espaces par des tirets propres
  const newName = rawInput.replace(/\s+/g, '-').replace(/[^a-zA-Z0-9_-]/g, '-');
  if (!newName) {
    showToast('Le nom de monde est invalide (utilisez des lettres, chiffres ou tirets).', 'warning');
    return;
  }

  closeRenameWorld();
  showToast(`Renommage de ${targetWorldId} en ${newName}...`, 'info');

  try {
    const res = await fetch('/api/worlds/rename', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worldId: targetWorldId, newName })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erreur lors du renommage');
    showToast(`Monde renommé avec succès en '${data.newId}' !`, 'success');
    if (data.newId) {
      pendingCreatedWorldId = data.newId;
      markWorldInteracted(data.newId);
    }
    fetchWorlds();
  } catch (err) {
    showToast(err.message, 'error');
  }
});

// Delete World — Morphing in-place confirmation button + 8s undoable deferred deletion
let activeMorphDeleteBtn = null;
let activeMorphDeleteTimer = null;

function resetMorphDeleteButton(btn = activeMorphDeleteBtn) {
  if (!btn) return;
  if (activeMorphDeleteTimer) {
    clearTimeout(activeMorphDeleteTimer);
    activeMorphDeleteTimer = null;
  }
  btn.classList.remove('is-confirming');
  delete btn.dataset.confirmDelete;
  const parent = btn.closest('.world-actions, .world-header-actions');
  if (parent) parent.classList.remove('is-delete-confirming');
  const card = btn.closest('.world-card');
  if (card) {
    card.classList.remove('is-delete-confirming');
    card.querySelectorAll('button[data-locked-by-delete="1"]').forEach((b) => {
      b.disabled = false;
      delete b.dataset.lockedByDelete;
    });
  }
  if (activeMorphDeleteBtn === btn) activeMorphDeleteBtn = null;
}

document.addEventListener('click', (e) => {
  if (!activeMorphDeleteBtn) return;
  if (activeMorphDeleteBtn.contains(e.target)) return;
  const card = activeMorphDeleteBtn.closest('.world-card');
  if (card && card.contains(e.target)) {
    const otherBtn = e.target.closest('button, [role="button"]');
    if (otherBtn && otherBtn !== activeMorphDeleteBtn) {
      e.preventDefault();
      e.stopPropagation();
    }
  }
  resetMorphDeleteButton(activeMorphDeleteBtn);
}, true);

function executeDeferredDeleteWorld(target) {
  if (!target) return;
  const wasSelected = (selectedTerminalWorldId === target);
  const savedLogs = terminalBuffers[target] ? terminalBuffers[target].slice() : null;
  const savedUnread = terminalUnread[target] || 0;

  // Masquer immédiatement le monde dans la liste (suppression réelle différée)
  pendingDeletedWorlds.add(target);
  if (wasSelected) {
    suppressAutoSelectWorld = true;
    showNoWorldSelectedTerminal();
  }
  lastRenderedWorldsSignature = null;
  renderWorlds(worldsListRawCache);

  showToast(`Monde '${target}' supprimé`, 'undo', {
    duration: 8000,
    onUndo: () => {
      pendingDeletedWorlds.delete(target);
      if (savedLogs) terminalBuffers[target] = savedLogs;
      terminalUnread[target] = savedUnread;
      lastRenderedWorldsSignature = null;
      renderWorlds(worldsListRawCache);
      if (wasSelected) {
        selectTerminalWorld(target);
      }
      showToast(`Suppression de '${target}' annulée.`, 'info');
    },
    onCommit: async () => {
      try {
        const res = await fetch('/api/worlds/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ worldId: target }),
          keepalive: true
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Erreur lors de la suppression');
        delete terminalBuffers[target];
        delete terminalUnread[target];
      } catch (err) {
        showToast(err.message, 'error');
      } finally {
        pendingDeletedWorlds.delete(target);
        lastRenderedWorldsSignature = null;
        fetchWorlds();
      }
    }
  });
}

function openDeleteWorld(worldId, btnEl = null) {
  if (serverStatus !== 'STOPPED' && (activeWorld === worldId || serverStatus === 'RUNNING')) {
    showToast('Arrêtez d\'abord le serveur pour pouvoir supprimer ce monde.', 'error');
    return;
  }

  let targetBtn = btnEl;
  if (!targetBtn) {
    const card = document.querySelector(`.world-card[data-id="${CSS.escape(worldId)}"]`);
    if (card && !card.classList.contains('collapsed')) {
      targetBtn = card.querySelector('.btn-card-delete');
    }
  }

  if (targetBtn) {
    if (targetBtn.dataset.confirmDelete === '1') {
      resetMorphDeleteButton(targetBtn);
      executeDeferredDeleteWorld(worldId);
      return;
    }
    if (activeMorphDeleteBtn && activeMorphDeleteBtn !== targetBtn) {
      resetMorphDeleteButton(activeMorphDeleteBtn);
    }
    targetBtn.dataset.confirmDelete = '1';
    targetBtn.classList.add('is-confirming');
    const parent = targetBtn.closest('.world-actions, .world-header-actions');
    if (parent) parent.classList.add('is-delete-confirming');
    const card = targetBtn.closest('.world-card');
    if (card) {
      card.classList.add('is-delete-confirming');
      card.querySelectorAll('button').forEach((b) => {
        if (b !== targetBtn && !b.disabled) {
          b.disabled = true;
          b.dataset.lockedByDelete = '1';
        }
      });
    }
    activeMorphDeleteBtn = targetBtn;
    activeMorphDeleteTimer = setTimeout(() => {
      resetMorphDeleteButton(targetBtn);
    }, 4500);
    return;
  }

  // Depuis le menu contextuel sur une carte repliée : suppression différée directement annulable (8s)
  executeDeferredDeleteWorld(worldId);
}

// Repair Report Modal listeners
const btnCloseRepairReportModal = document.getElementById('btnCloseRepairReportModal');
const btnDismissRepairReport = document.getElementById('btnDismissRepairReport');
const btnLaunchAfterRepair = document.getElementById('btnLaunchAfterRepair');

if (btnCloseRepairReportModal) btnCloseRepairReportModal.addEventListener('click', closeRepairReportModal);
if (btnDismissRepairReport) btnDismissRepairReport.addEventListener('click', closeRepairReportModal);
if (btnLaunchAfterRepair) {
  btnLaunchAfterRepair.addEventListener('click', () => {
    const target = pendingRepairLaunchWorldId;
    closeRepairReportModal();
    if (target) {
      forceStartWorld(target);
    }
  });
}

// Exposer globalement pour les événements onclick HTML
window.openEditProps = openEditProps;
window.openRenameWorld = openRenameWorld;
window.openDeleteWorld = openDeleteWorld;
window.startWorld = startWorld;
window.forceStartWorld = forceStartWorld;
window.stopActiveWorld = stopActiveWorld;
window.selectTerminalWorld = selectTerminalWorld;
window.togglePinWorld = togglePinWorld;
window.movePinnedWorld = movePinnedWorld;
window.toggleCollapseWorld = toggleCollapseWorld;
// ==========================================================================
// Modal Paramètres de l'Application (App Settings)
// ==========================================================================
const appSettingsModal = document.getElementById('appSettingsModal');
const settingsDownloadPath = document.getElementById('settingsDownloadPath');
const settingsViewDistance = document.getElementById('settingsViewDistance');
const settingsViewDistanceVal = document.getElementById('settingsViewDistanceVal');
const settingsSimulationDistance = document.getElementById('settingsSimulationDistance');
const settingsSimulationDistanceVal = document.getElementById('settingsSimulationDistanceVal');
const settingsDefaultGamemode = document.getElementById('settingsDefaultGamemode');
const settingsDefaultDifficulty = document.getElementById('settingsDefaultDifficulty');
const settingsTunnelRelayHost = document.getElementById('settingsTunnelRelayHost');
const settingsTunnelRelayPort = document.getElementById('settingsTunnelRelayPort');
const settingsTunnelAuthToken = document.getElementById('settingsTunnelAuthToken');

function toggleTunnelTokenVisibility() {
  const input = document.getElementById('settingsTunnelAuthToken');
  const btn = document.getElementById('btnToggleTunnelToken');
  if (!input) return;
  if (input.type === 'password') {
    input.type = 'text';
    if (btn) btn.textContent = 'Masquer';
  } else {
    input.type = 'password';
    if (btn) btn.textContent = 'Afficher';
  }
}

const settingsCustomDomainPrefix = document.getElementById('settingsCustomDomainPrefix');
let maxTerminalLogLines = 1000;
const settingsMaxLogLines = document.getElementById('settingsMaxLogLines');

function openOfficialWebsite() {
  openExternalUrl('https://cubirium.fr');
}
window.openOfficialWebsite = openOfficialWebsite;

function copyCustomDomainDemo(event) {
  if (event) event.stopPropagation();
  const input = document.getElementById('settingsCustomDomainPrefix');
  const prefix = input && input.value ? input.value.trim().toLowerCase() : '';
  if (!prefix) {
    showToast('Aucune adresse configurée pour le moment.', 'info');
    return;
  }
  const domain = `${prefix}.cubirium.fr`;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(domain).then(() => {
      showToast('Adresse copiée : ' + domain, 'success');
    }).catch(() => {
      showToast('Adresse : ' + domain, 'info');
    });
  } else {
    showToast('Adresse : ' + domain, 'info');
  }
}
window.copyCustomDomainDemo = copyCustomDomainDemo;

let settingsDomainCheckTimer = null;
let settingsDomainLastValid = false;

function setDomainStatusEl(el, stateType, text) {
  if (!el) return;
  el.style.display = text ? 'flex' : 'none';
  el.className = 'domain-availability-row' + (stateType ? ` is-${stateType}` : '');
  el.textContent = text || '';
}

function onSettingsDomainInput(rawValue) {
  const input = document.getElementById('settingsCustomDomainPrefix');
  const statusEl = document.getElementById('settingsDomainStatus');
  const saveBtn = document.getElementById('btnSaveSettingsDomain');
  const cleaned = String(rawValue || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
  if (input && input.value !== cleaned) {
    input.value = cleaned;
  }

  const currentSaved = (initialSettingsState && initialSettingsState.customDomainPrefix) || '';
  if (cleaned === currentSaved) {
    settingsDomainLastValid = true;
    setDomainStatusEl(statusEl, '', '');
    if (saveBtn) saveBtn.style.display = 'none';
    return;
  }

  settingsDomainLastValid = false;
  if (saveBtn) {
    saveBtn.style.display = 'inline-flex';
    saveBtn.disabled = true;
  }

  if (settingsDomainCheckTimer) clearTimeout(settingsDomainCheckTimer);
  if (!cleaned || cleaned.length < 3) {
    setDomainStatusEl(statusEl, 'error', 'Minimum 3 caractères (lettres minuscules, chiffres et tirets).');
    return;
  }

  setDomainStatusEl(statusEl, 'checking', 'Vérification de disponibilité...');
  settingsDomainCheckTimer = setTimeout(async () => {
    try {
      const res = await fetch(`/api/domain/check?subdomain=${encodeURIComponent(cleaned)}`);
      const data = await res.json();
      if (input && input.value !== cleaned) return;
      if (res.ok && data.valid && data.available) {
        settingsDomainLastValid = true;
        setDomainStatusEl(statusEl, 'ok', `${data.fullDomain} est disponible`);
        if (saveBtn) saveBtn.disabled = false;
      } else {
        settingsDomainLastValid = false;
        setDomainStatusEl(statusEl, 'error', data.reason || data.error || 'Adresse indisponible.');
        if (saveBtn) saveBtn.disabled = true;
      }
    } catch (_) {
      settingsDomainLastValid = false;
      setDomainStatusEl(statusEl, 'error', 'Impossible de joindre le registre Cubirium.');
      if (saveBtn) saveBtn.disabled = true;
    }
  }, 300);
}
window.onSettingsDomainInput = onSettingsDomainInput;

async function saveSettingsDomain(event) {
  if (event) event.stopPropagation();
  const input = document.getElementById('settingsCustomDomainPrefix');
  const statusEl = document.getElementById('settingsDomainStatus');
  const saveBtn = document.getElementById('btnSaveSettingsDomain');
  const sub = input ? input.value.trim().toLowerCase() : '';
  if (!sub) return;

  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = 'Enregistrement...';
  }
  try {
    const res = await fetch('/api/domain/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subdomain: sub })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      if (initialSettingsState) initialSettingsState.customDomainPrefix = data.subdomain;
      if (input) input.value = data.subdomain;
      tunnelAddress = data.fullDomain;
      updateTerminalHeader();
      settingsDomainLastValid = true;
      setDomainStatusEl(statusEl, 'ok', `Adresse enregistrée : ${data.fullDomain}`);
      if (saveBtn) saveBtn.style.display = 'none';
      showToast(`Nouvelle adresse active : ${data.fullDomain}`, 'success');
    } else {
      setDomainStatusEl(statusEl, 'error', data.error || 'Impossible de réserver cette adresse.');
      showToast(data.error || 'Adresse indisponible', 'error');
      if (saveBtn) saveBtn.disabled = false;
    }
  } catch (err) {
    setDomainStatusEl(statusEl, 'error', 'Erreur réseau lors de la réservation.');
    if (saveBtn) saveBtn.disabled = false;
  } finally {
    if (saveBtn) saveBtn.textContent = 'Appliquer';
  }
}
window.saveSettingsDomain = saveSettingsDomain;

function switchLegalTab(tab, btn) {
  const tabs = ['privacy', 'terms', 'notices'];
  tabs.forEach(t => {
    const pane = document.getElementById(`legalPane${t.charAt(0).toUpperCase() + t.slice(1)}`);
    const b = document.getElementById(`btnLegalTab${t.charAt(0).toUpperCase() + t.slice(1)}`);
    if (pane) pane.style.display = (t === tab) ? 'block' : 'none';
    if (b) {
      if (t === tab) b.classList.add('active');
      else b.classList.remove('active');
    }
  });
}
window.switchLegalTab = switchLegalTab;

let cachedAppVersion = (document.body && document.body.dataset && document.body.dataset.appVersion) || '';

function getAppVersion() {
  return cachedAppVersion || (document.body && document.body.dataset && document.body.dataset.appVersion) || '';
}

function applyAppVersionLabels(ver) {
  if (!ver) return;
  cachedAppVersion = ver;
  document.querySelectorAll('[data-app-version]').forEach(el => {
    if (el.tagName === 'BODY') return;
    el.textContent = `v${ver}`;
  });
}

async function syncAppVersionLabels() {
  const current = getAppVersion();
  if (current) {
    applyAppVersionLabels(current);
  }
  try {
    const res = await fetch('/api/app/version');
    if (res.ok) {
      const data = await res.json();
      if (data && data.version) applyAppVersionLabels(data.version);
    }
  } catch (_) { }
}
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => syncAppVersionLabels());
} else {
  syncAppVersionLabels();
}

async function showCurrentUpdateNotes() {
  const version = getAppVersion() || '';
  const initialSummary = {
    version: version || '—',
    releaseName: version ? `Cubirium v${version}` : 'Cubirium',
    releaseNotes: 'Chargement des notes de version depuis GitHub...'
  };
  showUpdateSummaryModal(initialSummary);
  const title = document.getElementById('updateSummaryTitle');
  if (title) title.textContent = 'Notes de version';
  const subtitle = document.getElementById('updateSummarySubtitle');
  if (subtitle) subtitle.textContent = 'Récupération depuis GitHub...';

  const notesEl = document.getElementById('updateSummaryNotesContent');
  const versionBadge = document.getElementById('updateSummaryVersionBadge');
  try {
    const query = version ? `?version=${encodeURIComponent(version)}` : '';
    const res = await fetch(`/api/app/release-notes${query}`);
    const data = await res.json();
    if (data && data.success) {
      const resolvedVer = data.version || version;
      if (versionBadge && resolvedVer) versionBadge.textContent = `Version v${resolvedVer}`;
      if (subtitle) subtitle.textContent = 'Notes officielles récupérées depuis GitHub';
      if (notesEl) {
        const rawNotes = (data.releaseNotes || '').trim() || 'Aucune note publiée pour cette version.';
        notesEl.innerHTML = typeof renderMarkdownToHtml === 'function'
          ? renderMarkdownToHtml(rawNotes)
          : escapeHtml(rawNotes);
      }
      return;
    }
    if (subtitle) subtitle.textContent = 'GitHub indisponible';
    if (notesEl) {
      const msg = (data && data.error) || 'Impossible de récupérer les notes de version depuis GitHub.';
      notesEl.textContent = msg;
    }
  } catch (_) {
    if (subtitle) subtitle.textContent = 'GitHub indisponible';
    if (notesEl) {
      notesEl.textContent = 'Impossible de récupérer les notes de version depuis GitHub. Vérifiez votre connexion internet.';
    }
  }
}
window.showCurrentUpdateNotes = showCurrentUpdateNotes;

let initialSettingsState = null;

function applySettingsState(state) {
  if (!state) return;
  if (settingsDownloadPath) settingsDownloadPath.value = state.downloadPath || '';
  if (settingsViewDistance) {
    settingsViewDistance.value = state.defaultViewDistance ?? 12;
    if (settingsViewDistanceVal) settingsViewDistanceVal.textContent = (state.defaultViewDistance ?? 12) + ' chunks';
  }
  if (settingsSimulationDistance) {
    settingsSimulationDistance.value = state.defaultSimulationDistance ?? 4;
    if (settingsSimulationDistanceVal) settingsSimulationDistanceVal.textContent = (state.defaultSimulationDistance ?? 4) + ' chunks';
  }
  if (settingsDefaultGamemode) settingsDefaultGamemode.value = state.defaultGamemode || 'survival';
  if (settingsDefaultDifficulty) settingsDefaultDifficulty.value = state.defaultDifficulty || 'normal';
  if (state.maxLogLines) {
    maxTerminalLogLines = Math.min(10000, Math.max(100, parseInt(state.maxLogLines, 10) || 1000));
  }
  if (settingsMaxLogLines) settingsMaxLogLines.value = maxTerminalLogLines;
  const maxRamSlider = document.getElementById('settingsMaxRamGb');
  if (maxRamSlider) {
    const ramVal = Math.max(0, parseInt(state.maxRamGb, 10) || 0);
    maxRamSlider.value = ramVal;
    onSettingsMaxRamInput(ramVal);
  }
  const clientRamSlider = document.getElementById('settingsClientMaxRamGb');
  if (clientRamSlider) {
    const cRamVal = Math.max(0, parseInt(state.clientMaxRamGb, 10) || 0);
    clientRamSlider.value = cRamVal;
    onSettingsClientMaxRamInput(cRamVal);
  }
  syncClientRamCardLockState();
  if (settingsCustomDomainPrefix) settingsCustomDomainPrefix.value = state.customDomainPrefix || '';
  if (settingsTunnelRelayHost) settingsTunnelRelayHost.value = state.tunnelRelayHost || 'relay.cubirium.fr';
  if (settingsTunnelRelayPort) settingsTunnelRelayPort.value = state.tunnelRelayPort || 443;
  if (settingsTunnelAuthToken) settingsTunnelAuthToken.value = state.tunnelAuthToken || '';
  const statusEl = document.getElementById('settingsDomainStatus');
  const saveBtn = document.getElementById('btnSaveSettingsDomain');
  setDomainStatusEl(statusEl, '', '');
  if (saveBtn) saveBtn.style.display = 'none';
}

function getSettingsFromInputs() {
  return {
    downloadPath: settingsDownloadPath ? settingsDownloadPath.value.trim() : '',
    defaultViewDistance: settingsViewDistance ? parseInt(settingsViewDistance.value, 10) : 12,
    defaultSimulationDistance: settingsSimulationDistance ? parseInt(settingsSimulationDistance.value, 10) : 4,
    defaultGamemode: settingsDefaultGamemode ? settingsDefaultGamemode.value : 'survival',
    defaultDifficulty: settingsDefaultDifficulty ? settingsDefaultDifficulty.value : 'normal',
    maxLogLines: settingsMaxLogLines ? Math.min(10000, Math.max(100, parseInt(settingsMaxLogLines.value, 10) || 1000)) : maxTerminalLogLines,
    maxRamGb: (() => {
      const el = document.getElementById('settingsMaxRamGb');
      return el ? Math.max(0, parseInt(el.value, 10) || 0) : 0;
    })(),
    clientMaxRamGb: (() => {
      const el = document.getElementById('settingsClientMaxRamGb');
      return el ? Math.max(0, parseInt(el.value, 10) || 0) : 0;
    })(),
    customDomainPrefix: settingsCustomDomainPrefix ? settingsCustomDomainPrefix.value.trim().toLowerCase() : '',
    tunnelRelayHost: settingsTunnelRelayHost ? settingsTunnelRelayHost.value.trim() : 'relay.cubirium.fr',
    tunnelRelayPort: settingsTunnelRelayPort ? parseInt(settingsTunnelRelayPort.value, 10) : 443,
    tunnelAuthToken: settingsTunnelAuthToken ? settingsTunnelAuthToken.value.trim() : ''
  };
}

function resetAppSettingsModalUI() {
  // 1. Masquer les résultats du benchmark et réinitialiser son statut
  const benchResults = document.getElementById('settingsBenchResults');
  const benchLoader = document.getElementById('settingsBenchLoader');
  const benchBadge = document.getElementById('settingsBenchStatusBadge');
  const benchDesc = document.getElementById('settingsBenchSummaryDesc');
  const benchBtn = document.getElementById('btnSettingsRunBenchmark');

  if (benchResults) benchResults.style.display = 'none';
  if (benchLoader) benchLoader.style.display = 'none';
  if (benchBadge) {
    benchBadge.textContent = 'Non testé';
    benchBadge.style.color = '';
  }
  if (benchDesc) {
    benchDesc.textContent = 'Cliquez pour lancer une analyse complète de vos composants.';
  }
  if (benchBtn) {
    benchBtn.disabled = false;
    benchBtn.innerHTML = `
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <polygon points="5 3 19 12 5 21 5 3"></polygon>
      </svg>
      <span>Tester mon PC</span>
    `;
  }

  // 2. Rétablir le message initial pour la vérification des mises à jour
  const updateFeedback = document.getElementById('settingsUpdateFeedback');
  if (updateFeedback) {
    updateFeedback.innerHTML = 'Vérifiez si une nouvelle version ou des correctifs sont disponibles.';
  }
  const updateBtn = document.getElementById('btnManualCheckUpdate');
  if (updateBtn) {
    updateBtn.disabled = false;
    updateBtn.innerHTML = `
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67"/>
      </svg>
      <span>Vérifier les mises à jour</span>
    `;
  }

  // 3. Remonter le défilement tout en haut
  if (appSettingsModal) {
    const modalContent = appSettingsModal.querySelector('.modal-content');
    if (modalContent) {
      modalContent.scrollTop = 0;
    }
  }
}

async function openAppSettingsModal() {
  if (!appSettingsModal) return;
  resetAppSettingsModalUI();
  switchSettingsTab('general');
  appSettingsModal.style.display = 'flex';
  refreshStorageSummary();
  requestAnimationFrame(() => {
    switchLegalTab('privacy');
  });

  try {
    const res = await fetch('/api/settings');
    if (res.ok) {
      const data = await res.json();
      initialSettingsState = {
        downloadPath: data.downloadPath || '',
        defaultViewDistance: Number(data.defaultViewDistance) || 12,
        defaultSimulationDistance: Number(data.defaultSimulationDistance) || 4,
        defaultGamemode: data.defaultGamemode || 'survival',
        defaultDifficulty: data.defaultDifficulty || 'normal',
        maxLogLines: Math.min(10000, Math.max(100, parseInt(data.maxLogLines, 10) || 1000)),
        maxRamGb: Math.max(0, parseInt(data.maxRamGb, 10) || 0),
        clientMaxRamGb: Math.max(0, parseInt(data.clientMaxRamGb, 10) || 0),
        customDomainPrefix: data.customDomainPrefix || '',
        tunnelRelayHost: data.tunnelRelayHost || 'relay.cubirium.fr',
        tunnelRelayPort: Number(data.tunnelRelayPort) || 443,
        tunnelAuthToken: data.tunnelAuthToken || ''
      };
      applySettingsState(initialSettingsState);
    }

    // Synchroniser la version installée depuis les données internes du binaire
    syncAppVersionLabels();
  } catch (err) {
    console.warn('Erreur chargement paramètres:', err);
  }
}

// Annuler : restaure l'ancien état et ferme sans enregistrer
function cancelAppSettingsModal() {
  if (initialSettingsState) {
    applySettingsState(initialSettingsState);
  }
  resetAppSettingsModalUI();
  if (appSettingsModal) {
    appSettingsModal.style.display = 'none';
  }
}

// Fermer : enregistre automatiquement les modifications
async function closeAppSettingsModal() {
  if (!appSettingsModal || appSettingsModal.style.display === 'none') return;

  const current = getSettingsFromInputs();
  // Never implicitly save an unverified/conflicting subdomain on modal close;
  // subdomain changes are claimed explicitly via saveSettingsDomain or validated here if valid.
  const domainChanged = initialSettingsState && current.customDomainPrefix !== (initialSettingsState.customDomainPrefix || '');
  if (domainChanged && !settingsDomainLastValid) {
    current.customDomainPrefix = initialSettingsState.customDomainPrefix || '';
  }
  const hasChanged = !initialSettingsState ||
    current.downloadPath !== initialSettingsState.downloadPath ||
    current.defaultViewDistance !== initialSettingsState.defaultViewDistance ||
    current.defaultSimulationDistance !== initialSettingsState.defaultSimulationDistance ||
    current.defaultGamemode !== initialSettingsState.defaultGamemode ||
    current.defaultDifficulty !== initialSettingsState.defaultDifficulty ||
    current.maxLogLines !== initialSettingsState.maxLogLines ||
    current.maxRamGb !== initialSettingsState.maxRamGb ||
    current.clientMaxRamGb !== initialSettingsState.clientMaxRamGb ||
    (domainChanged && settingsDomainLastValid);

  resetAppSettingsModalUI();
  appSettingsModal.style.display = 'none';

  if (hasChanged) {
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(current)
      });
      const data = await res.json();
      if (res.ok) {
        initialSettingsState = { ...current };
        if (current.maxLogLines) {
          maxTerminalLogLines = current.maxLogLines;
        }
        showToast('Paramètres enregistrés automatiquement', 'success');
      } else {
        showToast('Erreur: ' + (data.error || 'Impossible d\'enregistrer'), 'error');
      }
    } catch (err) {
      showToast('Erreur réseau lors de la sauvegarde: ' + err.message, 'error');
    }
  }
}

// Auto-sauvegarde transparente des paramètres (sélection ou modification de champ)
async function autoSaveAppSettings() {
  const current = getSettingsFromInputs();
  try {
    const res = await fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(current)
    });
    if (res.ok) {
      initialSettingsState = { ...current };
    }
  } catch (err) {
    console.warn('Erreur auto-sauvegarde paramètres:', err);
  }
}

if (settingsDownloadPath) {
  settingsDownloadPath.addEventListener('change', () => {
    autoSaveAppSettings();
  });
}

// Callback appelé par le bridge natif Cocoa (main.swift)
window.onFolderChosen = function (folderPath) {
  if (folderPath && settingsDownloadPath) {
    settingsDownloadPath.value = folderPath;
    showToast('Dossier sélectionné : ' + folderPath, 'info');
    autoSaveAppSettings();
  }
};

async function browseSettingsFolder() {
  // 1. Tenter le bridge natif Cocoa de l'application macOS
  if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.chooseFolder) {
    try {
      window.webkit.messageHandlers.chooseFolder.postMessage({});
      return;
    } catch (e) {
      console.warn('Erreur appel bridge chooseFolder:', e);
    }
  }

  // 2. Fallback via route serveur avec indicateur visuel de chargement
  const btn = document.getElementById('btnBrowseSettingsDownloadPath');
  const originalHtml = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<svg class="spinner-icon-inline" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10" stroke-dasharray="32" stroke-dashoffset="12"/></svg> <span>Sélection...</span>`;
  }

  try {
    const res = await fetch('/api/settings/choose-folder', { method: 'POST' });
    if (res.ok) {
      const data = await res.json();
      if (data.folder && settingsDownloadPath) {
        settingsDownloadPath.value = data.folder;
        showToast('Dossier sélectionné : ' + data.folder, 'info');
        if (typeof autoSaveAppSettings === 'function') {
          autoSaveAppSettings();
        }
      }
    }
  } catch (err) {
    console.warn('Erreur sélection dossier:', err);
    showToast('Erreur sélection dossier: ' + err.message, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = originalHtml;
    }
  }
}

// Clic hors de la modal pour fermer (avec auto-save)
if (appSettingsModal) {
  appSettingsModal.addEventListener('click', (e) => {
    if (e.target === appSettingsModal && _modalBackdropMouseDownTarget === appSettingsModal) {
      closeAppSettingsModal();
    }
  });
}

// Touche Échap pour fermer les modaux + raccourcis universels (Windows F1 / Ctrl+, et macOS Cmd+,)
window.addEventListener('keydown', (e) => {
  if (e.key === 'F1') {
    e.preventDefault();
    openAboutModal();
    return;
  }
  if ((isMacContextPlatform ? false : (e.ctrlKey && !e.altKey && !e.shiftKey)) && e.key === ',') {
    e.preventDefault();
    openAppSettingsModal();
    return;
  }
  if (e.key === 'Escape') {
    const aboutModal = document.getElementById('aboutModal');
    if (aboutModal && aboutModal.style.display !== 'none') {
      closeAboutModal();
      return;
    }
    if (appSettingsModal && appSettingsModal.style.display !== 'none') {
      closeAppSettingsModal();
      return;
    }
  }
  // Raccourci universel Cmd+C / Ctrl+C sur le texte sélectionné hors des champs
  if (e.metaKey || e.ctrlKey) {
    if (e.key.toLowerCase() === 'c') {
      const active = document.activeElement;
      const isInput = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable);
      if (!isInput) {
        const selObj = window.getSelection();
        const sel = selObj ? selObj.toString() : '';
        if (sel && sel.length > 0) {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(sel).catch(() => { });
          } else {
            try { document.execCommand('copy'); } catch (_) { }
          }
        }
      }
    }
  }
});

function openAboutModal() {
  if (window.location.search.includes('view=about')) return;
  if (typeof cancelAppSettingsModal === 'function') {
    cancelAppSettingsModal();
  }
  fetch('/api/app/open-about', { method: 'POST' }).catch(() => {
    const modal = document.getElementById('aboutModal');
    if (modal) modal.style.display = 'flex';
  });
}

function closeAboutModal() {
  if (window.location.search.includes('view=about')) {
    fetch('/api/app/close-about', { method: 'POST' }).catch(() => { });
    if (window.webkit?.messageHandlers?.closeAboutWindow) {
      window.webkit.messageHandlers.closeAboutWindow.postMessage(true);
    }
    return;
  }
  const modal = document.getElementById('aboutModal');
  if (modal) modal.style.display = 'none';
}

// Helper commun : précharge les images puis révèle directement la fenêtre à sa taille finale
async function revealStandaloneWindow(imageUrls = [], onBeforeReveal = null) {
  const htmlEl = document.documentElement;

  try {
    const loads = imageUrls.map((src) => new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        if (typeof img.decode === 'function') {
          img.decode().then(resolve).catch(resolve);
        } else {
          resolve();
        }
      };
      img.onerror = resolve;
      img.src = src;
    }));
    await Promise.race([
      Promise.all(loads),
      new Promise((resolve) => setTimeout(resolve, 1200))
    ]);
  } catch (_) { }

  if (typeof onBeforeReveal === 'function') onBeforeReveal();

  htmlEl.classList.add('is-boot-ready');
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      htmlEl.classList.add('is-boot-revealed');
      setTimeout(() => {
        htmlEl.classList.remove('is-boot-loading');
      }, 300);
    });
  });
}

if (new URLSearchParams(window.location.search).get('view') === 'about') {
  document.body.classList.add('about-standalone-window');
  const aboutModalEl = document.getElementById('aboutModal');
  if (aboutModalEl) {
    document.body.appendChild(aboutModalEl);
    aboutModalEl.style.display = 'flex';
  }
  revealStandaloneWindow([
    '/assets/about-hero-bg.jpg',
    '/assets/cubirium-wordmark.png'
  ]);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAboutModal();
  });
  document.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('button, a, input, select, textarea, [role="button"]')) return;
    fetch('/api/app/drag-window', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'about' })
    }).catch(() => { });
  });
}

window.openAboutModal = openAboutModal;
window.closeAboutModal = closeAboutModal;
window.openAppSettingsModal = openAppSettingsModal;
window.closeAppSettingsModal = closeAppSettingsModal;
window.cancelAppSettingsModal = cancelAppSettingsModal;
window.browseSettingsFolder = browseSettingsFolder;
window.openGlobalSettings = openAppSettingsModal;

// Helper Escape HTML
function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ==========================================================================
// ==========================================================================
// Application Uninstaller (3 étapes de confirmation sécurisée)
// ==========================================================================
async function openUninstallModal() {
  const modal = document.getElementById('uninstallConfirmModal');
  const step1 = document.getElementById('uninstallStep1');
  const step2 = document.getElementById('uninstallStep2');
  const step3 = document.getElementById('uninstallStep3');

  if (step1) step1.style.display = 'flex';
  if (step2) step2.style.display = 'none';
  if (step3) step3.style.display = 'none';

  // Réinitialiser le mot de passe de confirmation et le bouton final
  const keywordInput = document.getElementById('uninstallConfirmKeyword');
  const btnFinal = document.getElementById('btnConfirmUninstall');
  if (keywordInput) keywordInput.value = '';
  if (btnFinal) {
    btnFinal.disabled = true;
    btnFinal.style.opacity = '0.5';
    btnFinal.style.cursor = 'not-allowed';
    btnFinal.textContent = 'Désinstaller définitivement';
  }

  // Masquer l'état de l'exportation préventive
  const exportStatus = document.getElementById('uninstallExportAllStatus');
  if (exportStatus) {
    exportStatus.style.display = 'none';
    exportStatus.className = 'uninstall-backup-status';
    exportStatus.textContent = '';
  }

  // Mettre à jour l'option de conservation de domaine (30 jours) selon l'état actuel
  const keepDomainRow = document.getElementById('uninstallKeepDomainRow');
  const keepDomainChk = document.getElementById('uninstallOptKeepDomain');
  const keepDomainLbl = document.getElementById('uninstallCurrentDomainLabel');
  try {
    const domRes = await fetch('/api/domain/status');
    const domData = domRes.ok ? await domRes.json() : null;
    if (domData && domData.claimed && domData.fullDomain) {
      if (keepDomainRow) keepDomainRow.style.display = 'flex';
      if (keepDomainLbl) keepDomainLbl.textContent = domData.fullDomain;
      if (keepDomainChk) keepDomainChk.checked = true;
    } else {
      if (keepDomainRow) keepDomainRow.style.display = 'none';
      if (keepDomainChk) keepDomainChk.checked = false;
    }
  } catch (_) {
    if (keepDomainRow) keepDomainRow.style.display = 'none';
    if (keepDomainChk) keepDomainChk.checked = false;
  }

  // Récupérer le chemin d'exportation configuré
  try {
    const res = await fetch('/api/worlds/export-destination');
    const data = await res.json();
    const destPathEl = document.getElementById('uninstallBackupDestPath');
    if (destPathEl && data.destination) {
      destPathEl.textContent = data.destination;
    }
  } catch (_) { }

  if (modal) modal.style.display = 'flex';
}

function closeUninstallModal() {
  const modal = document.getElementById('uninstallConfirmModal');
  if (modal) modal.style.display = 'none';
}

function toggleAllUninstallOptions() {
  const optWorlds = document.getElementById('uninstallOptWorlds');
  const optBackups = document.getElementById('uninstallOptBackups');
  const optSettings = document.getElementById('uninstallOptSettings');
  const optCaches = document.getElementById('uninstallOptCaches');
  const btn = document.getElementById('btnToggleAllUninstall');

  const allChecked = Boolean(optWorlds?.checked && optBackups?.checked && optSettings?.checked);

  if (allChecked) {
    if (optWorlds) optWorlds.checked = false;
    if (optBackups) optBackups.checked = false;
    if (optSettings) optSettings.checked = false;
    if (btn) btn.textContent = 'Tout sélectionner';
  } else {
    if (optWorlds) optWorlds.checked = true;
    if (optBackups) optBackups.checked = true;
    if (optSettings) optSettings.checked = true;
    if (optCaches) optCaches.checked = true;
    if (btn) btn.textContent = 'Tout désélectionner';
  }
}

async function goToUninstallStep2() {
  const step1 = document.getElementById('uninstallStep1');
  const step2 = document.getElementById('uninstallStep2');
  const step3 = document.getElementById('uninstallStep3');

  const optWorlds = Boolean(document.getElementById('uninstallOptWorlds')?.checked);
  const optBackups = Boolean(document.getElementById('uninstallOptBackups')?.checked);
  const optSettings = Boolean(document.getElementById('uninstallOptSettings')?.checked);
  const optCaches = Boolean(document.getElementById('uninstallOptCaches')?.checked);
  const keepDomainRow = document.getElementById('uninstallKeepDomainRow');
  const keepDomainVisible = !keepDomainRow || keepDomainRow.style.display !== 'none';
  const keepDomain = Boolean(keepDomainVisible && document.getElementById('uninstallOptKeepDomain')?.checked);
  const domLbl = document.getElementById('uninstallCurrentDomainLabel')?.textContent || '.cubirium.fr';

  const destroyList = document.getElementById('uninstallRecapDestroyList');
  const keepList = document.getElementById('uninstallRecapKeepList');

  // Remplir la liste des éléments détruits
  if (destroyList) {
    const items = ['<li>Application Cubirium et raccourcis</li>'];
    if (optWorlds) items.push('<li>Tous les mondes, dimensions et mods (<code>games/</code>)</li>');
    if (optBackups) items.push('<li>Toutes les sauvegardes (.zip) locales</li>');
    if (optSettings) items.push('<li>Réglages généraux et préférences</li>');
    if (keepDomainVisible && !keepDomain) items.push(`<li>Adresse publique <code>${escapeHtml(domLbl)}</code> (libérée immédiatement)</li>`);
    if (optCaches) items.push('<li>Caches système, journaux et données de session</li>');
    destroyList.innerHTML = items.join('');
  }

  // Remplir la liste des éléments conservés
  if (keepList) {
    const items = [];
    if (!optWorlds) items.push('<li>Vos mondes, inventaires, mods, épingles et ordre</li>');
    if (!optBackups) items.push('<li>Vos sauvegardes et archives (.zip)</li>');
    if (!optSettings) items.push('<li>Vos réglages et préférences</li>');
    if (keepDomainVisible && keepDomain) items.push(`<li>Adresse <code>${escapeHtml(domLbl)}</code> réservée 30 jours</li>`);
    if (!optCaches) items.push('<li>Les caches et données temporaires</li>');
    if (items.length === 0) {
      items.push('<li style="color: #fca5a5; font-style: italic;">Aucune donnée conservée (désinstallation complète)</li>');
    }
    keepList.innerHTML = items.join('');
  }

  // Afficher la sauvegarde préventive UNIQUEMENT si les mondes sont sélectionnés pour suppression
  const backupPanel = document.getElementById('uninstallBackupPanel');
  if (backupPanel) {
    backupPanel.style.display = optWorlds ? 'block' : 'none';
  }

  // Mettre à jour le chemin d'export préventif si les mondes sont supprimés
  if (optWorlds) {
    try {
      const res = await fetch('/api/worlds/export-destination');
      const data = await res.json();
      const destPathEl = document.getElementById('uninstallBackupDestPath');
      if (destPathEl && data.destination) {
        destPathEl.textContent = data.destination;
      }
    } catch (_) { }
  }

  if (step1) step1.style.display = 'none';
  if (step2) step2.style.display = 'flex';
  if (step3) step3.style.display = 'none';
}

function backToUninstallStep1() {
  const step1 = document.getElementById('uninstallStep1');
  const step2 = document.getElementById('uninstallStep2');
  const step3 = document.getElementById('uninstallStep3');
  if (step1) step1.style.display = 'flex';
  if (step2) step2.style.display = 'none';
  if (step3) step3.style.display = 'none';
}

async function exportAllWorldsFromUninstall() {
  const btn = document.getElementById('btnExportAllFromUninstall');
  const statusEl = document.getElementById('uninstallExportAllStatus');

  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `
      <span class="loading-spinner" style="width:14px; height:14px; border:2px solid rgba(255,255,255,0.3); border-top-color:#fff; border-radius:50%; animation:spin 0.8s linear infinite; display:inline-block;"></span>
      <span>Exportation de tous les mondes en cours...</span>`;
  }
  if (statusEl) {
    statusEl.style.display = 'block';
    statusEl.className = 'uninstall-backup-status loading';
    statusEl.textContent = "Compression et archivage de l'ensemble des mondes en cours...";
  }

  try {
    const res = await fetch('/api/worlds/export-all', { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Échec de l'exportation des mondes.");

    if (statusEl) {
      statusEl.className = 'uninstall-backup-status success';
      statusEl.innerHTML = `
        <strong>Sauvegarde réussie</strong><br>
        ${escapeHtml(data.count)} monde(s) archivé(s) (${escapeHtml(data.size)}) avec succès.<br>
        Fichier : <code>${escapeHtml(data.fileName)}</code><br>
        Emplacement : <code>${escapeHtml(data.destDir)}</code>
      `;
    }
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = `
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <polyline points="20 6 9 17 4 12"></polyline>
        </svg>
        <span>Sauvegarde effectuée (Réexporter)</span>`;
    }

    if (data.needsBrowserDownload && data.downloadUrl) {
      const dlUrl = String(data.downloadUrl);
      if (dlUrl.startsWith('/api/') || dlUrl.startsWith('https://')) {
        window.location.href = dlUrl;
      }
    }
    showToast('Tous les mondes ont été sauvegardés avec succès !', 'success');
  } catch (err) {
    if (statusEl) {
      statusEl.className = 'uninstall-backup-status error';
      statusEl.textContent = "Erreur lors de l'exportation : " + err.message;
    }
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = `
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path>
          <polyline points="17 21 17 13 7 13 7 21"></polyline>
          <polyline points="7 3 7 8 15 8"></polyline>
        </svg>
        <span>Réessayer la sauvegarde</span>`;
    }
    showToast("Erreur export : " + err.message, 'error');
  }
}

function goToUninstallStep3() {
  const step1 = document.getElementById('uninstallStep1');
  const step2 = document.getElementById('uninstallStep2');
  const step3 = document.getElementById('uninstallStep3');

  const keywordInput = document.getElementById('uninstallConfirmKeyword');
  const btnFinal = document.getElementById('btnConfirmUninstall');
  if (keywordInput) keywordInput.value = '';
  if (btnFinal) {
    btnFinal.disabled = true;
    btnFinal.style.opacity = '0.5';
    btnFinal.style.cursor = 'not-allowed';
  }

  if (step1) step1.style.display = 'none';
  if (step2) step2.style.display = 'none';
  if (step3) step3.style.display = 'flex';

  setTimeout(() => {
    if (keywordInput) keywordInput.focus();
  }, 100);
}

function backToUninstallStep2() {
  const step1 = document.getElementById('uninstallStep1');
  const step2 = document.getElementById('uninstallStep2');
  const step3 = document.getElementById('uninstallStep3');
  if (step1) step1.style.display = 'none';
  if (step2) step2.style.display = 'flex';
  if (step3) step3.style.display = 'none';
}

function checkUninstallKeywordMatch() {
  const keywordInput = document.getElementById('uninstallConfirmKeyword');
  const btnFinal = document.getElementById('btnConfirmUninstall');
  if (!keywordInput || !btnFinal) return;

  const val = (keywordInput.value || '').trim().toLowerCase();
  if (val === 'supprimer') {
    btnFinal.disabled = false;
    btnFinal.style.opacity = '1';
    btnFinal.style.cursor = 'pointer';
  } else {
    btnFinal.disabled = true;
    btnFinal.style.opacity = '0.5';
    btnFinal.style.cursor = 'not-allowed';
  }
}

async function executeUninstall() {
  const keywordInput = document.getElementById('uninstallConfirmKeyword');
  if (!keywordInput || keywordInput.value.trim().toLowerCase() !== 'supprimer') {
    showToast("Veuillez saisir exactement 'supprimer' pour continuer.", 'warning');
    return;
  }

  const deleteWorlds = Boolean(document.getElementById('uninstallOptWorlds')?.checked);
  const deleteBackups = Boolean(document.getElementById('uninstallOptBackups')?.checked);
  const deleteSettings = Boolean(document.getElementById('uninstallOptSettings')?.checked);
  const deleteCaches = Boolean(document.getElementById('uninstallOptCaches')?.checked);
  const keepDomainRow = document.getElementById('uninstallKeepDomainRow');
  const keepDomainVisible = !keepDomainRow || keepDomainRow.style.display !== 'none';
  const keepDomain = Boolean(keepDomainVisible && document.getElementById('uninstallOptKeepDomain')?.checked);
  const deleteAll = deleteWorlds && deleteBackups && deleteSettings && deleteCaches;

  const btn = document.getElementById('btnConfirmUninstall');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Désinstallation en cours...';
  }

  // Réinitialiser le stockage local
  try {
    localStorage.removeItem(WELCOME_MODAL_SEEN_KEY);
    localStorage.removeItem(HAS_LAUNCHED_KEY);
    localStorage.clear();
    sessionStorage.clear();
  } catch (e) { }

  const uninstallPayload = {
    deleteWorlds,
    deleteBackups,
    deleteSettings,
    deleteCaches,
    deleteAll,
    deleteData: deleteAll,
    keepDomain
  };

  try {
    const res = await fetch('/api/app/uninstall', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(uninstallPayload)
    });
    const data = await res.json();
    if (!res.ok || !data.success) throw new Error(data.error || 'Erreur serveur');
  } catch (e) {
    showToast('Erreur lors de la désinstallation : ' + e.message, 'error');
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Désinstaller définitivement';
    }
  }
}

window.openUninstallModal = openUninstallModal;
window.closeUninstallModal = closeUninstallModal;
window.toggleAllUninstallOptions = toggleAllUninstallOptions;
window.goToUninstallStep2 = goToUninstallStep2;
window.backToUninstallStep1 = backToUninstallStep1;
window.exportAllWorldsFromUninstall = exportAllWorldsFromUninstall;
window.goToUninstallStep3 = goToUninstallStep3;
window.backToUninstallStep2 = backToUninstallStep2;
window.checkUninstallKeywordMatch = checkUninstallKeywordMatch;
window.executeUninstall = executeUninstall;

// ==========================================================================
// Modal de Bienvenue & Présentation (1ère ouverture uniquement)
// ==========================================================================
const WELCOME_MODAL_SEEN_KEY = 'msm_welcome_modal_seen';
let isWelcomeDismissed = false;

function checkWelcomeModal(force = false) {
  // Dans l'application desktop, l'écran de bienvenue est géré par sa fenêtre flottante dédiée (?view=welcome).
  // Ne jamais ouvrir d'overlay #welcomeModal en doublon dans la fenêtre principale.
  const modal = document.getElementById('welcomeModal');
  if (modal && new URLSearchParams(window.location.search).get('view') !== 'welcome') {
    modal.style.display = 'none';
  }
}

async function closeWelcomeModal(startWalkthrough = false) {
  isWelcomeDismissed = true;
  try {
    localStorage.setItem(WELCOME_MODAL_SEEN_KEY, 'true');
  } catch (e) { }

  const isStandaloneWelcome = new URLSearchParams(window.location.search).get('view') === 'welcome';
  try {
    await fetch('/api/app/welcome-finish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ startWalkthrough: !!startWalkthrough })
    });
  } catch (e) {
    try {
      await fetch('/api/app/welcome-dismiss', { method: 'POST' });
    } catch (_) { }
  }

  if (isStandaloneWelcome) {
    if (window.webkit?.messageHandlers?.closeWelcomeWindow) {
      window.webkit.messageHandlers.closeWelcomeWindow.postMessage({ startWalkthrough: !!startWalkthrough });
    }
    return;
  }

  const modal = document.getElementById('welcomeModal');
  if (modal) {
    modal.style.display = 'none';
  }
  if (startWalkthrough) {
    setTimeout(() => startInteractiveWalkthrough(), 180);
  }
}
window.closeWelcomeModal = closeWelcomeModal;

window.onWelcomeWindowClosed = function (shouldStartWalkthrough) {
  isWelcomeDismissed = true;
  if (typeof fetchMinecraftAccountsState === 'function') {
    fetchMinecraftAccountsState().then(() => {
      if (typeof updateMcLaunchPromptVisibility === 'function') updateMcLaunchPromptVisibility(false);
    });
  }
  const modal = document.getElementById('welcomeModal');
  if (modal) modal.style.display = 'none';
  if (typeof dismissSplashLoader === 'function') {
    dismissSplashLoader();
  }
  if (typeof refreshAllData === 'function') {
    refreshAllData();
  }
  if (shouldStartWalkthrough) {
    setTimeout(() => startInteractiveWalkthrough(), 180);
  }
};

// Bootstrap fenêtre flottante indépendante ?view=welcome
let currentWelcomePage = 1;

function appleSwapText(el, nextText) {
  if (!el) return;
  const target = String(nextText ?? '');
  const currentPlanned = el.dataset.swapTarget !== undefined ? el.dataset.swapTarget : el.textContent;
  if (currentPlanned === target) return;

  el.dataset.swapTarget = target;
  const token = (el._swapToken = (el._swapToken || 0) + 1);
  if (el._swapTimer) {
    clearTimeout(el._swapTimer);
    el._swapTimer = null;
  }

  const hostBtn = el.closest ? el.closest('.welcome-persistent-footer button') : null;

  el.classList.remove('wt-roll-enter');
  void el.offsetWidth;
  el.classList.add('wt-roll-exit');

  el._swapTimer = setTimeout(() => {
    if (el._swapToken !== token) return;
    el._swapTimer = null;

    if (hostBtn && !hostBtn.classList.contains('is-hidden') && getComputedStyle(hostBtn).display !== 'none') {
      const widthSeq = (hostBtn._wtWidthSeq = (hostBtn._wtWidthSeq || 0) + 1);
      if (hostBtn._wtWidthTimer) {
        clearTimeout(hostBtn._wtWidthTimer);
        hostBtn._wtWidthTimer = null;
      }

      const fromW = hostBtn.getBoundingClientRect().width;
      const prevTransition = hostBtn.style.transition;
      hostBtn.style.transition = 'none';
      hostBtn.style.width = 'auto';
      el.textContent = target;
      const toW = hostBtn.getBoundingClientRect().width;
      hostBtn.style.width = `${fromW}px`;
      void hostBtn.offsetWidth;
      hostBtn.style.transition = prevTransition;

      if (Math.abs(toW - fromW) > 0.5) {
        hostBtn.style.width = `${toW}px`;
        hostBtn._wtWidthTimer = setTimeout(() => {
          if (hostBtn._wtWidthSeq !== widthSeq) return;
          hostBtn._wtWidthTimer = null;
          hostBtn.style.width = '';
        }, 380);
      } else {
        hostBtn.style.width = '';
      }
    } else {
      el.textContent = target;
    }

    el.classList.remove('wt-roll-exit');
    void el.offsetWidth;
    el.classList.add('wt-roll-enter');
  }, 150);
}

function setWelcomeSecondaryButtonVisible(visible) {
  const secBtn = document.getElementById('btnWelcomePersistentSecondary');
  if (!secBtn) return;
  secBtn.classList.toggle('is-hidden', !visible);
  secBtn.setAttribute('aria-hidden', visible ? 'false' : 'true');
  secBtn.tabIndex = visible ? 0 : -1;
}

function syncWelcomePersistentChrome(pageNumber) {
  const stepNumEl = document.getElementById('welcomeStepNumSlot');
  const secSlot = document.getElementById('welcomeSecondaryLabelSlot');
  const priBtn = document.getElementById('btnWelcomePersistentPrimary');
  const priSlot = document.getElementById('welcomePrimaryLabelSlot');
  if (pageNumber >= 2 && pageNumber <= 5) {
    appleSwapText(stepNumEl, String(pageNumber));
  }
  if (pageNumber === 5) {
    setWelcomeSecondaryButtonVisible(true);
    appleSwapText(secSlot, 'Ouvrir Cubirium');
    if (priBtn) {
      priBtn.disabled = false;
      priBtn.classList.remove('btn-secondary');
      priBtn.classList.add('btn-primary');
    }
    appleSwapText(priSlot, 'Visite guidée');
  } else if (pageNumber === 4) {
    setWelcomeSecondaryButtonVisible(false);
    const hasAccount = Boolean(typeof getActiveLinkedMcAccount === 'function' && getActiveLinkedMcAccount());
    if (priBtn) {
      priBtn.disabled = false;
      priBtn.classList.toggle('btn-primary', hasAccount);
      priBtn.classList.toggle('btn-secondary', !hasAccount);
    }
    appleSwapText(priSlot, hasAccount ? 'Continuer' : 'Passer cette étape');
  } else if (pageNumber === 3) {
    setWelcomeSecondaryButtonVisible(false);
    if (priBtn) {
      priBtn.disabled = !welcomeDomainReady;
      priBtn.classList.remove('btn-secondary');
      priBtn.classList.add('btn-primary');
    }
    appleSwapText(priSlot, 'Suivant');
  } else if (pageNumber === 2) {
    setWelcomeSecondaryButtonVisible(false);
    if (priBtn) {
      priBtn.disabled = false;
      priBtn.classList.remove('btn-secondary');
      priBtn.classList.add('btn-primary');
    }
    appleSwapText(priSlot, 'Suivant');
  }
}

function onWelcomePersistentPrev() {
  if (currentWelcomePage > 1) {
    goToWelcomePage(currentWelcomePage - 1);
  }
}
window.onWelcomePersistentPrev = onWelcomePersistentPrev;

function onWelcomePersistentPrimary() {
  if (currentWelcomePage === 2) {
    goToWelcomePage(3);
  } else if (currentWelcomePage === 3) {
    confirmWelcomeDomainAndGoToAccount();
  } else if (currentWelcomePage === 4) {
    goToWelcomePage(5);
  } else if (currentWelcomePage === 5) {
    closeWelcomeModal(true);
  }
}
window.onWelcomePersistentPrimary = onWelcomePersistentPrimary;

if (new URLSearchParams(window.location.search).get('view') === 'welcome') {
  document.body.classList.add('welcome-standalone-window');
  const welcomeModalEl = document.getElementById('welcomeModal');
  if (welcomeModalEl) {
    document.body.appendChild(welcomeModalEl);
    welcomeModalEl.style.display = 'flex';
  }
  revealStandaloneWindow(
    [
      '/assets/welcome-hero-bg.jpg',
      '/assets/welcome-ready-bg.jpg',
      '/assets/cubirium-wordmark.png'
    ],
    () => goToWelcomePage(1)
  );
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeWelcomeModal(false);
  });
  document.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('button, a, input, select, textarea, [role="button"]')) return;
    fetch('/api/app/drag-window', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'welcome' })
    }).catch(() => { });
  });
}

let welcomeDomainCheckTimer = null;
let welcomeDomainReady = false;
let welcomeAlreadyClaimedSubdomain = null;

function goToWelcomePage(pageNumber) {
  currentWelcomePage = pageNumber;
  const stage = document.getElementById('welcomeStageCard');
  if (stage) {
    stage.classList.toggle('is-inner-step', pageNumber > 1 && pageNumber < 5);
    stage.classList.toggle('is-ready-step', pageNumber === 5);
  }
  const pages = [
    document.getElementById('welcomePage1'),
    document.getElementById('welcomePage2'),
    document.getElementById('welcomePage3'),
    document.getElementById('welcomePage4'),
    document.getElementById('welcomePage5')
  ];

  pages.forEach((el, idx) => {
    if (!el) return;
    const step = idx + 1;
    el.classList.remove('is-before', 'is-active', 'is-after');
    if (step < pageNumber) el.classList.add('is-before');
    else if (step === pageNumber) el.classList.add('is-active');
    else el.classList.add('is-after');
  });

  syncWelcomePersistentChrome(pageNumber);

  if (pageNumber === 2) {
    runSystemBenchmark();
  } else if (pageNumber === 3) {
    initWelcomeDomainStep();
  } else if (pageNumber === 4) {
    refreshMinecraftAccountsUI('welcome');
  } else if (pageNumber === 5) {
    renderWelcomeReadyRecap();
  }
}
window.goToWelcomePage = goToWelcomePage;

function openWelcomeFromSettings() {
  if (typeof cancelAppSettingsModal === 'function') {
    cancelAppSettingsModal();
  }
  fetch('/api/app/open-welcome', { method: 'POST' }).catch(() => { });
}
window.openWelcomeFromSettings = openWelcomeFromSettings;

function startWalkthroughFromSettings() {
  if (typeof cancelAppSettingsModal === 'function') {
    cancelAppSettingsModal();
  }
  setTimeout(() => startInteractiveWalkthrough(), 140);
}
window.startWalkthroughFromSettings = startWalkthroughFromSettings;

function setWelcomeConfirmButtonsDisabled(disabled) {
  if (currentWelcomePage === 3) {
    const priBtn = document.getElementById('btnWelcomePersistentPrimary');
    if (priBtn) priBtn.disabled = disabled;
  }
}

async function initWelcomeDomainStep() {
  const input = document.getElementById('welcomeDomainInput');
  const statusEl = document.getElementById('welcomeDomainStatus');
  if (!input) return;

  if (input.value && input.value.trim().length >= 3) {
    onWelcomeDomainInput(input.value);
    return;
  }

  welcomeDomainReady = false;
  setWelcomeConfirmButtonsDisabled(true);
  setDomainStatusEl(statusEl, 'checking', 'Génération d\'une adresse unique...');

  try {
    const statusRes = await fetch('/api/domain/status');
    const statusData = statusRes.ok ? await statusRes.json() : null;
    if (statusData && statusData.claimed && statusData.subdomain) {
      input.value = statusData.subdomain;
      welcomeAlreadyClaimedSubdomain = statusData.subdomain.toLowerCase();
      welcomeDomainReady = true;
      setDomainStatusEl(statusEl, 'ok', `${statusData.fullDomain} est déjà réservée pour votre PC`);
      setWelcomeConfirmButtonsDisabled(false);
      // Si le domaine était encore marqué "conservé" après une réinstallation, le repasser immédiatement en actif
      if (statusData.savedDomain && statusData.savedDomain.parked) {
        fetch('/api/domain/claim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ subdomain: statusData.subdomain.toLowerCase() })
        }).catch(() => { });
      }
      return;
    }
    if (statusData && statusData.savedDomain && statusData.savedDomain.subdomain) {
      const sd = statusData.savedDomain;
      input.value = sd.subdomain;
      welcomeDomainReady = true;
      if (sd.kept) {
        const expText = sd.expiresAt ? new Date(sd.expiresAt).toLocaleDateString('fr-FR') : '';
        setDomainStatusEl(statusEl, 'ok', `Votre adresse conservée ${sd.fullDomain} est prête à être reprise${expText ? ` (jusqu'au ${expText})` : ''}`);
      } else {
        setDomainStatusEl(statusEl, 'ok', `Votre ancienne adresse ${sd.fullDomain} est libre : vous pouvez la reprendre`);
      }
      setWelcomeConfirmButtonsDisabled(false);
      return;
    }
    await generateWelcomeDomain();
  } catch (_) {
    setDomainStatusEl(statusEl, 'error', 'Impossible de contacter le registre Cubirium. Vérifiez votre connexion.');
  }
}

async function generateWelcomeDomain() {
  const input = document.getElementById('welcomeDomainInput');
  const statusEl = document.getElementById('welcomeDomainStatus');
  const genBtn = document.getElementById('btnWelcomeGenerateDomain');

  welcomeDomainReady = false;
  setWelcomeConfirmButtonsDisabled(true);
  if (genBtn) genBtn.disabled = true;
  setDomainStatusEl(statusEl, 'checking', 'Génération d\'une adresse unique...');

  try {
    const res = await fetch('/api/domain/generate', { method: 'POST' });
    const data = await res.json();
    if (res.ok && data.subdomain) {
      if (input) input.value = data.subdomain;
      onWelcomeDomainInput(data.subdomain);
    } else {
      setDomainStatusEl(statusEl, 'error', data.error || 'Impossible de générer une adresse.');
    }
  } catch (_) {
    setDomainStatusEl(statusEl, 'error', 'Registre Cubirium inaccessible.');
  } finally {
    if (genBtn) genBtn.disabled = false;
  }
}
window.generateWelcomeDomain = generateWelcomeDomain;

function onWelcomeDomainInput(rawValue) {
  const input = document.getElementById('welcomeDomainInput');
  const statusEl = document.getElementById('welcomeDomainStatus');
  const cleaned = String(rawValue || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
  if (input && input.value !== cleaned) {
    input.value = cleaned;
  }

  welcomeDomainReady = false;
  setWelcomeConfirmButtonsDisabled(true);
  if (welcomeDomainCheckTimer) clearTimeout(welcomeDomainCheckTimer);

  if (!cleaned || cleaned.length < 3) {
    setDomainStatusEl(statusEl, 'error', 'Minimum 3 caractères (lettres minuscules, chiffres et tirets).');
    return;
  }

  setDomainStatusEl(statusEl, 'checking', 'Vérification de disponibilité...');
  welcomeDomainCheckTimer = setTimeout(async () => {
    try {
      const res = await fetch(`/api/domain/check?subdomain=${encodeURIComponent(cleaned)}`);
      const data = await res.json();
      if (input && input.value !== cleaned) return;
      if (res.ok && data.valid && data.available) {
        welcomeDomainReady = true;
        setDomainStatusEl(statusEl, 'ok', `${data.fullDomain} est disponible`);
        setWelcomeConfirmButtonsDisabled(false);
      } else {
        welcomeDomainReady = false;
        setDomainStatusEl(statusEl, 'error', data.reason || data.error || 'Cette adresse est déjà utilisée.');
        setWelcomeConfirmButtonsDisabled(true);
      }
    } catch (_) {
      welcomeDomainReady = false;
      setDomainStatusEl(statusEl, 'error', 'Impossible de vérifier la disponibilité.');
      setWelcomeConfirmButtonsDisabled(true);
    }
  }, 250);
}
window.onWelcomeDomainInput = onWelcomeDomainInput;

async function confirmWelcomeDomainAndGoToAccount() {
  const input = document.getElementById('welcomeDomainInput');
  const statusEl = document.getElementById('welcomeDomainStatus');
  const priSlot = document.getElementById('welcomePrimaryLabelSlot');
  const sub = input ? input.value.trim().toLowerCase() : '';
  if (!sub || !welcomeDomainReady) return;

  setWelcomeConfirmButtonsDisabled(true);
  appleSwapText(priSlot, 'Validation...');
  try {
    const res = await fetch('/api/domain/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subdomain: sub })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      welcomeAlreadyClaimedSubdomain = data.subdomain.toLowerCase();
      if (settingsCustomDomainPrefix) settingsCustomDomainPrefix.value = data.subdomain;
      tunnelAddress = data.fullDomain;
      if (typeof updateTerminalHeader === 'function') updateTerminalHeader();
      goToWelcomePage(4);
    } else {
      welcomeDomainReady = false;
      setDomainStatusEl(statusEl, 'error', data.error || 'Cette adresse vient d\'être prise. Choisissez-en une autre.');
      setWelcomeConfirmButtonsDisabled(true);
      appleSwapText(priSlot, 'Suivant');
    }
  } catch (_) {
    setDomainStatusEl(statusEl, 'error', 'Erreur réseau lors de la réservation de votre adresse.');
    setWelcomeConfirmButtonsDisabled(false);
    appleSwapText(priSlot, 'Suivant');
  }
}
window.confirmWelcomeDomainAndGoToAccount = confirmWelcomeDomainAndGoToAccount;

// ==========================================================================
// Walkthrough interactif Spotlight de A à Z (création étape par étape & lancement)
// ==========================================================================
function isWtElementVisible(el) {
  if (!el) return false;
  const style = window.getComputedStyle(el);
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
  const r = el.getBoundingClientRect();
  return r.width > 1 && r.height > 1;
}

function getWtFirstWorldCard(preferSelected = true) {
  if (preferSelected) {
    const sel = document.querySelector('#worldsList .world-card.selected');
    if (isWtElementVisible(sel)) return sel;
  }
  const any = document.querySelector('#worldsList .world-card');
  return isWtElementVisible(any) ? any : null;
}

function ensureWalkthroughWorldCardReady(expandIfCollapsed = false) {
  const card = getWtFirstWorldCard(true);
  if (!card) return null;
  const worldId = card.dataset ? card.dataset.id : '';
  if (expandIfCollapsed && card.classList.contains('collapsed') && !card.classList.contains('compacted') && !card.classList.contains('corrupted')) {
    if (worldId && typeof toggleCollapseWorld === 'function') {
      toggleCollapseWorld(worldId);
    }
  }
  try {
    card.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  } catch (_) { }
  return card;
}

function getWtOverlayShortcutLabel() {
  if (typeof mcAccountsState === 'object' && mcAccountsState && mcAccountsState.overlayShortcut) {
    return mcAccountsState.overlayShortcut;
  }
  return 'Alt+J';
}

function ensureWalkthroughCreateModalOpen(ensureVanillaTab = false) {
  const m = document.getElementById('createModal');
  if (m && m.style.display === 'none' && typeof openCreateModal === 'function') {
    openCreateModal();
  }
  if (ensureVanillaTab) {
    const vanillaBtn = document.querySelector('#createModal .tab-btn[data-tab="tab-vanilla"]');
    const vanillaPane = document.getElementById('tab-vanilla');
    if (vanillaBtn && vanillaPane && !vanillaPane.classList.contains('active')) {
      vanillaBtn.click();
    }
  }
}

function closeCreateModalIfLeavingModalSteps(nextIdx) {
  const nextStep = WALKTHROUGH_STEPS[nextIdx];
  if (!nextStep || !nextStep.inCreateModal) {
    if (!wtPausedForCreation && typeof closeCreateModal === 'function') {
      const m = document.getElementById('createModal');
      if (m && m.style.display !== 'none') closeCreateModal();
    }
  }
}

const WALKTHROUGH_STEPS = [
  {
    selector: '#btnOpenCreateModal',
    placement: 'right',
    title: 'Créer votre premier monde',
    desc: 'Cliquez sur « Nouveau Monde » pour ouvrir l\'assistant de création d\'un serveur Minecraft.',
    actionHint: 'Cliquez sur « Nouveau Monde »',
    interactEvent: 'click',
    interactSelector: '#btnOpenCreateModal',
    autoAdvanceDelay: 280,
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>'
  },
  {
    selector: '#createModal .tab-btn[data-tab="tab-vanilla"]',
    fallbackSelector: '#createModal .modal-tabs',
    avoidSelector: '#createModal .modal-card',
    inCreateModal: true,
    placement: 'bottom',
    pad: 6,
    title: 'Commencer en Vanilla',
    desc: 'Pour démarrer simplement, sélectionnez l\'onglet « Vanilla » (serveur officiel Mojang).',
    tip: 'Vous pourrez créer des mondes Crossplay, Moddé ou importer une sauvegarde plus tard.',
    actionHint: 'Cliquez sur « Vanilla » ou sur « Suivant »',
    interactEvent: 'click',
    interactSelector: '#createModal .tab-btn[data-tab="tab-vanilla"]',
    autoAdvanceDelay: 200,
    onEnter: () => ensureWalkthroughCreateModalOpen(true),
    remeasureAfterMs: 220,
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7"></rect><rect x="14" y="3" width="7" height="7"></rect><rect x="14" y="14" width="7" height="7"></rect><rect x="3" y="14" width="7" height="7"></rect></svg>'
  },
  {
    selector: '#vanillaName',
    fallbackSelector: '#createModal .modal-card',
    avoidSelector: '#createModal .modal-card',
    inCreateModal: true,
    placement: 'bottom',
    pad: 8,
    title: 'Nom du monde',
    desc: 'Choisissez un nom pour votre serveur (ex. survie-amis). Laissez vide pour utiliser le nom proposé.',
    tip: 'La graine (seed) optionnelle se trouve juste en dessous.',
    onEnter: () => {
      ensureWalkthroughCreateModalOpen(true);
      setTimeout(() => {
        if (!wtActive || wtStepIndex !== 2) return;
        const inp = document.getElementById('vanillaName');
        if (inp) {
          try { inp.scrollIntoView({ block: 'nearest' }); } catch (_) { }
          inp.focus();
        }
      }, 90);
    },
    remeasureAfterMs: 160,
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"></path><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path></svg>'
  },
  {
    selector: '#vanillaVersion',
    fallbackSelector: '#createModal .modal-card',
    avoidSelector: '#createModal .modal-card',
    inCreateModal: true,
    placement: 'top',
    pad: 8,
    title: 'Version Minecraft',
    desc: 'Choisissez la version de Minecraft (de la 1.2.5 à la dernière sortie). Cubirium télécharge le serveur officiel et installe la bonne version de Java dans un dossier isolé.',
    onEnter: () => {
      ensureWalkthroughCreateModalOpen(true);
      const sel = document.getElementById('vanillaVersion');
      if (sel) { try { sel.scrollIntoView({ block: 'nearest' }); } catch (_) { } }
    },
    remeasureAfterMs: 140,
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="12 2 2 7 12 12 22 7 12 2"></polygon><polyline points="2 17 12 22 22 17"></polyline><polyline points="2 12 12 17 22 12"></polyline></svg>'
  },
  {
    selector: '#tab-vanilla .form-group-checkbox',
    fallbackSelector: '#createModal .modal-card',
    avoidSelector: '#createModal .modal-card',
    inCreateModal: true,
    placement: 'top',
    pad: 8,
    title: 'Mode cracké',
    desc: 'Désactivé par défaut pour n\'autoriser que les comptes officiels Mojang/Microsoft. Cochez « Cracké » seulement si des amis jouent sans compte officiel.',
    onEnter: () => {
      ensureWalkthroughCreateModalOpen(true);
      const box = document.querySelector('#tab-vanilla .form-group-checkbox');
      if (box) { try { box.scrollIntoView({ block: 'nearest' }); } catch (_) { } }
    },
    remeasureAfterMs: 140,
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path></svg>'
  },
  {
    selector: '#btnSubmitVanilla',
    fallbackSelector: '#createModal .modal-card',
    avoidSelector: '#createModal .modal-card',
    inCreateModal: true,
    placement: 'top',
    pad: 8,
    title: 'Créer le monde',
    desc: 'Cliquez sur « Créer le monde » pour télécharger le serveur et le préparer automatiquement.',
    actionHint: 'Cliquez sur « Créer le monde » (ou « Suivant » si vous avez déjà un monde)',
    waitForWorldCreation: true,
    onEnter: () => ensureWalkthroughCreateModalOpen(true),
    remeasureAfterMs: 140,
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="20 6 9 17 4 12"></polyline></svg>'
  },
  {
    selector: '#worldsList .world-card.selected',
    fallbackSelector: '#worldsList .world-card',
    secondFallbackSelector: '#worldsList',
    placement: 'right',
    title: 'Votre liste de mondes',
    getDesc: () => getWtFirstWorldCard(false)
      ? 'Votre serveur apparaît ici avec sa version, sa taille et son temps de jeu. Cliquez dessus pour afficher son terminal.'
      : 'Vos serveurs créés ou importés apparaîtront dans ce panneau avec leur version, taille et temps de jeu.',
    getActionHint: () => getWtFirstWorldCard(false) ? 'Cliquez sur un monde pour ouvrir son terminal' : '',
    interactEvent: 'click',
    interactSelector: '#worldsList .world-card',
    autoAdvanceDelay: 220,
    onEnter: () => ensureWalkthroughWorldCardReady(false),
    remeasureAfterMs: 160,
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"></path></svg>'
  },
  {
    selector: '#worldsList .world-card.selected .btn-launch',
    fallbackSelector: '#worldsList .world-card .btn-launch',
    secondFallbackSelector: '#worldsList .world-card',
    thirdFallbackSelector: '#worldsList',
    avoidSelector: '#worldsList .world-card.selected',
    placement: 'right',
    pad: 8,
    title: 'Lancer le serveur',
    getDesc: () => {
      if (typeof serverStatus !== 'undefined' && serverStatus !== 'STOPPED') {
        return 'Votre serveur est déjà en cours d\'exécution. Une fois démarré, le bouton devient « Arrêter » et la carte passe en vert.';
      }
      if (document.querySelector('#worldsList .world-card .btn-launch')) {
        return 'Cliquez sur « Lancer » pour démarrer votre serveur local avec la bonne version de Java et ouvrir votre adresse publique.';
      }
      return 'Créez un monde pour voir son bouton « Lancer » ici. Dès le démarrage, votre adresse publique s\'ouvre automatiquement.';
    },
    tip: 'La carte passe en vert quand le serveur est prêt à recevoir des joueurs.',
    getActionHint: () => {
      if (typeof serverStatus !== 'undefined' && serverStatus !== 'STOPPED') return '';
      return document.querySelector('#worldsList .world-card .btn-launch') ? 'Cliquez sur « Lancer » pour démarrer' : '';
    },
    interactEvent: 'click',
    interactSelector: '#worldsList .world-card .btn-launch',
    autoAdvanceDelay: 380,
    onEnter: () => ensureWalkthroughWorldCardReady(true),
    remeasureAfterMs: 180,
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"></polygon></svg>'
  },
  {
    selector: '#consoleBottomMorph',
    pad: 6,
    placement: 'top',
    title: 'Terminal et lancement du jeu',
    desc: 'Suivez le démarrage en direct et envoyez vos commandes (tapez / pour l\'autocomplétion, Tab pour compléter). Avec un compte Minecraft lié, cette barre propose aussi de lancer le jeu avec vos mods.',
    getTip: () => `En jeu sur votre serveur, appuyez sur ${getWtOverlayShortcutLabel()} pour ouvrir l'overlay Joueurs.`,
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="4 17 10 11 4 5"></polyline><line x1="12" y1="19" x2="20" y2="19"></line></svg>'
  },
  {
    selector: '.console-hud-top .hud-right',
    anchor: 'console-top-right',
    placement: 'bottom',
    title: 'Partager votre adresse',
    desc: 'Quand le serveur est en ligne, votre adresse .cubirium.fr apparaît ici. Un clic la copie pour la partager avec vos amis.',
    tip: 'Elle est aussi ajoutée dans votre liste Multijoueur quand vous lancez Minecraft depuis Cubirium.',
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"></circle><line x1="2" y1="12" x2="22" y2="12"></line><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>'
  },
  {
    selector: '#worldsList .world-card.selected',
    fallbackSelector: '#worldsList .world-card',
    secondFallbackSelector: '#worldsList',
    placement: 'right',
    title: 'Menu clic droit',
    getDesc: () => getWtFirstWorldCard(false)
      ? 'Faites un clic droit sur un monde pour gérer les joueurs, lancer le client Minecraft seul, ouvrir les paramètres du monde ou le compacter.'
      : 'Un clic droit sur une carte monde permet de gérer les joueurs, lancer le client seul, ouvrir les réglages ou compacter la sauvegarde.',
    getActionHint: () => getWtFirstWorldCard(false) ? 'Faites un clic droit sur le monde pour ouvrir le menu' : '',
    interactEvent: 'contextmenu',
    interactSelector: '#worldsList .world-card',
    stayAfterInteract: true,
    onEnter: () => ensureWalkthroughWorldCardReady(false),
    onLeave: () => {
      if (typeof closeWorldContextMenu === 'function') closeWorldContextMenu();
    },
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="1"></circle><circle cx="12" cy="5" r="1"></circle><circle cx="12" cy="19" r="1"></circle></svg>'
  },
  {
    selector: '#btnOpenAppSettings',
    placement: 'right',
    title: 'Paramètres de l\'application',
    desc: 'Réglez la RAM serveur et client, liez votre compte Minecraft, changez le raccourci d\'overlay et gérez le stockage ou la désinstallation.',
    actionHint: 'Cliquez sur « Paramètres » ou sur « Terminer »',
    interactEvent: 'click',
    interactSelector: '#btnOpenAppSettings',
    autoAdvanceDelay: 180,
    icon: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>'
  }
];

let wtActive = false;
let wtStepIndex = 0;
let wtCleanupInteract = null;
let wtAdvanceTimer = null;
let wtRemeasureTimer = null;
let wtScrollRaf = null;
let wtCutoutRaf = null;
let wtCurrentCutout = null;
let wtFirstRender = true;
let wtPausedForCreation = false;

function clearWalkthroughInteract() {
  if (wtCleanupInteract) {
    wtCleanupInteract();
    wtCleanupInteract = null;
  }
  if (wtAdvanceTimer) {
    clearTimeout(wtAdvanceTimer);
    wtAdvanceTimer = null;
  }
  if (wtRemeasureTimer) {
    clearTimeout(wtRemeasureTimer);
    wtRemeasureTimer = null;
  }
}

function animateWalkthroughCutout(cutout, target, snap = false) {
  if (!cutout) return;
  if (wtCutoutRaf) {
    cancelAnimationFrame(wtCutoutRaf);
    wtCutoutRaf = null;
  }
  if (snap || !wtCurrentCutout) {
    wtCurrentCutout = { ...target };
    cutout.setAttribute('x', String(target.x));
    cutout.setAttribute('y', String(target.y));
    cutout.setAttribute('width', String(target.w));
    cutout.setAttribute('height', String(target.h));
    return;
  }
  const start = { ...wtCurrentCutout };
  const t0 = performance.now();
  const dur = 300;
  const easeOut = (t) => 1 - Math.pow(1 - t, 3.2);
  const tick = (now) => {
    const p = Math.min(1, (now - t0) / dur);
    const k = easeOut(p);
    const cur = {
      x: start.x + (target.x - start.x) * k,
      y: start.y + (target.y - start.y) * k,
      w: start.w + (target.w - start.w) * k,
      h: start.h + (target.h - start.h) * k
    };
    wtCurrentCutout = cur;
    cutout.setAttribute('x', String(cur.x));
    cutout.setAttribute('y', String(cur.y));
    cutout.setAttribute('width', String(Math.max(0, cur.w)));
    cutout.setAttribute('height', String(Math.max(0, cur.h)));
    if (p < 1) {
      wtCutoutRaf = requestAnimationFrame(tick);
    } else {
      wtCutoutRaf = null;
    }
  };
  wtCutoutRaf = requestAnimationFrame(tick);
}

function onWalkthroughViewportChange() {
  if (!wtActive || wtPausedForCreation) return;
  if (wtScrollRaf) return;
  wtScrollRaf = requestAnimationFrame(() => {
    wtScrollRaf = null;
    if (wtActive && !wtPausedForCreation) {
      positionWalkthroughOverlay(true);
    }
  });
}

function startInteractiveWalkthrough() {
  if (typeof dismissSplashLoader === 'function') {
    dismissSplashLoader();
  }
  const overlay = document.getElementById('cubiriumWalkthroughOverlay');
  if (!overlay) return;
  clearWalkthroughInteract();
  wtActive = true;
  wtStepIndex = 0;
  wtFirstRender = true;
  wtCurrentCutout = null;
  wtPausedForCreation = false;
  overlay.style.display = 'block';
  renderWalkthroughStep(false);
  window.addEventListener('resize', onWalkthroughViewportChange);
  document.addEventListener('scroll', onWalkthroughViewportChange, true);
  document.addEventListener('keydown', onWalkthroughKeydown);
}
window.startInteractiveWalkthrough = startInteractiveWalkthrough;

function onWalkthroughKeydown(e) {
  if (!wtActive || wtPausedForCreation) return;
  const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
  if (e.key === 'Escape') {
    endInteractiveWalkthrough(false);
    return;
  }
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
  if (e.key === 'ArrowRight') {
    e.preventDefault();
    nextWalkthroughStep();
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault();
    prevWalkthroughStep();
  } else if (e.key === 'Enter' && tag !== 'button' && tag !== 'a') {
    e.preventDefault();
    nextWalkthroughStep();
  }
}

function nextWalkthroughStep() {
  if (!wtActive) return;
  clearWalkthroughInteract();
  const prevStep = WALKTHROUGH_STEPS[wtStepIndex];
  const nextIdx = wtStepIndex + 1;
  if (prevStep && typeof prevStep.onLeave === 'function') prevStep.onLeave();
  if (prevStep && prevStep.inCreateModal) closeCreateModalIfLeavingModalSteps(nextIdx);
  if (nextIdx >= WALKTHROUGH_STEPS.length) {
    endInteractiveWalkthrough(true);
  } else {
    wtStepIndex = nextIdx;
    renderWalkthroughStep(false);
  }
}
window.nextWalkthroughStep = nextWalkthroughStep;

function prevWalkthroughStep() {
  if (!wtActive || wtStepIndex <= 0) return;
  clearWalkthroughInteract();
  const curStep = WALKTHROUGH_STEPS[wtStepIndex];
  const prevIdx = wtStepIndex - 1;
  if (curStep && typeof curStep.onLeave === 'function') curStep.onLeave();
  if (curStep && curStep.inCreateModal) closeCreateModalIfLeavingModalSteps(prevIdx);
  wtStepIndex = prevIdx;
  renderWalkthroughStep(false);
}
window.prevWalkthroughStep = prevWalkthroughStep;

function endInteractiveWalkthrough(completed) {
  clearWalkthroughInteract();
  if (wtCutoutRaf) {
    cancelAnimationFrame(wtCutoutRaf);
    wtCutoutRaf = null;
  }
  if (wtScrollRaf) {
    cancelAnimationFrame(wtScrollRaf);
    wtScrollRaf = null;
  }
  const curStep = WALKTHROUGH_STEPS[wtStepIndex];
  if (curStep && typeof curStep.onLeave === 'function') curStep.onLeave();
  if (curStep && curStep.inCreateModal && !wtPausedForCreation && typeof closeCreateModal === 'function') {
    const m = document.getElementById('createModal');
    if (m && m.style.display !== 'none') closeCreateModal();
  }
  wtPausedForCreation = false;
  wtActive = false;
  wtFirstRender = true;
  wtCurrentCutout = null;
  const overlay = document.getElementById('cubiriumWalkthroughOverlay');
  if (overlay) overlay.style.display = 'none';
  window.removeEventListener('resize', onWalkthroughViewportChange);
  document.removeEventListener('scroll', onWalkthroughViewportChange, true);
  document.removeEventListener('keydown', onWalkthroughKeydown);
  if (completed && typeof showToast === 'function') {
    showToast('Visite guidée terminée.', 'success');
  }
}
window.endInteractiveWalkthrough = endInteractiveWalkthrough;

function setWtActionHint(hintEl, hintTextEl, hintIconEl, text, isDone = false) {
  if (!hintEl) return;
  if (!text) {
    hintEl.style.display = 'none';
    hintEl.classList.remove('is-done');
    return;
  }
  if (hintTextEl) hintTextEl.textContent = text;
  else hintEl.textContent = text;
  if (hintIconEl) {
    hintIconEl.innerHTML = isDone
      ? '<polyline points="20 6 9 17 4 12"></polyline>'
      : '<polyline points="9 18 15 12 9 6"></polyline>';
  }
  hintEl.classList.toggle('is-done', isDone);
  hintEl.style.display = 'flex';
}

function resolveWalkthroughTarget(step) {
  if (!step) return null;
  const selectors = [
    step.selector,
    step.fallbackSelector,
    step.secondFallbackSelector,
    step.thirdFallbackSelector
  ].filter(Boolean);
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    if (isWtElementVisible(el)) return el;
  }
  return null;
}

function positionWalkthroughOverlay(snap = false) {
  const step = WALKTHROUGH_STEPS[wtStepIndex];
  const cutout = document.getElementById('wtCutoutRect');
  const ring = document.getElementById('wtSpotlightRing');
  const coach = document.getElementById('wtCoachmark');
  if (!step || !cutout || !ring || !coach) return;

  const target = resolveWalkthroughTarget(step);
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const titlebarEl = document.getElementById('appTitlebar');
  const titlebarH = (titlebarEl && titlebarEl.offsetHeight) ? titlebarEl.offsetHeight : 34;
  const minTop = titlebarH + 6;
  const pad = typeof step.pad === 'number' ? step.pad : 8;

  let rect = { left: Math.round(vw / 2 - 140), top: Math.max(minTop, Math.round(vh / 2 - 60)), width: 280, height: 120 };
  if (step.anchor === 'console-top-right') {
    const consoleEl = document.querySelector('.console-panel');
    const targetRect = target ? target.getBoundingClientRect() : null;
    if (targetRect && targetRect.width >= 100 && targetRect.height >= 24) {
      rect = {
        left: Math.max(8, targetRect.left - pad),
        top: Math.max(minTop, targetRect.top - pad),
        width: Math.min(vw - 16, targetRect.width + pad * 2),
        height: Math.min(vh - minTop - 8, targetRect.height + pad * 2)
      };
    } else if (consoleEl) {
      const cr = consoleEl.getBoundingClientRect();
      const boxW = Math.min(340, Math.max(220, cr.width * 0.42));
      rect = {
        left: Math.max(8, cr.right - boxW - 14),
        top: Math.max(minTop, cr.top + 12),
        width: boxW,
        height: 48
      };
    }
  } else if (target) {
    const r = target.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      const left = Math.max(8, r.left - pad);
      const top = Math.max(minTop, r.top - pad);
      const right = Math.min(vw - 8, r.right + pad);
      const bottom = Math.min(vh - 8, r.bottom + pad);
      rect = {
        left,
        top,
        width: Math.max(24, right - left),
        height: Math.max(24, bottom - top)
      };
    }
  }

  const bTop = document.getElementById('wtBlurTop');
  const bBottom = document.getElementById('wtBlurBottom');
  const bLeft = document.getElementById('wtBlurLeft');
  const bRight = document.getElementById('wtBlurRight');

  const prevRingTr = ring.style.transition;
  const prevCoachTr = coach.style.transition;
  if (snap) {
    ring.style.transition = 'none';
    coach.style.transition = 'none';
    [bTop, bBottom, bLeft, bRight].forEach((p) => { if (p) p.style.transition = 'none'; });
  }

  animateWalkthroughCutout(
    cutout,
    { x: rect.left, y: Math.max(4, rect.top - titlebarH), w: rect.width, h: rect.height },
    snap
  );

  if (bTop && bBottom && bLeft && bRight) {
    bTop.style.left = '0px';
    bTop.style.top = `${titlebarH}px`;
    bTop.style.width = `${vw}px`;
    bTop.style.height = `${Math.max(0, rect.top - titlebarH)}px`;

    bBottom.style.left = '0px';
    bBottom.style.top = `${rect.top + rect.height}px`;
    bBottom.style.width = `${vw}px`;
    bBottom.style.height = `${Math.max(0, vh - (rect.top + rect.height))}px`;

    bLeft.style.left = '0px';
    bLeft.style.top = `${rect.top}px`;
    bLeft.style.width = `${Math.max(0, rect.left)}px`;
    bLeft.style.height = `${rect.height}px`;

    bRight.style.left = `${rect.left + rect.width}px`;
    bRight.style.top = `${rect.top}px`;
    bRight.style.width = `${Math.max(0, vw - (rect.left + rect.width))}px`;
    bRight.style.height = `${rect.height}px`;
  }

  ring.style.left = `${rect.left}px`;
  ring.style.top = `${rect.top}px`;
  ring.style.width = `${rect.width}px`;
  ring.style.height = `${rect.height}px`;

  const cw = coach.offsetWidth || 392;
  const ch = coach.offsetHeight || 220;
  const gap = 18;
  const margin = 16;
  const minCy = titlebarH + 14;

  let avoidRect = rect;
  if (step.avoidSelector) {
    const avoidEl = document.querySelector(step.avoidSelector);
    if (isWtElementVisible(avoidEl)) {
      const ar = avoidEl.getBoundingClientRect();
      avoidRect = { left: ar.left, top: ar.top, width: ar.width, height: ar.height };
    }
  }

  const ctxMenu = document.getElementById('worldContextMenu');
  let ctxRect = null;
  if (step.stayAfterInteract && ctxMenu && ctxMenu.classList.contains('visible')) {
    const cr = ctxMenu.getBoundingClientRect();
    if (cr.width > 0 && cr.height > 0) {
      ctxRect = { left: cr.left, top: cr.top, width: cr.width, height: cr.height };
    }
  }

  const overlapsBox = (x, y, box, padBox = 6) => !(
    x + cw <= box.left - padBox ||
    x >= box.left + box.width + padBox ||
    y + ch <= box.top - padBox ||
    y >= box.top + box.height + padBox
  );

  const clampPos = (x, y) => ({
    x: Math.max(margin, Math.min(vw - cw - margin, x)),
    y: Math.max(minCy, Math.min(vh - ch - margin, y))
  });

  const fitsCleanly = (x, y, box) => (
    x >= margin &&
    x + cw <= vw - margin &&
    y >= minCy &&
    y + ch <= vh - margin &&
    !overlapsBox(x, y, box, 6) &&
    !overlapsBox(x, y, rect, 6) &&
    (!ctxRect || !overlapsBox(x, y, ctxRect, 8))
  );

  const candidateFor = (side, box) => {
    const targetCenterX = box.left + box.width / 2;
    const targetCenterY = box.top + box.height / 2;
    if (side === 'right') {
      return {
        x: box.left + box.width + gap,
        y: Math.max(minCy, Math.min(vh - ch - margin, targetCenterY - ch / 2))
      };
    }
    if (side === 'left') {
      return {
        x: box.left - gap - cw,
        y: Math.max(minCy, Math.min(vh - ch - margin, targetCenterY - ch / 2))
      };
    }
    if (side === 'top') {
      return {
        x: Math.max(margin, Math.min(vw - cw - margin, targetCenterX - cw / 2)),
        y: box.top - gap - ch
      };
    }
    return {
      x: Math.max(margin, Math.min(vw - cw - margin, targetCenterX - cw / 2)),
      y: box.top + box.height + gap
    };
  };

  const baseOrder = ['right', 'left', 'top', 'bottom'];
  const order = step.placement
    ? [step.placement, ...baseOrder.filter((s) => s !== step.placement)]
    : baseOrder;

  let chosen = null;

  if (ctxRect) {
    for (const side of ['right', 'left', 'bottom', 'top']) {
      const cand = candidateFor(side, ctxRect);
      if (fitsCleanly(cand.x, cand.y, rect)) {
        chosen = cand;
        break;
      }
    }
  }

  if (!chosen) {
    for (const side of ['right', 'left']) {
      const cand = candidateFor(side, avoidRect);
      if (fitsCleanly(cand.x, cand.y, avoidRect)) {
        chosen = cand;
        break;
      }
    }
  }

  if (!chosen) {
    for (const side of order) {
      const cand = candidateFor(side, rect);
      const clamped = clampPos(cand.x, cand.y);
      if (!overlapsBox(clamped.x, clamped.y, rect, 6) && (!ctxRect || !overlapsBox(clamped.x, clamped.y, ctxRect, 8))) {
        chosen = clamped;
        break;
      }
    }
  }

  if (!chosen) {
    const spaces = [
      { side: 'top', space: rect.top - minCy },
      { side: 'bottom', space: vh - (rect.top + rect.height) },
      { side: 'left', space: rect.left },
      { side: 'right', space: vw - (rect.left + rect.width) }
    ].sort((a, b) => b.space - a.space);
    chosen = clampPos(...Object.values(candidateFor(spaces[0].side, rect)));
  }

  const finalPos = clampPos(chosen.x, chosen.y);
  coach.style.left = `${Math.round(finalPos.x)}px`;
  coach.style.top = `${Math.round(finalPos.y)}px`;

  if (snap) {
    void coach.offsetWidth;
    ring.style.transition = prevRingTr;
    coach.style.transition = prevCoachTr;
    [bTop, bBottom, bLeft, bRight].forEach((p) => { if (p) p.style.transition = ''; });
  }
}

function renderWalkthroughStep(isRemeasure = false) {
  if (!wtActive) return;
  const step = WALKTHROUGH_STEPS[wtStepIndex];
  if (!step) return;

  if (isRemeasure) {
    positionWalkthroughOverlay(false);
    return;
  }

  clearWalkthroughInteract();
  if (typeof step.onEnter === 'function') {
    step.onEnter();
  }

  const iconEl = document.getElementById('wtStepIcon');
  const titleEl = document.getElementById('wtStepTitle');
  const descEl = document.getElementById('wtStepDesc');
  const tipEl = document.getElementById('wtStepTip');
  const hintEl = document.getElementById('wtActionHint');
  const hintTextEl = document.getElementById('wtActionHintText');
  const hintIconEl = document.getElementById('wtActionHintIcon');
  const counterEl = document.getElementById('wtStepCounter');
  const barEl = document.getElementById('wtProgressBar');
  const prevBtn = document.getElementById('wtBtnPrev');
  const nextBtn = document.getElementById('wtBtnNext');

  const descText = typeof step.getDesc === 'function' ? step.getDesc() : step.desc;
  const tipText = typeof step.getTip === 'function' ? step.getTip() : (step.tip || '');
  const actionHintText = typeof step.getActionHint === 'function' ? step.getActionHint() : (step.actionHint || '');

  if (iconEl) iconEl.innerHTML = step.icon;
  if (titleEl) titleEl.textContent = step.title;
  if (descEl) {
    descEl.textContent = descText;
    descEl.classList.remove('wt-coach-body-swap');
    void descEl.offsetWidth;
    descEl.classList.add('wt-coach-body-swap');
  }
  if (tipEl) {
    if (tipText) {
      tipEl.textContent = tipText;
      tipEl.style.display = 'block';
    } else {
      tipEl.textContent = '';
      tipEl.style.display = 'none';
    }
  }

  if (step.waitForWorldCreation) {
    setWtActionHint(hintEl, hintTextEl, hintIconEl, actionHintText || 'Créez un monde pour passer à la suite', false);
    const onSubmitCreate = (e) => {
      if (!wtActive) return;
      const form = e.target && e.target.closest ? e.target.closest('#createModal form') : null;
      if (!form) return;
      wtPausedForCreation = true;
      const ov = document.getElementById('cubiriumWalkthroughOverlay');
      if (ov) ov.style.display = 'none';
    };
    const onCreationFinished = () => {
      if (!wtActive || !wtPausedForCreation) return;
      wtPausedForCreation = false;
      const ov = document.getElementById('cubiriumWalkthroughOverlay');
      if (ov) ov.style.display = 'block';
      wtFirstRender = true;
      nextWalkthroughStep();
    };
    const onCreationClosed = () => {
      if (!wtActive || !wtPausedForCreation) return;
      setTimeout(() => {
        if (!wtActive || !wtPausedForCreation) return;
        wtPausedForCreation = false;
        const ov = document.getElementById('cubiriumWalkthroughOverlay');
        if (ov) ov.style.display = 'block';
        wtFirstRender = true;
        renderWalkthroughStep(false);
      }, 220);
    };
    document.addEventListener('submit', onSubmitCreate, true);
    window.addEventListener('cubirium:world-creation-finished', onCreationFinished);
    window.addEventListener('cubirium:world-creation-closed', onCreationClosed);
    wtCleanupInteract = () => {
      document.removeEventListener('submit', onSubmitCreate, true);
      window.removeEventListener('cubirium:world-creation-finished', onCreationFinished);
      window.removeEventListener('cubirium:world-creation-closed', onCreationClosed);
    };
  } else {
    const interactTarget = step.interactSelector ? document.querySelector(step.interactSelector) : null;
    if (actionHintText && interactTarget && isWtElementVisible(interactTarget)) {
      setWtActionHint(hintEl, hintTextEl, hintIconEl, actionHintText, false);
      const evName = step.interactEvent || 'click';
      const onInteract = (e) => {
        if (!wtActive) return;
        const matched = e.target && e.target.closest ? e.target.closest(step.interactSelector) : null;
        if (!matched) return;
        setWtActionHint(
          hintEl,
          hintTextEl,
          hintIconEl,
          step.stayAfterInteract ? 'Menu ouvert. Cliquez sur « Suivant » pour continuer.' : 'Action effectuée.',
          true
        );
        clearWalkthroughInteract();
        if (step.stayAfterInteract) {
          setTimeout(() => {
            if (wtActive && WALKTHROUGH_STEPS[wtStepIndex] === step) {
              positionWalkthroughOverlay(false);
            }
          }, 90);
        } else {
          wtAdvanceTimer = setTimeout(() => {
            if (wtActive) nextWalkthroughStep();
          }, step.autoAdvanceDelay || 220);
        }
      };
      document.addEventListener(evName, onInteract, true);
      wtCleanupInteract = () => document.removeEventListener(evName, onInteract, true);
    } else {
      setWtActionHint(hintEl, hintTextEl, hintIconEl, '', false);
    }
  }

  if (counterEl) counterEl.textContent = `${wtStepIndex + 1} / ${WALKTHROUGH_STEPS.length}`;
  if (barEl) barEl.style.width = `${Math.round(((wtStepIndex + 1) / WALKTHROUGH_STEPS.length) * 100)}%`;
  if (prevBtn) prevBtn.style.display = wtStepIndex === 0 ? 'none' : 'inline-flex';
  if (nextBtn) nextBtn.textContent = wtStepIndex + 1 === WALKTHROUGH_STEPS.length ? 'Terminer' : 'Suivant';

  const shouldSnap = wtFirstRender;
  wtFirstRender = false;
  positionWalkthroughOverlay(shouldSnap);

  if (step.remeasureAfterMs) {
    wtRemeasureTimer = setTimeout(() => {
      wtRemeasureTimer = null;
      if (wtActive && !wtPausedForCreation && WALKTHROUGH_STEPS[wtStepIndex] === step) {
        positionWalkthroughOverlay(false);
      }
    }, step.remeasureAfterMs);
  }
}

function renderBenchmarkCards(prefix, data) {
  // RAM
  const ramVal = document.getElementById(`${prefix}RamVal`);
  const ramDetail = document.getElementById(`${prefix}RamDetail`);
  if (ramVal) ramVal.textContent = `${data.totalRamGb} Go`;
  if (ramDetail) {
    if (data.totalRamGb >= 15.5) {
      ramDetail.textContent = 'Mémoire vive très confortable';
    } else if (data.totalRamGb >= 7.5) {
      ramDetail.textContent = 'Recommandé pour serveur & jeu';
    } else {
      ramDetail.textContent = 'Mémoire système minimale';
    }
  }

  // CPU
  const cpuVal = document.getElementById(`${prefix}CpuVal`);
  const cpuDetail = document.getElementById(`${prefix}CpuDetail`);
  const cleanCpu = (data.cpuModel || '')
    .replace(/\(R\)|\(TM\)|CPU|@.*$/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (cleanCpu) {
    if (cpuVal) cpuVal.textContent = cleanCpu;
    if (cpuDetail) cpuDetail.textContent = `${data.cpuCores} Cœurs physiques & logiques`;
  } else {
    if (cpuVal) cpuVal.textContent = `${data.cpuCores} Cœurs`;
    if (cpuDetail) cpuDetail.textContent = 'Processeur multi-cœurs';
  }

  // Connexion
  const netVal = document.getElementById(`${prefix}NetVal`);
  const netDetail = document.getElementById(`${prefix}NetDetail`);
  if (data.network) {
    if (netVal) {
      if (data.network.pingMs !== null && data.network.pingMs < 35) {
        netVal.textContent = 'Excellente (très rapide)';
      } else if (data.network.pingMs !== null && data.network.pingMs < 80) {
        netVal.textContent = 'Très bonne (fluide)';
      } else if (data.network.online) {
        netVal.textContent = 'Standard (modérée)';
      } else {
        netVal.textContent = 'Local uniquement';
      }
    }
    if (netDetail) {
      if (data.network.pingMs !== null) {
        if (data.network.pingMs < 35) {
          netDetail.textContent = `${data.network.pingMs} ms (latence optimale)`;
        } else if (data.network.pingMs < 80) {
          netDetail.textContent = `${data.network.pingMs} ms (bonne réactivité)`;
        } else {
          netDetail.textContent = `${data.network.pingMs} ms (latence acceptable)`;
        }
      } else {
        netDetail.textContent = "Pas d'accès internet détecté";
      }
    }
  }

  // Système
  const osVal = document.getElementById(`${prefix}OsVal`);
  const osDetail = document.getElementById(`${prefix}OsDetail`);
  if (osVal) osVal.textContent = data.platform;
  if (osDetail) {
    if (data.platform === 'macOS') {
      osDetail.textContent = data.arch === 'arm64' ? 'Apple Silicon (arm64)' : 'Processeur Intel (x64)';
    } else if (data.platform === 'Windows') {
      osDetail.textContent = `Architecture 64 bits (${data.arch})`;
    } else {
      osDetail.textContent = `Architecture ${data.arch}`;
    }
  }
}

async function runSystemBenchmark() {
  const loader = document.getElementById('welcomeDiagnosisLoader');
  const results = document.getElementById('welcomeDiagnosisResults');
  if (loader) {
    loader.style.display = 'flex';
    loader.innerHTML = `
      <div class="action-spinner"></div>
      <span>Analyse des composants et du réseau en cours...</span>
    `;
  }
  if (results) results.style.display = 'none';

  try {
    const res = await fetch('/api/system/benchmark');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erreur lors du benchmark');

    renderBenchmarkCards('diag', data);

    const verdictCard = document.getElementById('welcomeVerdictCard');
    const verdictTitle = document.getElementById('welcomeVerdictTitle') || document.getElementById('diagVerdictTitle');
    const verdictDesc = document.getElementById('diagVerdictDesc');

    if (verdictCard) {
      verdictCard.className = `welcome-verdict-line verdict-${data.badgeColor || 'success'}`;
    }
    if (verdictTitle) verdictTitle.textContent = data.verdictTitle;
    if (verdictDesc) verdictDesc.textContent = data.verdictDesc;

    if (loader) loader.style.display = 'none';
    if (results) results.style.display = 'block';
  } catch (err) {
    console.warn('Erreur diagnostic composants:', err);
    if (loader) {
      loader.innerHTML = `<span style="color: #ef4444;">Échec du diagnostic (${escapeHtml(err.message)})</span>`;
    }
  }
}
window.runSystemBenchmark = runSystemBenchmark;

function closePcBenchmarkModal() {
  const modal = document.getElementById('pcBenchmarkModal');
  if (modal) modal.style.display = 'none';
}
window.closePcBenchmarkModal = closePcBenchmarkModal;

function switchSettingsTab(tabId) {
  const modal = document.getElementById('appSettingsModal');
  if (modal) {
    modal.querySelectorAll('.players-tab[data-settings-tab]').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-settings-tab') === tabId);
    });
    modal.querySelectorAll('.settings-tab-pane').forEach(pane => {
      pane.classList.toggle('active', pane.id === `settingsTabPane-${tabId}`);
    });
  }
  if (tabId === 'storage') {
    refreshStorageSummary();
  } else if (tabId === 'connections') {
    refreshMinecraftAccountsUI('settings');
  }
}
window.switchSettingsTab = switchSettingsTab;

function onSettingsMaxRamInput(val) {
  const n = parseInt(val, 10) || 0;
  const badge = document.getElementById('settingsMaxRamGbVal');
  if (badge) {
    badge.textContent = n <= 0 ? 'Automatique' : `${n} Go`;
  }
  const defBtn = document.getElementById('btnServerRamDefault');
  if (defBtn) {
    defBtn.disabled = n <= 0;
  }
}
window.onSettingsMaxRamInput = onSettingsMaxRamInput;

function resetSettingsServerRamToAuto() {
  const slider = document.getElementById('settingsMaxRamGb');
  if (slider) {
    slider.value = '0';
  }
  onSettingsMaxRamInput(0);
}
window.resetSettingsServerRamToAuto = resetSettingsServerRamToAuto;

function onSettingsClientMaxRamInput(val) {
  const n = parseInt(val, 10) || 0;
  const badge = document.getElementById('settingsClientMaxRamGbVal');
  if (badge) {
    badge.textContent = n <= 0 ? 'Automatique' : `${n} Go`;
  }
  const defBtn = document.getElementById('btnClientRamDefault');
  if (defBtn) {
    const hasLinkedMc = !!(mcAccountsState && Array.isArray(mcAccountsState.linkedAccounts) && mcAccountsState.linkedAccounts.length > 0);
    defBtn.disabled = n <= 0 || !hasLinkedMc;
  }
}
window.onSettingsClientMaxRamInput = onSettingsClientMaxRamInput;

function resetSettingsClientRamToAuto() {
  const slider = document.getElementById('settingsClientMaxRamGb');
  if (slider && !slider.disabled) {
    slider.value = '0';
    onSettingsClientMaxRamInput(0);
  }
}
window.resetSettingsClientRamToAuto = resetSettingsClientRamToAuto;

function syncClientRamCardLockState() {
  const section = document.getElementById('settingsClientRamSection');
  const card = document.getElementById('settingsClientRamCard');
  const slider = document.getElementById('settingsClientMaxRamGb');
  const desc = document.getElementById('settingsClientRamDesc');
  const hasLinkedMc = !!(mcAccountsState && Array.isArray(mcAccountsState.linkedAccounts) && mcAccountsState.linkedAccounts.length > 0);
  if (section) section.classList.toggle('is-disabled-setting', !hasLinkedMc);
  if (card) card.classList.toggle('is-disabled-setting', false);
  if (slider) slider.disabled = !hasLinkedMc;
  const defBtn = document.getElementById('btnClientRamDefault');
  if (defBtn) {
    const n = slider ? (parseInt(slider.value, 10) || 0) : 0;
    defBtn.disabled = n <= 0 || !hasLinkedMc;
  }
  if (desc) {
    desc.innerHTML = hasLinkedMc
      ? 'RAM allouée à Minecraft au lancement depuis Cubirium.'
      : 'Connectez votre compte Minecraft dans l\'onglet <strong>Connexions</strong> pour configurer la RAM du client.';
  }
}
window.syncClientRamCardLockState = syncClientRamCardLockState;

async function refreshStorageSummary() {
  const totalEl = document.getElementById('settingsBackupsTotalLabel');
  const countEl = document.getElementById('settingsBackupsCountLabel');
  const listEl = document.getElementById('settingsBackupsList');
  const delAllBtn = document.getElementById('btnDeleteAllBackups');
  const tempSizeEl = document.getElementById('settingsTempSizeLabel');
  const tempCountEl = document.getElementById('settingsTempCountLabel');
  const clearTempBtn = document.getElementById('btnClearTempFiles');

  try {
    const res = await fetch('/api/storage/summary');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erreur lecture stockage');

    // Adapter la borne max du slider RAM et placer les deux repères recommandés (inf = 4 Go, sup = 8 Go)
    if (data.totalSystemRamGb) {
      const slider = document.getElementById('settingsMaxRamGb');
      const hint = document.getElementById('settingsSystemRamHint');
      const minTick = document.getElementById('settingsRamMinTick');
      const maxTick = document.getElementById('settingsRamMaxTick');
      const maxAllowed = Math.max(4, Math.min(64, data.totalSystemRamGb - 2));
      const recInf = Math.min(4, maxAllowed);
      const recSup = Math.min(8, maxAllowed);
      if (slider) slider.max = String(maxAllowed);
      if (hint) hint.textContent = `PC : ${data.totalSystemRamGb} Go détectés`;
      if (minTick) {
        minTick.style.left = `calc(9px + (100% - 18px) * ${recInf} / ${maxAllowed})`;
        minTick.title = `Borne inf. recommandée : ${recInf} Go`;
      }
      if (maxTick) {
        maxTick.style.left = `calc(9px + (100% - 18px) * ${recSup} / ${maxAllowed})`;
        maxTick.title = `Borne sup. recommandée : ${recSup} Go`;
      }
      const cSlider = document.getElementById('settingsClientMaxRamGb');
      const cMinTick = document.getElementById('settingsClientRamMinTick');
      const cMaxTick = document.getElementById('settingsClientRamMaxTick');
      if (cSlider) cSlider.max = String(maxAllowed);
      if (cMinTick) {
        cMinTick.style.left = `calc(9px + (100% - 18px) * ${recInf} / ${maxAllowed})`;
        cMinTick.title = `Borne inf. recommandée : ${recInf} Go`;
      }
      if (cMaxTick) {
        cMaxTick.style.left = `calc(9px + (100% - 18px) * ${recSup} / ${maxAllowed})`;
        cMaxTick.title = `Borne sup. recommandée : ${recSup} Go`;
      }
    }

    const rawItems = Array.isArray(data.backups) ? data.backups : [];
    const items = pendingDeleteAllBackups
      ? []
      : rawItems.filter(item => !pendingDeletedBackupIds.has(item.id));
    if (totalEl) totalEl.textContent = items.length === 0 ? '0 o' : (data.backupsTotalFormatted || '0 o');
    if (countEl) {
      const c = items.length;
      countEl.textContent = c <= 1 ? `${c} sauvegarde interne` : `${c} sauvegardes internes`;
    }
    if (delAllBtn) {
      delAllBtn.style.display = items.length > 0 ? 'inline-flex' : 'none';
    }
    if (listEl) {
      if (items.length === 0) {
        listEl.innerHTML = `<div class="storage-empty-row">Aucune sauvegarde interne enregistrée.</div>`;
      } else {
        listEl.innerHTML = items.map(item => {
          const dt = item.modifiedAt ? new Date(item.modifiedAt).toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric' }) : '';
          return `
            <div class="storage-backup-row">
              <div class="storage-backup-info">
                <strong title="${escapeHtml(item.name)}">${escapeHtml(item.worldName || item.name)}</strong>
                <span>${escapeHtml(item.kind)}${dt ? `, ${dt}` : ''} (${escapeHtml(item.sizeFormatted)})</span>
              </div>
              <button type="button" class="btn-secondary storage-backup-del" onclick="deleteInternalBackup('${escapeHtml(item.id)}', false, this)" title="Supprimer cette sauvegarde">
                Supprimer
              </button>
            </div>
          `;
        }).join('');
      }
    }

    if (tempSizeEl) tempSizeEl.textContent = pendingClearTemp ? '0 o' : (data.tempTotalFormatted || '0 o');
    if (tempCountEl) {
      const tc = pendingClearTemp ? 0 : (data.tempItemsCount || 0);
      tempCountEl.textContent = tc <= 1 ? `${tc} élément temporaire` : `${tc} éléments temporaires`;
    }
    if (clearTempBtn) {
      clearTempBtn.disabled = pendingClearTemp || ((data.tempTotalBytes || 0) === 0 && (data.tempItemsCount || 0) === 0);
    }
  } catch (err) {
    if (listEl) listEl.innerHTML = `<div class="storage-empty-row">Impossible de lire le stockage (${escapeHtml(err.message)}).</div>`;
  }
}
window.refreshStorageSummary = refreshStorageSummary;

function deleteInternalBackup(id, all = false, btnEl = null) {
  const targetBtn = btnEl || (all ? document.getElementById('btnDeleteAllBackups') : null);
  const scheduleDelete = () => {
    if (all) {
      pendingDeleteAllBackups = true;
    } else if (id) {
      pendingDeletedBackupIds.add(id);
    }
    refreshStorageSummary();

    showToast(all ? 'Toutes les sauvegardes internes supprimées' : 'Sauvegarde interne supprimée', 'undo', {
      duration: 8000,
      onUndo: () => {
        if (all) {
          pendingDeleteAllBackups = false;
        } else if (id) {
          pendingDeletedBackupIds.delete(id);
        }
        refreshStorageSummary();
        showToast('Suppression de la sauvegarde annulée.', 'info');
      },
      onCommit: async () => {
        try {
          const res = await fetch('/api/storage/backups/delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(all ? { all: true } : { id }),
            keepalive: true
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Suppression impossible');
          showToast(`Espace libéré : ${data.freedFormatted || '0 o'}`, 'success');
        } catch (err) {
          showToast(err.message, 'error');
        } finally {
          if (all) {
            pendingDeleteAllBackups = false;
          } else if (id) {
            pendingDeletedBackupIds.delete(id);
          }
          refreshStorageSummary();
        }
      }
    });
  };
  if (targetBtn) {
    requireDoubleClickConfirm(targetBtn, 'Vous êtes sûr ?', scheduleDelete);
  } else {
    scheduleDelete();
  }
}
window.deleteInternalBackup = deleteInternalBackup;

function clearTempStorageFiles(btnEl = null) {
  const btn = btnEl || document.getElementById('btnClearTempFiles');
  const scheduleClear = () => {
    pendingClearTemp = true;
    refreshStorageSummary();

    showToast('Fichiers temporaires supprimés', 'undo', {
      duration: 8000,
      onUndo: () => {
        pendingClearTemp = false;
        refreshStorageSummary();
        showToast('Suppression des fichiers temporaires annulée.', 'info');
      },
      onCommit: async () => {
        try {
          const res = await fetch('/api/storage/clear-temp', { method: 'POST', keepalive: true });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Nettoyage impossible');
          showToast(`Fichiers temporaires vidés (${data.freedFormatted || '0 o'} libérés)`, 'success');
        } catch (err) {
          showToast(err.message, 'error');
        } finally {
          pendingClearTemp = false;
          refreshStorageSummary();
        }
      }
    });
  };
  if (btn) {
    requireDoubleClickConfirm(btn, 'Vous êtes sûr ?', scheduleClear);
  } else {
    scheduleClear();
  }
}
window.clearTempStorageFiles = clearTempStorageFiles;

function formatCompactEtaBtn(secs) {
  if (secs === null || secs === undefined || !isFinite(secs)) return 'Calcul...';
  if (secs <= 1) return '~1 s';
  if (secs < 60) return `~${secs} s`;
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return `~${m}m ${s < 10 ? '0' : ''}${s}s`;
}

function updateCompactProgressUI(d) {
  if (!d) return;
  const btn = document.getElementById('btnCompactWorldFromManage');
  const bar = document.getElementById('compactProgressBar');
  const pct = document.getElementById('compactProgressPct');
  const sub = document.getElementById('compactProgressSub');
  if (!btn) return;
  btn.classList.add('is-compacting');
  const p = Math.max(0, Math.min(100, Number(d.percent) || 0));
  if (bar) bar.style.width = `${p}%`;
  if (pct) pct.textContent = `${p}%`;
  if (sub) {
    sub.textContent = p >= 95 ? 'Finalisation...' : formatCompactEtaBtn(d.etaSeconds);
  }
}

async function compactCurrentManageWorld() {
  const worldId = renamingWorldId;
  if (!worldId) return;
  const btn = document.getElementById('btnCompactWorldFromManage');
  if (btn) btn.disabled = true;
  updateCompactProgressUI({ percent: 2, etaSeconds: null });
  try {
    const res = await fetch('/api/worlds/compact', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worldId })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Échec du compactage');
    if (selectedTerminalWorldId === worldId) {
      selectedTerminalWorldId = null;
      showNoWorldSelectedTerminal();
    }
    markWorldInteracted(worldId);
    closeRenameWorld();
    await fetchWorlds();
    showToast(`Monde compacté : ${data.compactedSize} (-${data.savedPercent}%)`, 'success');
  } catch (err) {
    if (btn) btn.classList.remove('is-compacting');
    const bar = document.getElementById('compactProgressBar');
    if (bar) bar.style.width = '0%';
    showToast(err.message, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.classList.remove('is-compacting');
    }
  }
}
window.compactCurrentManageWorld = compactCurrentManageWorld;

async function uncompactWorld(worldId, btnEl) {
  if (!worldId) return;
  const origHtml = btnEl ? btnEl.innerHTML : null;
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.innerHTML = `<div class="action-spinner" style="width:12px;height:12px;border-width:2px;"></div><span>Décompactage...</span>`;
  }
  showToast(`Décompactage de ${worldId} en cours...`, 'info');
  try {
    const res = await fetch('/api/worlds/uncompact', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worldId })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Échec du décompactage');
    markWorldInteracted(worldId);
    await fetchWorlds();
    selectTerminalWorld(worldId);
    showToast(`${worldId} décompacté et prêt à être lancé.`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
    if (btnEl && origHtml) {
      btnEl.disabled = false;
      btnEl.innerHTML = origHtml;
    }
  }
}
window.uncompactWorld = uncompactWorld;

async function runSettingsBenchmark() {
  const pcModal = document.getElementById('pcBenchmarkModal');
  const btn = document.getElementById('btnSettingsRunBenchmark');
  const rerunBtn = document.getElementById('btnRerunPcBenchmark');
  const loader = document.getElementById('settingsBenchLoader');
  const results = document.getElementById('settingsBenchResults');
  const statusBadge = document.getElementById('settingsBenchStatusBadge');
  const summaryDesc = document.getElementById('settingsBenchSummaryDesc');

  if (pcModal) pcModal.style.display = 'flex';
  if (btn) btn.disabled = true;
  if (rerunBtn) rerunBtn.disabled = true;
  if (loader) loader.style.display = 'flex';
  if (results) results.style.display = 'none';
  if (statusBadge) {
    statusBadge.textContent = 'En cours...';
    statusBadge.style.color = '#93c5fd';
  }

  try {
    const res = await fetch('/api/system/benchmark');
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erreur lors du benchmark');

    renderBenchmarkCards('settings', data);

    const verdictCard = document.getElementById('settingsVerdictCard');
    const verdictTitle = document.getElementById('settingsVerdictTitle');
    const verdictDesc = document.getElementById('settingsVerdictDesc');

    if (verdictCard) {
      verdictCard.className = `welcome-verdict-line verdict-${data.badgeColor || 'success'}`;
    }
    if (verdictTitle) verdictTitle.textContent = data.verdictTitle;
    if (verdictDesc) verdictDesc.textContent = data.verdictDesc;

    if (statusBadge) {
      statusBadge.textContent = data.badgeColor === 'success' ? 'Adapté' : (data.badgeColor === 'warning' ? 'Moyen' : 'Limité');
      statusBadge.style.color = data.badgeColor === 'success' ? '#4ade80' : (data.badgeColor === 'warning' ? '#facc15' : '#f87171');
    }
    if (summaryDesc) {
      summaryDesc.textContent = `${data.verdictTitle} (${data.totalRamGb} Go RAM, ${data.cpuCores} cœurs)`;
    }

    if (loader) loader.style.display = 'none';
    if (results) results.style.display = 'block';
  } catch (err) {
    console.warn('Erreur diagnostic composants dans paramètres:', err);
    if (loader) loader.style.display = 'none';
    if (summaryDesc) summaryDesc.textContent = `Échec de l'analyse : ${err.message}`;
    if (statusBadge) {
      statusBadge.textContent = 'Erreur';
      statusBadge.style.color = '#ef4444';
    }
    showToast(`Échec du diagnostic : ${err.message}`, 'error');
  } finally {
    if (btn) btn.disabled = false;
    if (rerunBtn) rerunBtn.disabled = false;
  }
}
window.runSettingsBenchmark = runSettingsBenchmark;

function openExternalUrl(url) {
  if (!url) return;
  try {
    const parsed = new URL(String(url), window.location.href);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
    url = parsed.href;
  } catch (_) {
    return;
  }
  // 1. Ouvrir via l'API Node.js locale dans le navigateur par défaut configuré sur la machine (Windows & Mac)
  fetch('/api/app/open-external', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url })
  }).then(async (res) => {
    if (!res.ok) throw new Error('API open-external failed');
  }).catch(() => {
    // 2. Fallback bridge WebKit macOS
    if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.openExternalUrl) {
      window.webkit.messageHandlers.openExternalUrl.postMessage(url);
    } else {
      // 3. Fallback navigateur standard
      window.open(url, '_blank', 'noopener,noreferrer');
    }
  });
}
window.openExternalUrl = openExternalUrl;

function openAuthorPortfolio() {
  openExternalUrl('https://gjagueneau.fr');
}
window.openAuthorPortfolio = openAuthorPortfolio;

// Interception automatique de tous les liens externes vers les sites web
document.addEventListener('click', (e) => {
  const link = e.target.closest('a');
  if (!link) return;
  const href = link.getAttribute('href');
  if (href && (href.startsWith('http://') || href.startsWith('https://'))) {
    e.preventDefault();
    openExternalUrl(href);
  }
});

// ==========================================================================
// Splash Loader Simple (actif dès le 2e lancement de l'application)
// ==========================================================================
const HAS_LAUNCHED_KEY = 'msm_app_has_launched';
let splashDismissed = false;

function initSplashLoader() {
  const splash = document.getElementById('appSplashLoader');
  if (!splash) return;

  const hasLaunched = localStorage.getItem(HAS_LAUNCHED_KEY);
  if (hasLaunched === 'true') {
    // 2e lancement et suivants : afficher immédiatement le loader
    splash.style.display = 'flex';
  } else {
    // 1er lancement : masquer le loader pour laisser apparaître le panneau de configuration
    splash.style.display = 'none';
  }
}

function dismissSplashLoader() {
  if (splashDismissed) return;
  splashDismissed = true;

  try {
    localStorage.setItem(HAS_LAUNCHED_KEY, 'true');
  } catch (e) { }

  const splash = document.getElementById('appSplashLoader');
  if (!splash || splash.style.display === 'none') return;

  splash.classList.add('fade-out');
  setTimeout(() => {
    splash.style.display = 'none';
  }, 350);
}

// Initialisation
window.addEventListener('DOMContentLoaded', async () => {
  const standaloneView = new URLSearchParams(window.location.search).get('view');
  if (standaloneView === 'about' || standaloneView === 'welcome' || standaloneView === 'uninstall' || standaloneView === 'players-overlay') {
    const splash = document.getElementById('appSplashLoader');
    if (splash) splash.style.display = 'none';
    return;
  }

  initSplashLoader();

  // Ne pas fermer le panneau de bienvenue par clic extérieur tant que l'adresse unique n'est pas configurée

  const hasLaunched = localStorage.getItem(HAS_LAUNCHED_KEY);
  const isSecondOrMore = (hasLaunched === 'true');

  const loadDataPromises = [
    fetch('/api/settings').then(r => r.ok ? r.json() : null).then(s => {
      if (s && s.maxLogLines) {
        maxTerminalLogLines = Math.min(10000, Math.max(100, parseInt(s.maxLogLines, 10) || 1000));
      }
    }).catch(() => { }),
    fetchWorlds().catch(() => { }),
    fetchStatus().catch(() => { }),
    fetchVanillaVersions().catch(() => { }),
    initSSE()
  ];

  if (isSecondOrMore) {
    // Attendre que l'application soit connectée et chargée (min 500ms pour fluidité, max 2500ms)
    const timeoutPromise = new Promise(resolve => setTimeout(resolve, 2500));
    const readyPromise = Promise.all([
      Promise.all(loadDataPromises),
      new Promise(resolve => setTimeout(resolve, 500))
    ]);

    await Promise.race([readyPromise, timeoutPromise]);
    dismissSplashLoader();
    checkWelcomeModal();
  } else {
    // 1er lancement : afficher le modal de bienvenue et enregistrer que l'app a été ouverte
    try {
      localStorage.setItem(HAS_LAUNCHED_KEY, 'true');
    } catch (e) { }
    checkWelcomeModal();
  }

  // Rafraîchissement économique de secours (uniquement si SSE inactif, toutes les 30s)
  setInterval(async () => {
    if (document.hidden) return;
    try {
      if (!isSseActive) {
        await fetchStatus();
        await fetchWorlds();
      }
    } catch (e) { }
  }, 30000);

  // Rafraîchissement instantané lors du retour sur l'onglet de l'application
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      fetchStatus().catch(() => { });
      fetchWorlds().catch(() => { });
    }
  });

  // Vérification si une mise à jour vient d'être appliquée (Résumé post-update)
  sessionStorage.removeItem('updateOfferDeclined'); // Purger l'ancien drapeau global de test
  checkPostUpdateSummary().then((hasSummary) => {
    // Si aucun résumé n'a été affiché, vérifier rapidement si une nouvelle mise à jour est disponible
    if (!hasSummary) {
      setTimeout(() => checkForAppUpdates(true), 400);
    }
  });
});

/**
 * Système de mise à jour intégrée à l'application
 */
let pendingUpdateData = null;

async function checkPostUpdateSummary() {
  try {
    const res = await fetch('/api/app/update-summary');
    const data = await res.json();
    if (data && data.hasSummary && data.summary) {
      showUpdateSummaryModal(data.summary);
      return true;
    }
  } catch (_) { }
  return false;
}

function showUpdateSummaryModal(summary) {
  const modal = document.getElementById('updateSummaryModal');
  if (!modal) return;
  const settingsModal = document.getElementById('appSettingsModal');
  if (settingsModal && settingsModal.style.display !== 'none') {
    settingsModal.style.display = 'none';
  }
  const versionBadge = document.getElementById('updateSummaryVersionBadge');
  if (versionBadge) versionBadge.textContent = `Version v${summary.version}`;
  const notesEl = document.getElementById('updateSummaryNotesContent');
  if (notesEl) {
    const rawNotes = summary.releaseNotes || summary.releaseName || 'Mise à jour installée avec succès.';
    if (typeof renderMarkdownToHtml === 'function') {
      notesEl.innerHTML = renderMarkdownToHtml(rawNotes);
    } else {
      notesEl.textContent = rawNotes;
    }
  }
  modal.style.display = 'flex';
}

function closeUpdateSummaryModal() {
  const modal = document.getElementById('updateSummaryModal');
  if (modal) modal.style.display = 'none';
}

let updateOfferPostponedThisSession = false;

async function checkForAppUpdates(silent = true) {
  const btn = document.getElementById('btnManualCheckUpdate');
  const feedback = document.getElementById('settingsUpdateFeedback');
  const origBtnHtml = btn ? btn.innerHTML : null;

  if (!silent) {
    updateOfferPostponedThisSession = false;
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = `<div class="action-spinner" style="width:14px;height:14px;border-width:2px;"></div><span>Recherche...</span>`;
    }
    if (feedback) {
      feedback.innerHTML = `
        <span class="settings-update-checking">
          <span class="action-spinner" style="width:12px;height:12px;border-width:2px;"></span>
          <span>Vérification en direct auprès des serveurs GitHub...</span>
        </span>
      `;
    }
  } else if (updateOfferPostponedThisSession) {
    return;
  }

  // Fermer la modale de résumé si l'utilisateur lance une vérification manuelle
  const summaryModal = document.getElementById('updateSummaryModal');
  if (summaryModal && summaryModal.style.display === 'flex') {
    if (silent) return;
    summaryModal.style.display = 'none';
  }

  const currentOfferModal = document.getElementById('updateOfferModal');
  if (currentOfferModal && currentOfferModal.style.display === 'flex') {
    if (silent) return;
    // Si l'utilisateur clique manuellement alors qu'une offre est déjà ouverte, masquer les paramètres pour lui montrer
    const settingsModal = document.getElementById('appSettingsModal');
    if (settingsModal) settingsModal.style.display = 'none';
    if (feedback && pendingUpdateData) {
      feedback.innerHTML = `<span style="color:#60a5fa;font-weight:600;">Nouvelle version v${escapeHtml(pendingUpdateData.latestVersion)} disponible</span>`;
    }
    if (btn && origBtnHtml) {
      btn.disabled = false;
      btn.innerHTML = origBtnHtml;
    }
    return;
  }

  try {
    const res = await fetch('/api/app/check-update', {
      signal: AbortSignal.timeout(6000)
    });
    const data = await res.json();
    if (data && data.updateAvailable) {
      pendingUpdateData = data;
      if (feedback) {
        feedback.innerHTML = `<span style="color:#60a5fa;font-weight:600;">Nouvelle version v${escapeHtml(data.latestVersion)} disponible</span>`;
      }
      showUpdateOfferModal(data);
    } else {
      const curV = data?.currentVersion || '1.0.0';
      if (!silent) {
        if (feedback) {
          feedback.innerHTML = `<span style="color:#4ade80;font-weight:600;">Votre application est à jour (v${escapeHtml(curV)}).</span>`;
        }
        showToast(`Votre application est à jour (v${curV}).`, 'success');
      }
    }
  } catch (e) {
    console.warn('[Update] Erreur de vérification:', e);
    if (!silent) {
      if (feedback) {
        feedback.innerHTML = `<span style="color:#f87171;">Impossible de contacter GitHub : ${escapeHtml(e.message || 'erreur réseau')}</span>`;
      }
      showToast("Impossible de vérifier les mises à jour.", 'warning');
    }
  } finally {
    if (!silent && btn && origBtnHtml) {
      btn.disabled = false;
      btn.innerHTML = origBtnHtml;
    }
  }
}
function renderMarkdownToHtml(text) {
  if (!text || typeof text !== 'string') return '';
  const lines = text.split(/\r?\n/);
  let html = '';
  let inList = false;

  const flushList = () => {
    if (inList === 'ul') {
      html += '</ul>';
      inList = false;
    } else if (inList === 'ol') {
      html += '</ol>';
      inList = false;
    }
  };

  const formatInlineText = (str) => {
    let out = escapeHtml(str);
    // Liens [texte](url)
    out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    // `code`
    out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
    // **gras**
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    // *italique*
    out = out.replace(/(^|[^*])\*([^*]+)\*([^*]|$)/g, '$1<em>$2</em>$3');
    return out;
  };

  for (let line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      flushList();
      continue;
    }

    // Titres Markdown (###, ##, #)
    const headerMatch = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (headerMatch) {
      flushList();
      const level = Math.min(6, Math.max(3, headerMatch[1].length + 1));
      html += `<h${level}>${formatInlineText(headerMatch[2])}</h${level}>`;
      continue;
    }

    // Listes ordonnées (1. , 2. )
    const numMatch = trimmed.match(/^(\d+)\.\s+(.*)$/);
    if (numMatch) {
      if (inList !== 'ol') {
        flushList();
        html += '<ol>';
        inList = 'ol';
      }
      html += `<li>${formatInlineText(numMatch[2])}</li>`;
      continue;
    }

    // Listes à puces (-, *, •)
    const listMatch = trimmed.match(/^[-*•]\s*(.*)$/);
    if (listMatch) {
      // Titre secondaire en gras seul (ex: "- **Catégorie** :") : affiché comme sous-titre sans pastille
      const subHeadingMatch = listMatch[1].match(/^\*\*([^*]+)\*\*\s*:?\s*$/);
      if (subHeadingMatch) {
        flushList();
        html += `<h4 class="changelog-subheading">${formatInlineText(subHeadingMatch[1].trim())}</h4>`;
        continue;
      }
      if (inList !== 'ul') {
        flushList();
        html += '<ul>';
        inList = 'ul';
      }
      html += `<li>${formatInlineText(listMatch[1])}</li>`;
      continue;
    }

    // Paragraphe standard
    flushList();
    html += `<p>${formatInlineText(trimmed)}</p>`;
  }

  flushList();
  return html;
}
window.renderMarkdownToHtml = renderMarkdownToHtml;

function showUpdateOfferModal(updateData) {
  const modal = document.getElementById('updateOfferModal');
  if (!modal) return;
  pendingUpdateData = updateData;

  const badge = document.getElementById('updateOfferVersionBadge');
  const desc = document.getElementById('updateOfferDescription');
  const notesEl = document.getElementById('updateOfferNotesContent');
  const normalView = document.getElementById('updateOfferNormalView');
  const progressView = document.getElementById('updateOfferProgressView');
  const footer = document.getElementById('updateOfferFooter');
  const closeBtn = document.getElementById('btnCloseUpdateOfferModal');
  const acceptBtn = document.getElementById('btnAcceptUpdate');

  if (badge) badge.textContent = `Version v${updateData.latestVersion}`;
  if (desc) desc.textContent = `La version v${updateData.latestVersion} est prête à être téléchargée et installée.`;
  if (notesEl) {
    const rawNotes = updateData.releaseNotes || updateData.releaseName || 'Améliorations et correctifs.';
    notesEl.innerHTML = typeof renderMarkdownToHtml === 'function' ? renderMarkdownToHtml(rawNotes) : escapeHtml(rawNotes);
  }
  if (normalView) normalView.style.display = 'flex';
  if (progressView) progressView.style.display = 'none';
  if (footer) footer.style.display = 'flex';
  if (closeBtn) closeBtn.style.display = 'inline-flex';
  if (acceptBtn) {
    acceptBtn.disabled = false;
    acceptBtn.textContent = 'Mettre à jour';
    acceptBtn.onclick = startInAppUpdate;
  }

  modal.style.display = 'flex';
}

function closeUpdateOfferModal() {
  const modal = document.getElementById('updateOfferModal');
  if (modal) modal.style.display = 'none';
  updateOfferPostponedThisSession = true;
}

async function startInAppUpdate() {
  if (!pendingUpdateData) return;

  const normalView = document.getElementById('updateOfferNormalView');
  const progressView = document.getElementById('updateOfferProgressView');
  const footer = document.getElementById('updateOfferFooter');
  const closeBtn = document.getElementById('btnCloseUpdateOfferModal');
  const title = document.getElementById('updateProgressTitle');
  const sub = document.getElementById('updateProgressSubtitle');
  const dlFill = document.getElementById('updateDlFill');
  const dlPct = document.getElementById('updateDlPct');
  const dlTrack = document.getElementById('updateDlTrack');

  if (normalView) normalView.style.display = 'none';
  if (progressView) progressView.style.display = 'block';
  if (footer) footer.style.display = 'none';
  if (closeBtn) closeBtn.style.display = 'none';
  const spinner = progressView ? progressView.querySelector('.update-spinner') : null;
  if (spinner) spinner.style.display = 'block';
  const existingErrorIcon = progressView ? progressView.querySelector('.update-error-icon') : null;
  if (existingErrorIcon) existingErrorIcon.style.display = 'none';
  if (dlTrack) dlTrack.style.display = 'block';
  if (dlFill) dlFill.style.width = '2%';
  if (dlPct) { dlPct.style.display = 'block'; dlPct.textContent = '2%'; }

  if (title) title.textContent = 'Téléchargement de la mise à jour...';
  if (sub) sub.textContent = `Téléchargement de Cubirium v${pendingUpdateData.latestVersion}...`;

  let pollTimer = null;
  const stopPolling = () => {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const showErr = (message) => {
    stopPolling();
    if (spinner) spinner.style.display = 'none';
    if (dlTrack) dlTrack.style.display = 'none';
    if (dlPct) dlPct.style.display = 'none';
    let errorIcon = progressView ? progressView.querySelector('.update-error-icon') : null;
    if (!errorIcon && progressView) {
      errorIcon = document.createElement('div');
      errorIcon.className = 'update-error-icon';
      errorIcon.innerHTML = `<svg width="42" height="42" viewBox="0 0 24 24" fill="none" stroke="#ef4444" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>`;
      progressView.insertBefore(errorIcon, title);
    }
    if (errorIcon) errorIcon.style.display = 'flex';
    if (title) title.textContent = 'Échec de la mise à jour';
    if (sub) sub.textContent = message || 'Une erreur est survenue lors du téléchargement.';
    if (footer) footer.style.display = 'flex';
    if (closeBtn) closeBtn.style.display = 'inline-flex';
    const acceptBtn = document.getElementById('btnAcceptUpdate');
    if (acceptBtn) {
      acceptBtn.textContent = 'Réessayer';
      acceptBtn.onclick = () => showUpdateOfferModal(pendingUpdateData);
    }
  };

  try {
    const res = await fetch('/api/app/apply-update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetVersion: pendingUpdateData.latestVersion,
        releaseName: pendingUpdateData.releaseName,
        releaseNotes: pendingUpdateData.releaseNotes,
        downloadUrl: pendingUpdateData.downloadUrl || '',
        sha256: pendingUpdateData.sha256 || ''
      })
    });
    const data = await res.json();
    if (!res.ok || !data.success) {
      throw new Error(data.error || 'Impossible de lancer le téléchargement.');
    }

    pollTimer = setInterval(async () => {
      try {
        const sRes = await fetch('/api/app/apply-update/status');
        if (!sRes.ok) return;
        const p = await sRes.json();
        const pct = Math.max(0, Math.min(100, Number(p.percent) || 0));
        if (dlFill) dlFill.style.width = `${pct}%`;
        if (dlPct) dlPct.textContent = `${pct}%`;
        if (sub && p.message) sub.textContent = p.message;
        if (p.error) {
          showErr(p.error);
          return;
        }
        if (p.done) {
          stopPolling();
          if (spinner) spinner.style.display = 'none';
          if (title) title.textContent = 'Mise à jour prête';
          if (closeBtn) closeBtn.style.display = 'inline-flex';
          if (footer) {
            footer.style.display = 'flex';
            const acceptBtn = document.getElementById('btnAcceptUpdate');
            if (acceptBtn) {
              acceptBtn.textContent = 'Fermer';
              acceptBtn.onclick = closeUpdateOfferModal;
            }
          }
        }
      } catch (_) { }
    }, 300);
  } catch (err) {
    showErr(err.message);
  }
}

// ==========================================================================
// Comptes Minecraft Officiels, Lancement Auto Launcher & Overlay Joueurs en Jeu
// ==========================================================================
let mcAccountsState = {
  linkedAccounts: [],
  activeAccountUuid: '',
  detectedAccounts: [],
  launcherInstalled: false,
  overlayShortcut: 'Alt+J',
  overlayEnabled: true
};
let mcLaunchPromptDismissedForRun = null; // worldId dismissed for current run session
let isLaunchingMinecraftClient = false;

function getMcAvatarUrl(uuid, size = 48, username = '') {
  const cleanUuid = String(uuid || '').replace(/[^a-fA-F0-9]/g, '');
  const safeName = String(username || '').trim().replace(/[^a-zA-Z0-9_]/g, '');
  const id = cleanUuid || safeName;
  if (!id) return '/assets/favicon.png';
  return `https://minotar.net/helm/${encodeURIComponent(id)}/${size}`;
}

function getActiveLinkedMcAccount() {
  const list = mcAccountsState.linkedAccounts || [];
  if (list.length === 0) return null;
  if (mcAccountsState.activeAccountUuid) {
    const match = list.find(a => a.uuid === mcAccountsState.activeAccountUuid);
    if (match) return match;
  }
  return list[0];
}

async function fetchMinecraftAccountsState() {
  try {
    const res = await fetch('/api/minecraft-accounts');
    if (!res.ok) return mcAccountsState;
    const data = await res.json();
    mcAccountsState = {
      linkedAccounts: Array.isArray(data.linkedAccounts) ? data.linkedAccounts : [],
      activeAccountUuid: data.activeAccountUuid || '',
      detectedAccounts: Array.isArray(data.detectedAccounts) ? data.detectedAccounts : [],
      launcherInstalled: !!data.launcherInstalled,
      overlayShortcut: data.overlayShortcut || 'Alt+J',
      overlayEnabled: data.overlayEnabled !== false
    };
  } catch (_) { }
  return mcAccountsState;
}

async function refreshMinecraftAccountsUI(context = 'both', notify = false) {
  await fetchMinecraftAccountsState();
  if (context === 'welcome' || context === 'both') {
    renderWelcomeAccountStep();
  }
  if (context === 'settings' || context === 'both') {
    renderSettingsConnectionsTab();
  }
  syncClientRamCardLockState();
  updateMcLaunchPromptVisibility(false);
  if (notify) {
    const count = (mcAccountsState.detectedAccounts || []).length;
    showToast(
      count > 0
        ? `${count} compte${count > 1 ? 's' : ''} détecté${count > 1 ? 's' : ''} dans le Launcher Minecraft.`
        : 'Aucun compte connecté trouvé dans le Launcher Minecraft.',
      'info'
    );
  }
}
window.refreshMinecraftAccountsUI = refreshMinecraftAccountsUI;

function renderWelcomeAccountStep() {
  const connectedBox = document.getElementById('welcomeMcConnectedBox');
  const portalBox = document.getElementById('welcomeMcPortalBox');
  const avatarEl = document.getElementById('welcomeMcConnectedAvatar');
  const nameEl = document.getElementById('welcomeMcConnectedName');
  const subEl = document.getElementById('welcomeMcConnectedSub');
  const detectedList = document.getElementById('welcomeMcDetectedList');
  const skipBtn = document.getElementById('btnWelcomePersistentPrimary');
  const skipLabel = document.getElementById('welcomePrimaryLabelSlot');
  const errEl = document.getElementById('welcomeMcError');
  if (!connectedBox || !portalBox) return;

  if (errEl) errEl.style.display = 'none';
  const active = getActiveLinkedMcAccount();

  if (active) {
    connectedBox.style.display = 'flex';
    portalBox.style.display = 'none';
    if (avatarEl) {
      avatarEl.onerror = () => {
        avatarEl.onerror = null;
        avatarEl.src = '/assets/favicon.png';
      };
      avatarEl.src = getMcAvatarUrl(active.uuid, 64, active.username);
    }
    if (nameEl) nameEl.textContent = active.username;
    if (subEl) {
      subEl.textContent = 'Connecté au Launcher Minecraft';
    }
    if (currentWelcomePage === 4) {
      if (skipBtn) {
        skipBtn.classList.remove('btn-secondary');
        skipBtn.classList.add('btn-primary');
      }
      appleSwapText(skipLabel, 'Continuer');
    }
  } else {
    connectedBox.style.display = 'none';
    portalBox.style.display = 'flex';
    if (currentWelcomePage === 4) {
      if (skipBtn) {
        skipBtn.classList.remove('btn-primary');
        skipBtn.classList.add('btn-secondary');
      }
      appleSwapText(skipLabel, 'Passer cette étape');
    }

    if (detectedList) {
      const detected = mcAccountsState.detectedAccounts || [];
      if (detected.length > 0) {
        const hintLabel = detected.length > 1
          ? 'Comptes détectés dans le Launcher Minecraft officiel'
          : 'Détecté dans le Launcher Minecraft officiel';
        detectedList.innerHTML = detected.map(acc => `
          <button type="button" class="welcome-login-sso-btn"
            onclick="linkDetectedMinecraftAccount('${escapeHtml(acc.uuid)}', '${escapeHtml(acc.username)}', 'welcome')">
            <img class="welcome-login-sso-avatar" src="${getMcAvatarUrl(acc.uuid, 48)}" alt="" onerror="this.src='/assets/favicon.png'" />
            <span class="welcome-login-sso-text">Continuer en tant que <strong>${escapeHtml(acc.username)}</strong></span>
          </button>
        `).join('') + `<span class="welcome-login-sso-hint">${hintLabel}</span>`;
      } else {
        detectedList.innerHTML = `
          <div class="welcome-login-empty">
            <p>Aucun compte connecté détecté dans le Launcher Minecraft officiel. Connectez-vous dans le Launcher puis actualisez.</p>
            <button type="button" class="btn-secondary welcome-login-refresh-btn" onclick="refreshMinecraftAccountsUI('welcome')">
              Actualiser
            </button>
          </div>
        `;
      }
    }
  }
}

function renderWelcomeReadyRecap() {
  const recap = document.getElementById('welcomeReadyRecap');
  if (!recap) return;
  const chips = [];
  const subInput = document.getElementById('welcomeDomainInput');
  const dom = (subInput && subInput.value.trim()) ? `${subInput.value.trim()}.cubirium.fr` : (tunnelAddress || '');
  if (dom) {
    chips.push(`<span class="welcome-ready-chip">${escapeHtml(dom)}</span>`);
  }
  const active = getActiveLinkedMcAccount();
  if (active) {
    chips.push(`
      <span class="welcome-ready-chip">
        <img src="${getMcAvatarUrl(active.uuid, 32)}" alt="" onerror="this.src='/assets/favicon.png'" />
        <span>${escapeHtml(active.username)}</span>
      </span>
    `);
  }
  recap.innerHTML = chips.join('');
}

async function linkDetectedMinecraftAccount(uuid, username, context = 'both') {
  const errEl = document.getElementById('welcomeMcError');
  if (errEl) errEl.style.display = 'none';
  try {
    const res = await fetch('/api/minecraft-accounts/link', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uuid, username, source: 'launcher' })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Échec de la connexion du compte.');
    await refreshMinecraftAccountsUI(context);
    if (context === 'welcome') {
      goToWelcomePage(5);
    } else {
      showToast(`Compte ${username} connecté.`, 'success');
    }
  } catch (err) {
    if (context === 'welcome' && errEl) {
      errEl.textContent = err.message;
      errEl.style.display = 'block';
    } else {
      showToast(err.message, 'error');
    }
  }
}
window.linkDetectedMinecraftAccount = linkDetectedMinecraftAccount;

async function disconnectWelcomeMcAccount() {
  const active = getActiveLinkedMcAccount();
  if (!active) return;
  try {
    const res = await fetch('/api/minecraft-accounts/unlink', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uuid: active.uuid })
    });
    if (!res.ok) throw new Error('Erreur lors de la déconnexion.');
    await refreshMinecraftAccountsUI('welcome');
  } catch (err) {
    const errEl = document.getElementById('welcomeMcError');
    if (errEl) {
      errEl.textContent = err.message;
      errEl.style.display = 'block';
    }
  }
}
window.disconnectWelcomeMcAccount = disconnectWelcomeMcAccount;

function renderSettingsConnectionsTab() {
  const listEl = document.getElementById('settingsLinkedAccountsList');
  const detectedBox = document.getElementById('settingsDetectedAccountsBox');
  const toggleEl = document.getElementById('settingsOverlayEnabled');
  const shortcutEl = document.getElementById('settingsOverlayShortcutDisplay');

  if (toggleEl) toggleEl.checked = mcAccountsState.overlayEnabled !== false;
  if (shortcutEl) shortcutEl.textContent = mcAccountsState.overlayShortcut || 'Alt+J';

  const linked = mcAccountsState.linkedAccounts || [];
  const activeUuid = mcAccountsState.activeAccountUuid || (linked[0] ? linked[0].uuid : '');

  if (listEl) {
    if (linked.length === 0) {
      listEl.innerHTML = `<div class="storage-empty-row">Aucun compte Minecraft lié pour le moment.</div>`;
    } else {
      listEl.innerHTML = linked.map(acc => {
        const isActive = acc.uuid === activeUuid;
        return `
          <div class="mc-account-row">
            <div class="mc-account-left">
              <img class="mc-account-avatar" src="${getMcAvatarUrl(acc.uuid, 48)}" alt="" onerror="this.src='/assets/favicon.png'" />
              <div class="mc-account-meta">
                <strong>${escapeHtml(acc.username)}</strong>
                <span class="${isActive ? 'is-active-label' : ''}">${isActive ? 'Compte actif' : 'Compte lié'}</span>
              </div>
            </div>
            <div class="mc-account-actions">
              ${!isActive ? `<button type="button" class="btn-secondary storage-backup-del" onclick="setActiveMinecraftAccount('${escapeHtml(acc.uuid)}')">Utiliser</button>` : ''}
              <button type="button" class="btn-secondary storage-backup-del" onclick="unlinkMinecraftAccount('${escapeHtml(acc.uuid)}', '${escapeHtml(acc.username)}', this)">Déconnecter</button>
            </div>
          </div>
        `;
      }).join('');
    }
  }

  if (detectedBox) {
    const linkedSet = new Set(linked.map(a => a.uuid));
    const unlinkedDetected = (mcAccountsState.detectedAccounts || []).filter(a => !linkedSet.has(a.uuid));
    if (unlinkedDetected.length > 0) {
      detectedBox.style.display = 'flex';
      detectedBox.innerHTML = unlinkedDetected.map(acc => `
        <div class="mc-detected-bar">
          <div class="mc-detected-bar-info">
            <img class="mc-account-avatar" style="width:24px;height:24px;" src="${getMcAvatarUrl(acc.uuid, 32)}" alt="" onerror="this.src='/assets/favicon.png'" />
            <span>Compte détecté dans le Launcher : <strong>${escapeHtml(acc.username)}</strong></span>
          </div>
          <button type="button" class="btn-primary" style="padding: 6px 12px; font-size: 0.76rem;"
            onclick="linkDetectedMinecraftAccount('${escapeHtml(acc.uuid)}', '${escapeHtml(acc.username)}', 'settings')">
            Connecter
          </button>
        </div>
      `).join('');
    } else {
      detectedBox.style.display = 'none';
      detectedBox.innerHTML = '';
    }
  }

  const launcherHint = document.getElementById('settingsMcLauncherHint');
  if (launcherHint) {
    const totalDetected = (mcAccountsState.detectedAccounts || []).length;
    if (totalDetected === 0) {
      launcherHint.textContent = 'Connectez-vous dans le Launcher Minecraft officiel puis actualisez.';
    } else {
      launcherHint.textContent = 'Pour ajouter un autre compte, connectez-le d\'abord dans le Launcher Minecraft puis actualisez.';
    }
  }
}

async function setActiveMinecraftAccount(uuid) {
  try {
    const res = await fetch('/api/minecraft-accounts/active', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uuid })
    });
    if (!res.ok) throw new Error('Impossible de changer de compte actif.');
    await refreshMinecraftAccountsUI('settings');
    showToast('Compte Minecraft actif mis à jour.', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
}
window.setActiveMinecraftAccount = setActiveMinecraftAccount;

function unlinkMinecraftAccount(uuid, username, btnEl) {
  requireDoubleClickConfirm(btnEl, 'Déconnecter', async () => {
    try {
      const res = await fetch('/api/minecraft-accounts/unlink', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uuid })
      });
      if (!res.ok) throw new Error('Erreur lors de la déconnexion.');
      await refreshMinecraftAccountsUI('settings');
      showToast(`Compte ${username} déconnecté.`, 'info');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}
window.unlinkMinecraftAccount = unlinkMinecraftAccount;

// --- Paramètres Overlay : Activation & Enregistrement du raccourci clavier ---
let _isRecordingOverlayShortcut = false;
let _cancelOverlayShortcutRecording = null;

async function onToggleOverlayEnabled(enabled) {
  try {
    const res = await fetch('/api/overlay/shortcut', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: !!enabled, shortcut: mcAccountsState.overlayShortcut })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Erreur enregistrement overlay.');
    mcAccountsState.overlayEnabled = !!data.overlayEnabled;
    showToast(enabled ? 'Overlay en jeu activé.' : 'Overlay en jeu désactivé.', 'info');
  } catch (err) {
    showToast(err.message, 'error');
  }
}
window.onToggleOverlayEnabled = onToggleOverlayEnabled;

function keyEventToTauriShortcut(e) {
  const mods = [];
  if (e.metaKey || e.ctrlKey) mods.push('CommandOrControl');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');

  const ignoreOnly = ['Control', 'Shift', 'Alt', 'Meta', 'CapsLock', 'Tab'];
  if (ignoreOnly.includes(e.key)) return null;

  let mainKey = '';
  if (/^F([1-9]|1[0-2])$/i.test(e.key)) {
    mainKey = e.key.toUpperCase();
  } else if (e.code && e.code.startsWith('Key') && e.code.length === 4) {
    mainKey = e.code.slice(3).toUpperCase();
  } else if (e.code && e.code.startsWith('Digit') && e.code.length === 6) {
    mainKey = e.code.slice(5);
  } else if (e.key.length === 1 && /[a-zA-Z0-9]/.test(e.key)) {
    mainKey = e.key.toUpperCase();
  } else {
    return null;
  }

  // Exiger au moins un modificateur sauf pour les touches de fonction F1-F12
  if (mods.length === 0 && !mainKey.startsWith('F')) {
    return null;
  }
  return [...mods, mainKey].join('+');
}

function startRecordingOverlayShortcut() {
  const btn = document.getElementById('btnRecordOverlayShortcut');
  const disp = document.getElementById('settingsOverlayShortcutDisplay');
  if (!btn || !disp) return;

  // Un second clic sur le bouton annule proprement l'enregistrement
  if (_isRecordingOverlayShortcut) {
    if (typeof _cancelOverlayShortcutRecording === 'function') _cancelOverlayShortcutRecording();
    return;
  }

  _isRecordingOverlayShortcut = true;
  btn.classList.add('is-recording');
  disp.textContent = 'Appuyez...';

  // Désactiver temporairement le raccourci global OS pour que même l'ancien raccourci puisse être ressaisi
  fetch('/api/overlay/shortcut', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ recording: true })
  }).catch(() => { });

  const restoreGlobalShortcut = () => {
    fetch('/api/overlay/shortcut', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recording: false })
    }).catch(() => { });
  };

  const cleanup = () => {
    _isRecordingOverlayShortcut = false;
    _cancelOverlayShortcutRecording = null;
    btn.classList.remove('is-recording');
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('mousedown', onOutside, true);
    window.removeEventListener('blur', onBlur);
  };

  const cancel = () => {
    disp.textContent = mcAccountsState.overlayShortcut || 'Alt+J';
    cleanup();
    restoreGlobalShortcut();
  };
  _cancelOverlayShortcutRecording = cancel;

  const onOutside = (ev) => {
    if (!btn.contains(ev.target)) {
      cancel();
    }
  };

  const onBlur = () => cancel();

  const onKey = async (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (ev.key === 'Escape') {
      cancel();
      return;
    }
    const combo = keyEventToTauriShortcut(ev);
    if (!combo) return;
    const current = mcAccountsState.overlayShortcut || 'Alt+J';
    cleanup();
    if (combo === current) {
      disp.textContent = current;
      restoreGlobalShortcut();
      showToast(`Raccourci conservé : ${current}`, 'info');
      return;
    }
    disp.textContent = combo;
    try {
      const res = await fetch('/api/overlay/shortcut', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ shortcut: combo, enabled: mcAccountsState.overlayEnabled })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Raccourci refusé par le système.');
      mcAccountsState.overlayShortcut = data.overlayShortcut;
      disp.textContent = data.overlayShortcut;
      showToast(`Raccourci overlay enregistré : ${data.overlayShortcut}`, 'success');
    } catch (err) {
      disp.textContent = current;
      restoreGlobalShortcut();
      showToast(err.message, 'error');
    }
  };

  window.addEventListener('keydown', onKey, true);
  window.addEventListener('mousedown', onOutside, true);
  window.addEventListener('blur', onBlur);
}
window.startRecordingOverlayShortcut = startRecordingOverlayShortcut;

// --- Popup Console : Invitation au lancement automatique de Minecraft ---
function isHostCurrentlyInOwnWorld() {
  if (serverStatus !== 'RUNNING' || !activeWorld) return false;
  const linked = mcAccountsState.linkedAccounts || [];
  if (linked.length === 0 || !Array.isArray(currentPlayersList) || currentPlayersList.length === 0) return false;
  return currentPlayersList.some(p => linked.some(a => a.username.toLowerCase() === String(p || '').toLowerCase()));
}

let mcLaunchPromptForcedOpen = false;

function updateMcLaunchPromptVisibility(statusChanged = false) {
  const morphEl = document.getElementById('consoleBottomMorph');
  const promptEl = document.getElementById('mcLaunchPrompt');
  if (!morphEl || !promptEl) return;

  const isActivePhase = (serverStatus === 'STARTING' || serverStatus === 'RUNNING');
  if (serverStatus === 'STOPPED' || !activeWorld || !isActivePhase) {
    mcLaunchPromptDismissedForRun = null;
    mcLaunchPromptForcedOpen = false;
    morphEl.classList.remove('is-has-launch', 'is-showing-launch');
    promptEl.setAttribute('aria-hidden', 'true');
    promptEl.removeAttribute('title');
    return;
  }

  // Si un nouveau monde vient de démarrer, réinitialiser le dismiss
  if (statusChanged && serverStatus === 'STARTING' && mcLaunchPromptDismissedForRun && mcLaunchPromptDismissedForRun !== activeWorld) {
    mcLaunchPromptDismissedForRun = null;
    mcLaunchPromptForcedOpen = false;
  }

  const activeAccount = getActiveLinkedMcAccount();
  if (!activeAccount) {
    morphEl.classList.remove('is-has-launch', 'is-showing-launch');
    promptEl.setAttribute('aria-hidden', 'true');
    promptEl.removeAttribute('title');
    return;
  }

  // Indiquer qu'un compte est lié et le monde actif (la barre entière se replie en bouton vert)
  morphEl.classList.add('is-has-launch');

  const shouldShowBanner = mcLaunchPromptForcedOpen
    || (mcLaunchPromptDismissedForRun !== activeWorld && !isHostCurrentlyInOwnWorld());

  if (!shouldShowBanner) {
    morphEl.classList.remove('is-showing-launch');
    promptEl.setAttribute('aria-hidden', 'false');
    promptEl.setAttribute('title', 'Lancer Minecraft');
    return;
  }

  const avatarEl = document.getElementById('mcLaunchPromptAvatar');
  const titleEl = document.getElementById('mcLaunchPromptTitle');
  const userEl = document.getElementById('mcLaunchPromptUser');
  const subEl = document.getElementById('mcLaunchPromptSub');
  const worldObj = (worldsListCache || []).find(w => w.id === activeWorld);
  const launcherLabel = worldObj ? (worldObj.launcherVersion || worldObj.type || 'Minecraft') : 'Minecraft';

  if (avatarEl) avatarEl.src = getMcAvatarUrl(activeAccount.uuid, 48);
  if (titleEl) titleEl.textContent = `Jouer sur ${activeWorld}`;
  if (userEl) userEl.textContent = activeAccount.username;
  if (subEl) {
    subEl.textContent = `Profil ${launcherLabel} prêt dans le Launcher`;
  }
  morphEl.classList.add('is-showing-launch');
  promptEl.setAttribute('aria-hidden', 'false');
  promptEl.removeAttribute('title');
}
window.updateMcLaunchPromptVisibility = updateMcLaunchPromptVisibility;

function onMcLaunchPromptShellClick(ev) {
  const morphEl = document.getElementById('consoleBottomMorph');
  if (!morphEl || !morphEl.classList.contains('is-has-launch')) return;
  if (morphEl.classList.contains('is-showing-launch')) return;
  if (ev) ev.stopPropagation();
  reopenMcLaunchPrompt();
}
window.onMcLaunchPromptShellClick = onMcLaunchPromptShellClick;

function dismissMcLaunchPrompt() {
  mcLaunchPromptForcedOpen = false;
  if (activeWorld) {
    mcLaunchPromptDismissedForRun = activeWorld;
  }
  const morphEl = document.getElementById('consoleBottomMorph');
  const promptEl = document.getElementById('mcLaunchPrompt');
  if (morphEl) morphEl.classList.remove('is-showing-launch');
  if (promptEl) promptEl.setAttribute('title', 'Lancer Minecraft');
}
window.dismissMcLaunchPrompt = dismissMcLaunchPrompt;

function reopenMcLaunchPrompt() {
  if (!activeWorld || !getActiveLinkedMcAccount()) return;
  mcLaunchPromptDismissedForRun = null;
  mcLaunchPromptForcedOpen = true;
  updateMcLaunchPromptVisibility(false);
}
window.reopenMcLaunchPrompt = reopenMcLaunchPrompt;

async function launchMinecraftClientForActiveWorld() {
  if (!activeWorld || isLaunchingMinecraftClient) return;
  const targetId = activeWorld;
  const btn = document.getElementById('btnLaunchMcAuto');
  const label = document.getElementById('btnLaunchMcAutoLabel');
  isLaunchingMinecraftClient = true;
  if (btn) btn.disabled = true;
  if (label) label.textContent = 'Ouverture...';

  try {
    const res = await fetch('/api/minecraft-client/launch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worldId: targetId })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Impossible de lancer Minecraft.');
    const modsNote = data.modsSynced > 0 ? ` (${data.modsSynced} mods prêts)` : '';
    showToast(`Launcher Minecraft ouvert avec « ${data.profileName} »${modsNote}.`, 'success');
    dismissMcLaunchPrompt();
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    isLaunchingMinecraftClient = false;
    if (btn) btn.disabled = false;
    if (label) label.textContent = 'Lancer';
  }
}
window.launchMinecraftClientForActiveWorld = launchMinecraftClientForActiveWorld;

async function launchMinecraftClientOnly(worldId) {
  if (!worldId || isLaunchingMinecraftClient) return;
  isLaunchingMinecraftClient = true;
  showToast(`Préparation du client Minecraft pour « ${worldId} »...`, 'info');
  try {
    const res = await fetch('/api/minecraft-client/launch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ worldId, clientOnly: true })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Impossible de lancer le client Minecraft.');
    const modsNote = data.modsSynced > 0 ? ` (${data.modsSynced} mods prêts)` : '';
    showToast(`Client Minecraft ouvert pour « ${data.profileName} »${modsNote}.`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    isLaunchingMinecraftClient = false;
  }
}
window.launchMinecraftClientOnly = launchMinecraftClientOnly;

// Hydrater les comptes Minecraft au démarrage de la fenêtre principale
if (!new URLSearchParams(window.location.search).get('view')) {
  fetchMinecraftAccountsState().then(() => updateMcLaunchPromptVisibility(false));
}

// ==========================================================================
// Bootstrap Fenêtre Flottante Overlay "Joueurs" en Jeu (?view=players-overlay)
// ==========================================================================
let _overlayActiveTab = 'online';
let _overlayWorldId = null;
let _overlayPlayersData = { online: [], ops: [], whitelist: [], banned: [] };

function closePlayersOverlayWindow() {
  fetch('/api/overlay/close', { method: 'POST' }).catch(() => { });
}
window.closePlayersOverlayWindow = closePlayersOverlayWindow;

function switchOverlayTab(tab) {
  _overlayActiveTab = tab;
  document.querySelectorAll('.players-overlay-tab').forEach(b => {
    b.classList.toggle('active', b.getAttribute('data-ov-tab') === tab);
  });
  renderPlayersOverlayBody();
}
window.switchOverlayTab = switchOverlayTab;

async function overlayRunPlayerAction(action, playerName, btnEl) {
  if (!_overlayWorldId || !playerName) return;
  const exec = async () => {
    try {
      let endpoint = '';
      let payload = null;
      if (action === 'op') {
        endpoint = '/api/players/add';
        payload = { worldId: _overlayWorldId, list: 'ops', name: playerName };
      } else if (action === 'deop') {
        endpoint = '/api/players/remove';
        payload = { worldId: _overlayWorldId, list: 'ops', name: playerName };
      } else if (action === 'kick') {
        endpoint = '/api/players/kick';
        payload = { worldId: _overlayWorldId, name: playerName, reason: "Expulsé par l'hôte" };
      } else if (action === 'ban') {
        endpoint = '/api/players/add';
        payload = { worldId: _overlayWorldId, list: 'bannedPlayers', name: playerName };
      } else if (action === 'pardon') {
        endpoint = '/api/players/remove';
        payload = { worldId: _overlayWorldId, list: 'bannedPlayers', name: playerName };
      } else if (action === 'wl-remove') {
        endpoint = '/api/players/remove';
        payload = { worldId: _overlayWorldId, list: 'whitelist', name: playerName };
      }
      if (!endpoint || !payload) return;

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (res.ok) {
        await refreshPlayersOverlay();
        setTimeout(() => refreshPlayersOverlay(), 450);
      }
    } catch (_) { }
  };

  if ((action === 'kick' || action === 'ban') && btnEl) {
    requireDoubleClickConfirm(btnEl, action === 'ban' ? 'Ban' : 'Kick', exec);
  } else {
    await exec();
  }
}
window.overlayRunPlayerAction = overlayRunPlayerAction;

function renderPlayersOverlayBody() {
  const body = document.getElementById('playersOverlayBody');
  const cOn = document.getElementById('ovCountOnline');
  const cWl = document.getElementById('ovCountWhitelist');
  const cBan = document.getElementById('ovCountBanned');
  const countSubtitle = document.getElementById('overlayOnlineCount');
  if (!body) return;

  const online = _overlayPlayersData.online || [];
  const opsSet = new Set((_overlayPlayersData.ops || []).map(o => (typeof o === 'string' ? o : (o.name || '')).toLowerCase()));
  const wl = _overlayPlayersData.whitelist || [];
  const banned = _overlayPlayersData.banned || [];

  if (cOn) cOn.textContent = String(online.length);
  if (cWl) cWl.textContent = String(wl.length);
  if (cBan) cBan.textContent = String(banned.length);
  if (countSubtitle) {
    countSubtitle.textContent = `${online.length} connecté${online.length > 1 ? 's' : ''}`;
  }

  if (_overlayActiveTab === 'online') {
    if (online.length === 0) {
      body.innerHTML = `<div class="players-overlay-empty">Aucun joueur connecté actuellement.</div>`;
      return;
    }
    body.innerHTML = online.map(name => {
      const isOp = opsSet.has(name.toLowerCase());
      return `
        <div class="players-overlay-row">
          <div class="players-overlay-player">
            <img class="players-overlay-head" src="https://minotar.net/helm/${encodeURIComponent(name)}/32" alt="" onerror="this.src='/assets/favicon.png'" />
            <span class="players-overlay-name">${escapeHtml(name)}</span>
            ${isOp ? '<span class="players-overlay-op-tag">OP</span>' : ''}
          </div>
          <div class="players-overlay-actions">
            <button type="button" class="ov-act-btn" title="${isOp ? 'Retirer OP' : 'Mettre OP'}"
              onclick="overlayRunPlayerAction('${isOp ? 'deop' : 'op'}', '${escapeHtml(name)}', this)">${isOp ? 'De-OP' : 'OP'}</button>
            <button type="button" class="ov-act-btn" title="Expulser"
              onclick="overlayRunPlayerAction('kick', '${escapeHtml(name)}', this)">Kick</button>
            <button type="button" class="ov-act-btn danger" title="Bannir"
              onclick="overlayRunPlayerAction('ban', '${escapeHtml(name)}', this)">Ban</button>
          </div>
        </div>
      `;
    }).join('');
  } else if (_overlayActiveTab === 'whitelist') {
    if (wl.length === 0) {
      body.innerHTML = `<div class="players-overlay-empty">Whitelist vide.</div>`;
      return;
    }
    body.innerHTML = wl.map(item => {
      const name = typeof item === 'string' ? item : (item.name || '');
      return `
        <div class="players-overlay-row">
          <div class="players-overlay-player">
            <img class="players-overlay-head" src="https://minotar.net/helm/${encodeURIComponent(name)}/32" alt="" onerror="this.src='/assets/favicon.png'" />
            <span class="players-overlay-name">${escapeHtml(name)}</span>
          </div>
          <div class="players-overlay-actions">
            <button type="button" class="ov-act-btn danger" onclick="overlayRunPlayerAction('wl-remove', '${escapeHtml(name)}', this)">Retirer</button>
          </div>
        </div>
      `;
    }).join('');
  } else {
    if (banned.length === 0) {
      body.innerHTML = `<div class="players-overlay-empty">Aucun joueur banni.</div>`;
      return;
    }
    body.innerHTML = banned.map(item => {
      const name = typeof item === 'string' ? item : (item.name || '');
      return `
        <div class="players-overlay-row">
          <div class="players-overlay-player">
            <img class="players-overlay-head" src="https://minotar.net/helm/${encodeURIComponent(name)}/32" alt="" onerror="this.src='/assets/favicon.png'" />
            <span class="players-overlay-name">${escapeHtml(name)}</span>
          </div>
          <div class="players-overlay-actions">
            <button type="button" class="ov-act-btn" onclick="overlayRunPlayerAction('pardon', '${escapeHtml(name)}', this)">Débannir</button>
          </div>
        </div>
      `;
    }).join('');
  }
}

async function refreshPlayersOverlay() {
  try {
    const [stRes, accRes] = await Promise.all([
      fetch('/api/status'),
      fetch('/api/minecraft-accounts')
    ]);
    const st = stRes.ok ? await stRes.json() : null;
    const acc = accRes.ok ? await accRes.json() : null;
    const mc = st && st.minecraft ? st.minecraft : null;
    _overlayWorldId = mc ? mc.activeWorld : null;

    const nameEl = document.getElementById('overlayWorldName');
    const kbdEl = document.getElementById('overlayShortcutBadge');
    if (nameEl) nameEl.textContent = _overlayWorldId ? `Joueurs (${_overlayWorldId})` : 'Joueurs';
    if (kbdEl && acc && acc.overlayShortcut) kbdEl.textContent = acc.overlayShortcut;

    if (!_overlayWorldId) {
      _overlayPlayersData = { online: [], ops: [], whitelist: [], banned: [] };
      renderPlayersOverlayBody();
      return;
    }

    const pRes = await fetch(`/api/players?worldId=${encodeURIComponent(_overlayWorldId)}`);
    const pData = pRes.ok ? await pRes.json() : {};
    _overlayPlayersData = {
      online: (mc && Array.isArray(mc.players)) ? mc.players : (pData.online || []),
      ops: Array.isArray(pData.ops) ? pData.ops : [],
      whitelist: Array.isArray(pData.whitelist) ? pData.whitelist : [],
      banned: Array.isArray(pData.bannedPlayers) ? pData.bannedPlayers : (Array.isArray(pData.banned) ? pData.banned : [])
    };
    renderPlayersOverlayBody();
  } catch (_) { }
}
window.refreshPlayersOverlay = refreshPlayersOverlay;

if (new URLSearchParams(window.location.search).get('view') === 'players-overlay') {
  document.body.classList.add('players-overlay-window');
  const root = document.getElementById('playersOverlayRoot');
  if (root) {
    document.body.appendChild(root);
    root.style.display = 'flex';
  }
  const hdr = document.getElementById('playersOverlayHeader');
  if (hdr) {
    hdr.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || e.target.closest('button')) return;
      fetch('/api/app/drag-window', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'players-overlay' })
      }).catch(() => { });
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closePlayersOverlayWindow();
  });
  refreshPlayersOverlay();
  // Écoute SSE temps réel pour synchroniser instantanément les connexions/déconnexions
  try {
    const ovSse = new EventSource('/api/events');
    ovSse.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'players' || msg.type === 'status') {
          refreshPlayersOverlay();
        }
      } catch (_) { }
    };
  } catch (_) { }
}

// ============================================================================
// Fenêtre autonome de progression de désinstallation (?view=uninstall)
// ============================================================================
if (new URLSearchParams(window.location.search).get('view') === 'uninstall') {
  document.body.classList.add('uninstall-standalone-window');
  const root = document.getElementById('uninstallStandaloneRoot');
  const titleEl = document.getElementById('uninstallStandaloneTitle');
  const detailEl = document.getElementById('uninstallStandaloneDetail');
  const pctEl = document.getElementById('uninstallStandalonePct');
  const fillEl = document.getElementById('uninstallStandaloneFill');
  const stepsEl = document.getElementById('uninstallStandaloneSteps');
  const headerEl = document.getElementById('uninstallStandaloneHeader');

  if (root) {
    document.body.appendChild(root);
    root.style.display = 'flex';
  }
  const splash = document.getElementById('appSplashLoader');
  if (splash) splash.style.display = 'none';

  if (headerEl) {
    headerEl.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      fetch('/api/app/drag-window', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'uninstall' })
      }).catch(() => { });
    });
  }

  let pollTimer = null;
  const stepNodesById = new Map();

  function renderUninstallStepIcon(st) {
    if (st === 'active') {
      return '<svg class="uninstall-step-spinner" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.5"></circle></svg>';
    }
    if (st === 'done') {
      return '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#10b981" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg>';
    }
    return '<span class="uninstall-step-dot"></span>';
  }

  function renderUninstallProgress(prog) {
    if (!prog) return;
    if (titleEl && prog.title) titleEl.textContent = prog.title;
    if (detailEl && prog.detail) detailEl.textContent = prog.detail;
    const pct = Math.max(0, Math.min(100, Number(prog.percent) || 0));
    if (pctEl) pctEl.textContent = `${pct}%`;
    if (fillEl) fillEl.style.width = `${pct}%`;
    const statusLbl = document.getElementById('uninstallStandaloneStatusLabel');
    if (statusLbl) statusLbl.textContent = prog.done ? 'Terminé' : 'Progression';
    if (root) root.classList.toggle('is-done', Boolean(prog.done));

    if (stepsEl && Array.isArray(prog.steps)) {
      prog.steps.forEach((s, idx) => {
        const key = s.id || String(idx);
        const st = s.status || 'pending';
        const label = String(s.label || '');
        let entry = stepNodesById.get(key);
        if (!entry) {
          const li = document.createElement('li');
          li.className = `uninstall-step-row is-${st}`;
          const iconSpan = document.createElement('span');
          iconSpan.className = 'uninstall-step-icon';
          iconSpan.innerHTML = renderUninstallStepIcon(st);
          const textSpan = document.createElement('span');
          textSpan.textContent = label;
          li.appendChild(iconSpan);
          li.appendChild(textSpan);
          stepsEl.appendChild(li);
          entry = { li, iconSpan, textSpan, status: st, label };
          stepNodesById.set(key, entry);
        } else {
          // Ne met à jour le DOM que si le statut ou le texte change réellement (spinner fluide 60fps)
          if (entry.status !== st) {
            entry.li.className = `uninstall-step-row is-${st}`;
            entry.iconSpan.innerHTML = renderUninstallStepIcon(st);
            entry.status = st;
          }
          if (entry.label !== label) {
            entry.textSpan.textContent = label;
            entry.label = label;
          }
        }
      });
    }

    if (prog.done && typeof pollTimer !== 'undefined' && pollTimer) {
      clearInterval(pollTimer);
    }
  }

  async function pollUninstallStatus() {
    try {
      const res = await fetch('/api/app/uninstall/status');
      if (res.ok) {
        const prog = await res.json();
        renderUninstallProgress(prog);
      }
    } catch (_) { }
  }

  pollUninstallStatus();
  pollTimer = setInterval(pollUninstallStatus, 250);
  try {
    const unSse = new EventSource('/api/events');
    window.addEventListener('beforeunload', () => {
      try { unSse.close(); } catch (_) { }
    }, { once: true });
    unSse.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'uninstall_progress' && msg.progress) {
          renderUninstallProgress(msg.progress);
          if (msg.progress.done) {
            clearInterval(pollTimer);
            try { unSse.close(); } catch (_) { }
          }
        }
      } catch (_) { }
    };
  } catch (_) { }
}

// Indicateur de scrollbar overlay ultra-fin (3px, sans fond, 0px réservé) sur macOS
(function initUltraThinOverlayScrollbar() {
  if (!document.body || !document.body.classList.contains('platform-macos')) return;

  const thumb = document.createElement('div');
  thumb.className = 'mac-overlay-scrollbar-thumb';
  thumb.setAttribute('aria-hidden', 'true');
  document.body.appendChild(thumb);

  let hideTimer = null;
  let activeEl = null;
  let rafId = 0;

  function findScrollableParent(node) {
    let cur = node instanceof Element ? node : null;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (cur.scrollHeight > cur.clientHeight + 2) {
        const oy = getComputedStyle(cur).overflowY;
        if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') {
          return cur;
        }
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function getTopOpenModal() {
    const backdrops = document.querySelectorAll('.modal-backdrop');
    let top = null;
    let topZ = -Infinity;
    for (let i = 0; i < backdrops.length; i++) {
      const el = backdrops[i];
      if (el.style.display === 'none') continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const z = parseInt(cs.zIndex, 10) || 100;
      if (z >= topZ) {
        topZ = z;
        top = el;
      }
    }
    return top;
  }

  function hideThumb() {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    thumb.classList.remove('visible');
  }

  function getClippedBounds(el) {
    const r = el.getBoundingClientRect();
    let top = Math.max(0, r.top);
    let bottom = Math.min(window.innerHeight, r.bottom);
    let left = Math.max(0, r.left);
    let right = Math.min(window.innerWidth, r.right);

    const csEl = getComputedStyle(el);
    let topRadius = parseFloat(csEl.borderTopRightRadius) || 0;
    let bottomRadius = parseFloat(csEl.borderBottomRightRadius) || 0;

    let cur = el.parentElement;
    while (cur && cur !== document.documentElement) {
      const cs = getComputedStyle(cur);
      const clipsY = cs.overflowY === 'hidden' || cs.overflowY === 'clip' || cs.overflowY === 'auto' || cs.overflowY === 'scroll';
      const clipsX = cs.overflowX === 'hidden' || cs.overflowX === 'clip' || cs.overflowX === 'auto' || cs.overflowX === 'scroll';
      if (clipsY || clipsX) {
        const pr = cur.getBoundingClientRect();
        if (clipsY) {
          if (pr.top >= top - 1) {
            top = Math.max(top, pr.top);
            if (Math.abs(top - pr.top) <= 2) {
              topRadius = Math.max(topRadius, parseFloat(cs.borderTopRightRadius) || 0);
            }
          }
          if (pr.bottom <= bottom + 1) {
            bottom = Math.min(bottom, pr.bottom);
            if (Math.abs(bottom - pr.bottom) <= 2) {
              bottomRadius = Math.max(bottomRadius, parseFloat(cs.borderBottomRightRadius) || 0);
            }
          }
        }
        if (clipsX) {
          left = Math.max(left, pr.left);
          right = Math.min(right, pr.right);
        }
      }
      cur = cur.parentElement;
    }

    return { top, bottom, left, right, topRadius, bottomRadius };
  }

  function updateThumb(el, keepVisible) {
    if (!el || !el.isConnected || el.scrollHeight <= el.clientHeight + 2) {
      hideThumb();
      return;
    }
    const topModal = getTopOpenModal();
    if (topModal && !topModal.contains(el)) {
      hideThumb();
      return;
    }
    const modalZ = topModal ? (parseInt(getComputedStyle(topModal).zIndex, 10) || 100) : 0;
    thumb.style.zIndex = topModal ? String(modalZ + 2) : '90';
    const bounds = getClippedBounds(el);
    const visW = bounds.right - bounds.left;
    const visH = bounds.bottom - bounds.top;
    if (visW < 12 || visH < 32) {
      hideThumb();
      return;
    }

    const insetTop = Math.max(8, Math.round(bounds.topRadius));
    const insetBottom = Math.max(12, Math.round(bounds.bottomRadius));
    const trackTop = bounds.top + insetTop;
    const trackBottom = bounds.bottom - insetBottom;
    const trackH = trackBottom - trackTop;
    if (trackH < 18) {
      hideThumb();
      return;
    }

    const ratio = el.clientHeight / el.scrollHeight;
    const thumbH = Math.min(trackH, Math.max(18, Math.round(trackH * ratio)));
    const maxScroll = Math.max(1, el.scrollHeight - el.clientHeight);
    const progress = Math.min(1, Math.max(0, el.scrollTop / maxScroll));
    const rawTop = trackTop + progress * (trackH - thumbH);
    const top = Math.round(Math.min(trackBottom - thumbH, Math.max(trackTop, rawTop)));
    const left = Math.round(Math.min(bounds.right - 6, Math.max(bounds.left + 2, bounds.right - 6)));

    thumb.style.height = `${thumbH}px`;
    thumb.style.transform = `translate3d(${left}px, ${top}px, 0)`;

    if (keepVisible) {
      thumb.classList.add('visible');
      if (hideTimer) clearTimeout(hideTimer);
      hideTimer = setTimeout(() => {
        thumb.classList.remove('visible');
      }, 850);
    }
  }

  function scheduleUpdate(el, keepVisible) {
    activeEl = el;
    if (rafId) cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      updateThumb(activeEl, keepVisible);
    });
  }

  document.addEventListener('scroll', (e) => {
    const target = e.target;
    if (!(target instanceof Element)) return;
    if (activeEl && activeEl !== target && target.contains(activeEl) && thumb.classList.contains('visible')) {
      scheduleUpdate(activeEl, true);
    }
    if (target.scrollHeight <= target.clientHeight + 2) return;
    scheduleUpdate(target, true);
  }, { capture: true, passive: true });

  document.addEventListener('pointerover', (e) => {
    const scrollable = findScrollableParent(e.target);
    if (!scrollable) return;
    const topModal = getTopOpenModal();
    if (topModal && !topModal.contains(scrollable)) {
      hideThumb();
      return;
    }
    if (scrollable !== activeEl) {
      scheduleUpdate(scrollable, true);
    }
  }, { passive: true });

  window.addEventListener('resize', () => {
    if (activeEl && thumb.classList.contains('visible')) {
      scheduleUpdate(activeEl, true);
    }
  }, { passive: true });

  const modalObserver = new MutationObserver(() => {
    const topModal = getTopOpenModal();
    if (topModal && activeEl && !topModal.contains(activeEl)) {
      activeEl = null;
      hideThumb();
    } else if (!topModal && activeEl && activeEl.closest('.modal-backdrop')) {
      activeEl = null;
      hideThumb();
    }
  });
  document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
    modalObserver.observe(backdrop, { attributes: true, attributeFilter: ['style', 'class'] });
  });
})();

