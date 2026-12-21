/**
 * Site Cubirium : téléchargements et changelog GitHub
 */

document.addEventListener("DOMContentLoaded", () => {
  initCleanScrollNavigation();
  initOsDetection();
  fetchReleases();
});

/**
 * Défilement fluide natif du navigateur
 */
function smoothScrollTo(targetY) {
  window.scrollTo({ top: targetY, behavior: "smooth" });
}

/**
 * Navigation fluide sans aucun '#' dans la barre d'adresse
 */
function initCleanScrollNavigation() {
  // Supprimer tout hash résiduel dès le chargement
  if (window.location.hash) {
    history.replaceState(null, "", window.location.pathname + window.location.search);
  }

  window.addEventListener("hashchange", (e) => {
    e.preventDefault();
    history.replaceState(null, "", window.location.pathname + window.location.search);
  });

  document.querySelectorAll('a[href^="#"]').forEach((anchor) => {
    anchor.addEventListener("click", (e) => {
      e.preventDefault();
      const href = anchor.getAttribute("href");
      if (!href || href === "#") {
        smoothScrollTo(0);
        return;
      }

      const targetId = href.replace(/^#/, "");
      const targetEl = document.getElementById(targetId);
      if (targetEl) {
        const nav = document.querySelector(".navbar");
        const navHeight = nav ? nav.offsetHeight : 64;
        const currentY = window.scrollY || window.pageYOffset || 0;
        const targetPos = Math.max(0, targetEl.getBoundingClientRect().top + currentY - navHeight - 16);
        smoothScrollTo(targetPos);
      }
    });
  });
}

/**
 * Détection de l'OS pour mettre en avant le bon installeur
 */
function initOsDetection() {
  const ua = navigator.userAgent || "";
  const platform = navigator.platform || "";
  const isWindows = /Win/i.test(platform) || /Windows/i.test(ua);
  const isMac = /Mac/i.test(platform) || /Macintosh/i.test(ua);

  const btnMac = document.getElementById("btn-download-mac");
  const btnWin = document.getElementById("btn-download-win");
  const group = document.getElementById("download-buttons-group");

  if (!btnMac || !btnWin || !group) return;

  if (isWindows) {
    // Inverser l'ordre et le style pour privilégier Windows
    btnWin.className = "download-btn download-btn--primary";
    btnMac.className = "download-btn download-btn--secondary";
    group.insertBefore(btnWin, btnMac);
  } else if (isMac) {
    btnMac.className = "download-btn download-btn--primary";
    btnWin.className = "download-btn download-btn--secondary";
  }

  // Synchroniser l'URL de téléchargement direct du header selon l'OS
  const headerBtn = document.getElementById("header-download-btn");
  if (headerBtn) {
    headerBtn.href = isWindows
      ? "https://github.com/Gabriel-Jagueneau/Cubirium/releases/latest/download/win-Cubirium.exe"
      : "https://github.com/Gabriel-Jagueneau/Cubirium/releases/latest/download/mac-Cubirium.pkg";
  }
}

/**
 * Récupération dynamique et mise en cache des releases depuis l'API GitHub
 * (1 seul appel partagé entre toutes les pages via localStorage + ETag).
 */
const RELEASES_CACHE_KEY = "cubirium_gh_releases_v1";
const RELEASES_CACHE_TTL_MS = 15 * 60 * 1000;
const MOJANG_CACHE_KEY = "cubirium_mojang_latest_v1";
const MOJANG_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
let inFlightReleasesPromise = null;

function readJsonCache(key) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

function writeJsonCache(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (_) {}
}

async function fetchReleasesShared(needFullList) {
  const cached = readJsonCache(RELEASES_CACHE_KEY);
  const now = Date.now();
  if (cached && Array.isArray(cached.data) && cached.data.length > 0 && (now - (cached.ts || 0) < RELEASES_CACHE_TTL_MS)) {
    if (!needFullList || cached.isFullList) {
      return { releases: cached.data, fromCache: true };
    }
  }

  if (inFlightReleasesPromise) return inFlightReleasesPromise;

  const apiUrl = needFullList
    ? "https://api.github.com/repos/Gabriel-Jagueneau/Cubirium/releases"
    : "https://api.github.com/repos/Gabriel-Jagueneau/Cubirium/releases/latest";

  inFlightReleasesPromise = (async () => {
    const headers = { Accept: "application/vnd.github.v3+json" };
    if (cached && cached.etag && cached.url === apiUrl) {
      headers["If-None-Match"] = cached.etag;
    }

    const res = await fetch(apiUrl, { headers });
    if (res.status === 304 && cached && Array.isArray(cached.data)) {
      cached.ts = Date.now();
      writeJsonCache(RELEASES_CACHE_KEY, cached);
      return { releases: cached.data, fromCache: true };
    }
    if (!res.ok) {
      // Repli sur le cache expiré plutôt que d'afficher une erreur si rate-limité
      if (cached && Array.isArray(cached.data) && cached.data.length > 0) {
        return { releases: cached.data, fromCache: true };
      }
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const raw = await res.json();
    const list = Array.isArray(raw) ? raw : (raw && raw.tag_name ? [raw] : []);
    if (list.length > 0) {
      writeJsonCache(RELEASES_CACHE_KEY, {
        ts: Date.now(),
        etag: res.headers.get("ETag") || "",
        url: apiUrl,
        isFullList: needFullList,
        data: list
      });
    }
    return { releases: list, fromCache: false };
  })().finally(() => {
    inFlightReleasesPromise = null;
  });

  return inFlightReleasesPromise;
}

async function fetchReleases() {
  const container = document.getElementById("changelog-container");
  const needFullList = Boolean(container);

  // Hydratation immédiate depuis le cache si disponible pour éviter tout scintillement
  const cached = readJsonCache(RELEASES_CACHE_KEY);
  if (cached && Array.isArray(cached.data) && cached.data.length > 0) {
    updateHeaderVersions(cached.data[0]);
    if (container && cached.isFullList) {
      renderReleases(cached.data, container);
    }
  }

  if (container && (!cached || !cached.isFullList)) {
    container.innerHTML = `
      <div class="changelog-loading">
        <div class="spinner"></div>
        <span>Chargement des versions depuis GitHub...</span>
      </div>
    `;
  }

  try {
    const { releases } = await fetchReleasesShared(needFullList);
    if (!Array.isArray(releases) || releases.length === 0) {
      if (container) {
        renderError(
          container,
          "Aucune version n'est actuellement publiée sur GitHub.",
          false
        );
      }
      return;
    }

    updateHeaderVersions(releases[0]);
    if (container) {
      renderReleases(releases, container);
    }
  } catch (err) {
    console.warn("Erreur réseau GitHub API :", err);
    if (!container) return;
    if (err && (err.status === 403 || err.status === 429)) {
      renderError(
        container,
        "Limite de requêtes GitHub atteinte. Réessayez dans quelques minutes ou ouvrez directement la page GitHub Releases.",
        true
      );
    } else if (err && err.status) {
      renderError(
        container,
        `Impossible de charger les versions depuis GitHub (HTTP ${err.status}).`,
        false
      );
    } else {
      renderError(
        container,
        "Impossible de joindre GitHub pour récupérer les versions.",
        false
      );
    }
  }
}

/**
 * Affiche un message d'erreur sobre et clair si GitHub est inaccessible ou rate-limité
 */
function renderError(container, message, isRateLimit = false) {
  if (!container) return;

  const title = isRateLimit
    ? "Limite de requêtes atteinte (Rate Limit)"
    : "Chargement impossible";

  container.innerHTML = `
    <div class="changelog-error">
      <div class="changelog-error__icon">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="10"></circle>
          <line x1="12" y1="8" x2="12" y2="12"></line>
          <line x1="12" y1="16" x2="12.01" y2="16"></line>
        </svg>
      </div>
      <h3 class="changelog-error__title">${escapeHtml(title)}</h3>
      <p class="changelog-error__text">${escapeHtml(message)}</p>
      <div class="changelog-error__actions">
        <a href="https://github.com/Gabriel-Jagueneau/Cubirium/releases" target="_blank" rel="noopener noreferrer" class="btn btn--secondary btn--compact">
          <span>Ouvrir GitHub Releases</span>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path>
            <polyline points="15 3 21 3 21 9"></polyline>
            <line x1="10" y1="14" x2="21" y2="3"></line>
          </svg>
        </a>
        <button type="button" class="btn btn--primary btn--compact" id="btn-retry-releases">
          <span>Réessayer</span>
        </button>
      </div>
    </div>
  `;

  const retryBtn = document.getElementById("btn-retry-releases");
  if (retryBtn) {
    retryBtn.addEventListener("click", () => {
      fetchReleases();
    });
  }
}

/**
 * Met à jour les libellés de version dans le Hero et la barre de navigation
 */
function updateHeaderVersions(latestRelease) {
  if (!latestRelease) return;
  const version = latestRelease.tag_name || "v2.0.1";

  const navBadge = document.getElementById("nav-version-badge");
  const heroBadge = document.getElementById("hero-badge-text");
  const heroVersion = document.getElementById("hero-version-text");

  if (navBadge) navBadge.textContent = version;
  if (heroBadge) heroBadge.textContent = `Dernière version ${version} disponible`;
  if (heroVersion) heroVersion.textContent = version;

  // Mise à jour éventuelle des liens de téléchargement hero et header
  const btnMac = document.getElementById("btn-download-mac");
  const btnWin = document.getElementById("btn-download-win");
  const headerBtn = document.getElementById("header-download-btn");

  if (latestRelease.assets && latestRelease.assets.length > 0) {
    const macAsset = latestRelease.assets.find(a => /\.pkg$/i.test(a.name) || /mac.*\.dmg$/i.test(a.name));
    const winAsset = latestRelease.assets.find(a => /\.exe$/i.test(a.name) || /\.msi$/i.test(a.name));

    window.latestReleaseAssets = { mac: macAsset, win: winAsset };

    const safeHref = (u) => (typeof u === "string" && /^https:\/\//i.test(u)) ? u : "";
    if (macAsset && btnMac && safeHref(macAsset.browser_download_url)) btnMac.href = safeHref(macAsset.browser_download_url);
    if (winAsset && btnWin && safeHref(winAsset.browser_download_url)) btnWin.href = safeHref(winAsset.browser_download_url);

    if (headerBtn) {
      const isWindows = /Win/i.test(navigator.platform || navigator.userAgent || "");
      if (isWindows && winAsset && safeHref(winAsset.browser_download_url)) headerBtn.href = safeHref(winAsset.browser_download_url);
      if (!isWindows && macAsset && safeHref(macAsset.browser_download_url)) headerBtn.href = safeHref(macAsset.browser_download_url);
    }
  }
}

/**
 * Crée le bloc DOM d'une carte de version
 */
function createReleaseCard(rel, isLatest) {
  const card = document.createElement("article");
  card.className = `release-card ${isLatest ? "release-card--latest" : ""}`;

  const dateStr = formatDate(rel.published_at);
  const tagName = rel.tag_name || "Version";

  // Parsing du corps du changelog
  const formattedBody = formatMarkdownBody(rel.body || "Aucune note de version spécifiée.");

  // Assets et téléchargements
  const downloadsHtml = renderReleaseDownloads(rel);

  card.innerHTML = `
    <div class="release-card__header">
      <div class="release-card__tag-group">
        <span class="release-tag">${escapeHtml(tagName)}</span>
        ${isLatest ? '<span class="release-badge-latest">Dernière version</span>' : ""}
      </div>
      <time class="release-date" datetime="${escapeHtml(String(rel.published_at || ""))}">${escapeHtml(String(dateStr || ""))}</time>
    </div>

    <div class="release-card__body">
      ${formattedBody}
    </div>

    <div class="release-card__downloads">
      ${downloadsHtml}
    </div>
  `;

  return card;
}

/**
 * Génère le HTML pour chaque version en masquant les anciennes versions
 */
function renderReleases(releases, container) {
  if (!container) return;

  container.innerHTML = "";

  if (releases.length === 0) return;

  // Affichage immédiat de la toute dernière version
  const latestCard = createReleaseCard(releases[0], true);
  container.appendChild(latestCard);

  // S'il n'y a pas d'anciennes versions, pas besoin de bouton
  if (releases.length <= 1) return;

  // Conteneur de portée pour le bouton sticky (sous la dernière version, jusqu'en bas des anciennes)
  const olderScope = document.createElement("div");
  olderScope.className = "changelog-older-scope";

  // Conteneur des anciennes versions (cachées par défaut)
  const olderContainer = document.createElement("div");
  olderContainer.className = "changelog-older-versions";
  olderContainer.id = "changelog-older-versions";
  olderContainer.hidden = true;

  for (let i = 1; i < releases.length; i++) {
    const card = createReleaseCard(releases[i], false);
    olderContainer.appendChild(card);
  }

  olderScope.appendChild(olderContainer);

  // Bouton pour afficher / masquer toutes les versions
  const toggleWrap = document.createElement("div");
  toggleWrap.className = "changelog-toggle-wrap";

  const toggleBtn = document.createElement("button");
  toggleBtn.type = "button";
  toggleBtn.className = "btn btn--secondary btn--toggle-versions";
  toggleBtn.id = "btn-toggle-versions";
  toggleBtn.innerHTML = `
    <span class="btn-toggle-text">Montrer toutes les versions</span>
    <svg class="icon-chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <polyline points="6 9 12 15 18 9"></polyline>
    </svg>
  `;

  let isExpanded = false;

  const toggleOlderVersions = (forceExpand = null) => {
    isExpanded = forceExpand !== null ? forceExpand : !isExpanded;
    olderContainer.hidden = !isExpanded;
    toggleBtn.classList.toggle("is-expanded", isExpanded);
    toggleWrap.classList.toggle("is-expanded", isExpanded);
    const textSpan = toggleBtn.querySelector(".btn-toggle-text");
    if (textSpan) {
      textSpan.textContent = isExpanded ? "Masquer les anciennes versions" : "Montrer toutes les versions";
    }
  };

  toggleBtn.addEventListener("click", () => {
    const wasExpanded = isExpanded;
    toggleOlderVersions();
    if (wasExpanded) {
      // Après fermeture, ajuste juste assez le scroll pour garder le bouton en bas de l'écran
      const rect = toggleWrap.getBoundingClientRect();
      const targetY = Math.max(0, window.scrollY + rect.bottom - window.innerHeight + 24);
      if (window.scrollY > targetY) {
        window.scrollTo({ top: targetY, behavior: "smooth" });
      }
    }
  });

  toggleWrap.appendChild(toggleBtn);
  olderScope.appendChild(toggleWrap);
  container.appendChild(olderScope);

  // Clic sur le raccourci du footer "Toutes les versions" : déroule automatiquement (attaché une seule fois)
  document.querySelectorAll('a[href="#changelog"]').forEach((link) => {
    if (link.dataset.changelogExpandBound) return;
    link.dataset.changelogExpandBound = "1";
    link.addEventListener("click", () => {
      if (!isExpanded) {
        toggleOlderVersions(true);
      }
    });
  });
}

/**
 * Génère les boutons de téléchargement d'une version donnée
 */
function renderReleaseDownloads(rel) {
  const assets = rel.assets || [];
  let html = "";
  const safeUrl = (u) => (typeof u === "string" && /^https:\/\//i.test(u)) ? escapeHtml(u) : "";

  const macAsset = assets.find(a => /\.pkg$/i.test(a.name) || /mac.*\.dmg$/i.test(a.name));
  const winAsset = assets.find(a => /\.exe$/i.test(a.name) || /\.msi$/i.test(a.name));

  if (macAsset && safeUrl(macAsset.browser_download_url)) {
    html += `
      <a href="${safeUrl(macAsset.browser_download_url)}" class="release-download-link" title="Télécharger pour macOS">
        <svg viewBox="0 0 20 20" width="16" height="16" fill="currentColor">
          <path fill-rule="evenodd" d="M3 17a1 1 0 011-1h12a1 1 0 110 2H4a1 1 0 01-1-1zm3.293-7.707a1 1 0 011.414 0L9 10.586V3a1 1 0 112 0v7.586l1.293-1.293a1 1 0 111.414 1.414l-3 3a1 1 0 01-1.414 0l-3-3a1 1 0 010-1.414z" clip-rule="evenodd"/>
        </svg>
        <span>macOS (${escapeHtml(formatBytes(macAsset.size))})</span>
      </a>
    `;
  }

  if (winAsset && safeUrl(winAsset.browser_download_url)) {
    html += `
      <a href="${safeUrl(winAsset.browser_download_url)}" class="release-download-link" title="Télécharger pour Windows">
        <svg viewBox="0 0 20 20" width="16" height="16" fill="currentColor">
          <path fill-rule="evenodd" d="M3 17a1 1 0 011-1h12a1 1 0 110 2H4a1 1 0 01-1-1zm3.293-7.707a1 1 0 011.414 0L9 10.586V3a1 1 0 112 0v7.586l1.293-1.293a1 1 0 111.414 1.414l-3 3a1 1 0 01-1.414 0l-3-3a1 1 0 010-1.414z" clip-rule="evenodd"/>
        </svg>
        <span>Windows (${escapeHtml(formatBytes(winAsset.size))})</span>
      </a>
    `;
  }

  // Code source
  const zipUrl = safeUrl(rel.zipball_url || `https://github.com/Gabriel-Jagueneau/Cubirium/archive/refs/tags/${encodeURIComponent(rel.tag_name || "")}.zip`);
  if (zipUrl) {
    html += `
      <a href="${zipUrl}" class="release-download-link" title="Code source ZIP">
        <svg viewBox="0 0 20 20" width="15" height="15" fill="currentColor">
          <path fill-rule="evenodd" d="M4 4a2 2 0 012-2h4.586A2 2 0 0112 2.586L15.414 6A2 2 0 0116 7.414V16a2 2 0 01-2 2H6a2 2 0 01-2-2V4z" clip-rule="evenodd"/>
        </svg>
        <span>Code source (.zip)</span>
      </a>
    `;
  }

  // Lien vers la page GitHub
  if (rel.html_url && safeUrl(rel.html_url)) {
    html += `
      <a href="${safeUrl(rel.html_url)}" target="_blank" rel="noopener noreferrer" class="release-download-link" title="Voir sur GitHub">
        <span>Voir sur GitHub →</span>
      </a>
    `;
  }

  return html;
}

/**
 * Formatage Markdown simple en HTML pour le corps de la release
 */
function formatMarkdownBody(text) {
  if (!text || typeof text !== "string") return "";
  const lines = text.split(/\r?\n/);
  let html = "";
  let inList = false;

  const flushList = () => {
    if (inList === "ul") {
      html += "</ul>";
      inList = false;
    } else if (inList === "ol") {
      html += "</ol>";
      inList = false;
    }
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
      html += `<h${level}>${formatInline(headerMatch[2])}</h${level}>`;
      continue;
    }

    // Puces ordonnées (1. , 2. )
    const numMatch = trimmed.match(/^(\d+)\.\s+(.*)$/);
    if (numMatch) {
      if (inList !== "ol") {
        flushList();
        html += "<ol>";
        inList = "ol";
      }
      html += `<li>${formatInline(numMatch[2])}</li>`;
      continue;
    }

    // Puces non-ordonnées (-, *, •)
    const listMatch = trimmed.match(/^[-*•]\s*(.*)$/);
    if (listMatch) {
      // Titre secondaire en gras seul (ex: "- **Catégorie** :") : affiché comme sous-titre sans pastille
      const subHeadingMatch = listMatch[1].match(/^\*\*([^*]+)\*\*\s*:?\s*$/);
      if (subHeadingMatch) {
        flushList();
        html += `<h4 class="changelog-subheading">${formatInline(subHeadingMatch[1].trim())}</h4>`;
        continue;
      }
      if (inList !== "ul") {
        flushList();
        html += "<ul>";
        inList = "ul";
      }
      html += `<li>${formatInline(listMatch[1])}</li>`;
      continue;
    }

    flushList();
    html += `<p style="margin-bottom: 8px;">${formatInline(trimmed)}</p>`;
  }

  flushList();
  return html;
}

function formatInline(str) {
  let out = escapeHtml(str);
  // Liens [texte](url)
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  // `code`
  out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
  // **gras**
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  // *italique*
  out = out.replace(/(^|[^*])\*([^*]+)\*([^*]|$)/g, "$1<em>$2</em>$3");
  return out;
}

function formatDate(isoString) {
  if (!isoString) return "";
  try {
    const date = new Date(isoString);
    return date.toLocaleDateString("fr-FR", {
      day: "numeric",
      month: "long",
      year: "numeric"
    });
  } catch {
    return isoString;
  }
}

function formatBytes(bytes) {
  if (!bytes || bytes === 0) return "Direct";
  const k = 1024;
  const sizes = ["o", "Ko", "Mo", "Go"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + " " + sizes[i];
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}



/**
 * Cadre légal : Modal interactif pour Politique de confidentialité, CGU et Mentions légales
 */
const LEGAL_CONTENTS = {
  privacy: {
    title: "Politique de confidentialité",
    html: `
      <p>Cubirium est conçu pour garder vos données sur votre ordinateur. L'application n'intègre aucun traceur publicitaire, aucune télémétrie et ne revend aucune information.</p>
      <ul>
        <li><strong>Données locales :</strong> Vos mondes Minecraft, mods, sauvegardes, paramètres et préférences d'affichage (cartes épinglées, repliées et ordre) restent uniquement sur votre disque.</li>
        <li><strong>Comptes Minecraft :</strong> Si vous associez un compte, Cubirium lit localement la liste des comptes déjà connectés dans votre Launcher Minecraft officiel. Aucun mot de passe Microsoft ni jeton de compte n'est demandé ni envoyé vers un serveur tiers.</li>
        <li><strong>Overlay en jeu :</strong> Le raccourci clavier et la fenêtre d'overlay fonctionnent entièrement en local, sans capture d'écran ni envoi de données.</li>
        <li><strong>Adresses <code>*.cubirium.fr</code> et conservation :</strong> Votre IP personnelle n'est jamais affichée publiquement ni exposée aux joueurs. À la désinstallation, votre adresse est libérée immédiatement sauf si vous choisissez de la réserver 30 jours pour une prochaine installation (elle expire ensuite automatiquement).</li>
        <li><strong>Protection du relais :</strong> Pour bloquer les abus et attaques réseau, le relais conserve au maximum 30 jours quatre indicateurs techniques par IP (nombre de connexions, volume transféré, nombre de blocages anti-abus et dernière activité), sans jamais enregistrer le contenu des paquets Minecraft ni les messages du chat.</li>
        <li><strong>Suppression :</strong> Vous pouvez supprimer vos mondes, sauvegardes, réglages ou les données d'un joueur à tout moment depuis l'application, ou demander le déblocage/retrait d'un domaine.</li>
      </ul>
    `
  },
  terms: {
    title: "Conditions d'utilisation",
    html: `
      <p>Cubirium est gratuit et ouvert pour un usage privé. En utilisant l'application ou le relais <code>cubirium.fr</code>, vous acceptez les règles suivantes :</p>
      <ul>
        <li><strong>Respect des règles Mojang :</strong> Les serveurs créés avec Cubirium (Vanilla, Crossplay ou Moddés) doivent respecter l'EULA et les conditions de Mojang Studios / Microsoft.</li>
        <li><strong>Responsabilité de l'hôte :</strong> Vous êtes responsable des contenus hébergés sur vos mondes et de la modération des joueurs (liste blanche, opérateurs, bannissements).</li>
        <li><strong>Utilisation raisonnable du relais :</strong> Le relais est prévu pour jouer entre amis (jusqu'à 100 joueurs simultanés). Les scans automatisés, la saturation réseau et toute tentative d'intrusion ou de détournement sont interdits.</li>
        <li><strong>Modération et suspension :</strong> L'administrateur du relais peut bloquer temporairement ou définitivement une adresse IP ou un sous-domaine en cas d'abus constaté.</li>
        <li><strong>Réservation des adresses :</strong> Un sous-domaine réservé lors d'une désinstallation est gardé 30 jours maximum. Au-delà, il redevient disponible pour les autres utilisateurs.</li>
      </ul>
    `
  },
  notices: {
    title: "Mentions légales",
    html: `
      <p>Cubirium est un logiciel open source développé et maintenu par <strong>Gabriel Jagueneau</strong>.</p>
      <ul>
        <li><strong>Licence :</strong> Code source publié sous licence MIT sur <a href="https://github.com/Gabriel-Jagueneau/Cubirium" target="_blank" rel="noopener noreferrer">GitHub</a>. Le nom, le logo et l'interface restent la propriété de leur auteur.</li>
        <li><strong>Services tiers :</strong> Minecraft est une marque déposée de Mojang Synergies AB / Microsoft Corporation. Cubirium est un projet indépendant, non affilié à Mojang ou Microsoft. Les mises à jour et numéros de version sont récupérés depuis l'API publique GitHub.</li>
        <li><strong>Éditeur et contact :</strong> Gabriel Jagueneau (<a href="https://gjagueneau.fr" target="_blank" rel="noopener noreferrer">gjagueneau.fr</a>), site : <a href="https://cubirium.fr" target="_blank" rel="noopener noreferrer">cubirium.fr</a>.</li>
      </ul>
    `
  }
};

const LEGAL_PATH_TO_TYPE = {
  "/confidentialite": "privacy",
  "/conditions": "terms",
  "/mentions-legales": "notices"
};

const LEGAL_TYPE_TO_PATH = {
  privacy: "/confidentialite",
  terms: "/conditions",
  notices: "/mentions-legales"
};

const INITIAL_LEGAL_BASE_PATH = window.location.pathname;
const IS_SUBPATH_PREVIEW = /^\/.+\/website(\/|$)/.test(INITIAL_LEGAL_BASE_PATH);

function openLegalModal(type, updateUrl = true) {
  const content = LEGAL_CONTENTS[type];
  if (!content) return;
  const overlay = document.getElementById("legalModalOverlay");
  const title = document.getElementById("legalModalTitle");
  const body = document.getElementById("legalModalBody");
  if (title) title.textContent = content.title;
  if (body) body.innerHTML = content.html;
  if (overlay) {
    overlay.style.display = "flex";
    document.body.style.overflow = "hidden";
  }
  if (updateUrl && !IS_SUBPATH_PREVIEW && LEGAL_TYPE_TO_PATH[type] && window.location.pathname !== LEGAL_TYPE_TO_PATH[type]) {
    window.history.pushState({ legal: type }, "", LEGAL_TYPE_TO_PATH[type]);
  }
}

function closeLegalModal(updateUrl = true) {
  const overlay = document.getElementById("legalModalOverlay");
  if (overlay) {
    overlay.style.display = "none";
    document.body.style.overflow = "";
  }
  const cleanPath = window.location.pathname.replace(/\/+$/, "") || "/";
  if (updateUrl && !IS_SUBPATH_PREVIEW && LEGAL_PATH_TO_TYPE[cleanPath]) {
    window.history.pushState({}, "", "/");
  }
}

window.openLegalModal = openLegalModal;
window.closeLegalModal = closeLegalModal;

function syncLegalModalFromLocation() {
  const cleanPath = window.location.pathname.replace(/\/+$/, "") || "/";
  const legalFromPath = LEGAL_PATH_TO_TYPE[cleanPath];
  const legalFromQuery = new URLSearchParams(window.location.search).get("legal");
  const legalType = legalFromPath || (LEGAL_CONTENTS[legalFromQuery] ? legalFromQuery : null);
  if (legalType) {
    openLegalModal(legalType, false);
  } else {
    closeLegalModal(false);
  }
}

document.addEventListener("DOMContentLoaded", syncLegalModalFromLocation);
window.addEventListener("popstate", syncLegalModalFromLocation);

// Fermeture avec la touche Escape
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    closeLegalModal();
  }
});

// ============================================================================
// Header flottant moderne : état au scroll + pilule glissante (sliding pill)
// ============================================================================
(function initModernNavbar() {
  const navbar = document.querySelector(".navbar");
  const nav = document.getElementById("navbar-nav");
  const pill = document.getElementById("navbar-nav-pill");
  const links = nav ? Array.from(nav.querySelectorAll(".navbar__link")) : [];
  let activeLink = null;

  function movePillTo(el) {
    if (!pill) return;
    if (!el) {
      pill.style.opacity = "0";
      return;
    }
    pill.style.width = `${el.offsetWidth}px`;
    pill.style.transform = `translateX(${el.offsetLeft}px)`;
    pill.style.opacity = "1";
  }

  links.forEach((link) => {
    link.addEventListener("mouseenter", () => movePillTo(link));
    link.addEventListener("focus", () => movePillTo(link));
  });

  if (nav) {
    nav.addEventListener("mouseleave", () => movePillTo(activeLink));
  }

  const sections = links
    .map((link) => {
      const id = (link.getAttribute("href") || "").replace(/^#/, "");
      const el = id ? document.getElementById(id) : null;
      return el ? { link, el, top: 0 } : null;
    })
    .filter(Boolean);

  function computeSectionOffsets() {
    const scrollY = window.scrollY || window.pageYOffset || 0;
    for (const s of sections) {
      s.top = s.el.getBoundingClientRect().top + scrollY;
    }
  }

  function updateOnScroll() {
    const y = window.scrollY || window.pageYOffset || 0;

    let current = null;
    const threshold = y + 160;
    for (const s of sections) {
      if (s.top <= threshold) {
        current = s.link;
      }
    }

    if (current !== activeLink) {
      links.forEach((l) => l.classList.remove("is-active"));
      activeLink = current;
      if (activeLink) activeLink.classList.add("is-active");
      movePillTo(activeLink);
    }
  }

  computeSectionOffsets();
  window.addEventListener("load", () => {
    computeSectionOffsets();
    updateOnScroll();
  });
  window.addEventListener("scroll", updateOnScroll, { passive: true });
  window.addEventListener("resize", () => {
    computeSectionOffsets();
    movePillTo(activeLink);
  });
  updateOnScroll();
})();


// Synchronisation automatique de la plage de versions Minecraft (mise en cache 6h)
(function syncMinecraftServerVersions() {
  const OLDEST_SERVER_VERSION = "1.2.5";

  function applyLatestVersion(latest) {
    if (!latest || typeof latest !== "string") return;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const txt = node.nodeValue;
      if (!txt) continue;
      if (txt.includes("1.2.5 → 26.")) {
        node.nodeValue = txt.replace(/1\.2\.5 → 26\.\d+(?:\.\d+)?/g, `${OLDEST_SERVER_VERSION} → ${latest}`);
      } else if (txt.includes("1.20.5 → 26.")) {
        node.nodeValue = txt.replace(/1\.20\.5 → 26\.\d+(?:\.\d+)?\+/g, `1.20.5 → ${latest}+`);
      } else if (/^Vanilla 26\.\d+/.test(txt.trim())) {
        node.nodeValue = txt.replace(/26\.\d+(?:\.\d+)?/g, latest);
      } else if (txt.includes("Starting minecraft server version 26.")) {
        node.nodeValue = txt.replace(/26\.\d+(?:\.\d+)?/g, latest);
      }
    }
  }

  const cached = readJsonCache(MOJANG_CACHE_KEY);
  if (cached && cached.latest && (Date.now() - (cached.ts || 0) < MOJANG_CACHE_TTL_MS)) {
    applyLatestVersion(cached.latest);
    return;
  }

  fetch("https://piston-meta.mojang.com/mc/game/version_manifest_v2.json")
    .then(r => (r.ok ? r.json() : null))
    .then(manifest => {
      const latest = manifest && manifest.latest && manifest.latest.release;
      if (!latest || typeof latest !== "string") return;
      writeJsonCache(MOJANG_CACHE_KEY, { ts: Date.now(), latest });
      applyLatestVersion(latest);
    })
    .catch(() => { });
})();
