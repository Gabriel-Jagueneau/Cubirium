const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const VERSIONS_CACHE_TTL_MS = 10 * 60 * 1000;

function compareMcVersionsDesc(a, b) {
  const sa = String(a || '').trim();
  const sb = String(b || '').trim();
  const pa = sa.split('.').map(n => parseInt(n, 10));
  const pb = sb.split('.').map(n => parseInt(n, 10));
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = Number.isNaN(pa[i]) ? 0 : (pa[i] || 0);
    const db = Number.isNaN(pb[i]) ? 0 : (pb[i] || 0);
    if (da !== db) return db - da;
  }
  return sb.localeCompare(sa);
}

function compareBuildDesc(a, b) {
  const parse = (v) => {
    const s = String(v || '').trim();
    const [core, tag] = s.split('-');
    const nums = core.split('.').map(n => parseInt(n, 10) || 0);
    // Stable > rc > beta > alpha
    const stability = !tag ? 3 : (/rc/i.test(tag) ? 2 : (/beta/i.test(tag) ? 1 : 0));
    return { nums, stability, raw: s };
  };
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.nums.length, pb.nums.length);
  for (let i = 0; i < len; i++) {
    const da = pa.nums[i] || 0;
    const db = pb.nums[i] || 0;
    if (da !== db) return db - da;
  }
  if (pa.stability !== pb.stability) return pb.stability - pa.stability;
  return pb.raw.localeCompare(pa.raw);
}

function neoForgeVersionToMc(nfVer) {
  if (!nfVer) return null;
  const s = String(nfVer).trim();
  if (/^0\.2[0-9]w/i.test(s) || /alpha|snapshot|craftmine/i.test(s)) return null;
  const core = s.split('-')[0];
  const parts = core.split('.');
  if (parts.length < 3 || parts.some(p => !/^\d+$/.test(p))) return null;

  const major = parseInt(parts[0], 10);
  // NeoForge 26.x+ : <year>.<drop>.<hotfix>.<build> (ex: 26.1.2.130 -> 26.1.2, 26.3.0.119 -> 26.3)
  if (major >= 25) {
    if (parts.length >= 4) {
      return parts[2] === '0' ? `${parts[0]}.${parts[1]}` : `${parts[0]}.${parts[1]}.${parts[2]}`;
    }
    return `${parts[0]}.${parts[1]}`;
  }
  // NeoForge 20.x - 21.x : <mcMinor>.<mcPatch>.<build> (ex: 21.8.57 -> 1.21.8, 21.0.167 -> 1.21)
  if (major >= 20 && major <= 24) {
    return parts[1] === '0' ? `1.${parts[0]}` : `1.${parts[0]}.${parts[1]}`;
  }
  return null;
}

function mcToNeoForgePrefixes(mcVersion) {
  const s = String(mcVersion || '').trim();
  // Format 1.21.8 -> ['21.8.'], 1.21 -> ['21.0.']
  const m1 = s.match(/^1\.(\d+)(?:\.(\d+))?$/);
  if (m1) {
    const major = m1[1];
    const minor = m1[2] || '0';
    return [`${major}.${minor}.`];
  }
  // Format CalVer 26.3 -> ['26.3.0.', '26.3.'], 26.1.2 -> ['26.1.2.']
  const mCal = s.match(/^(2[5-9]\.\d+)(?:\.(\d+))?$/);
  if (mCal) {
    if (mCal[2]) return [`${mCal[1]}.${mCal[2]}.`];
    return [`${mCal[1]}.0.`, `${mCal[1]}.`];
  }
  return [];
}

class ModloaderInstallerService {
  constructor() {
    this._versionsCache = new Map();
    this._fabricInstallerCache = null;
  }

  fetchText(url, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const client = url.startsWith('https') ? https : http;
      const req = client.get(url, { headers: { 'User-Agent': 'Cubirium/1.6' }, timeout: timeoutMs }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          const nextUrl = res.headers.location.startsWith('http')
            ? res.headers.location
            : new URL(res.headers.location, url).toString();
          return resolve(this.fetchText(nextUrl, timeoutMs));
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode} pour ${url}`));
        }
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => resolve(data));
      });
      req.on('timeout', () => {
        req.destroy();
        reject(new Error(`Timeout réseau pour ${url}`));
      });
      req.on('error', reject);
    });
  }

  async fetchJson(url, timeoutMs = 10000) {
    const raw = await this.fetchText(url, timeoutMs);
    return JSON.parse(raw);
  }

  downloadFile(url, destPath, onProgress, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
      const client = url.startsWith('https') ? https : http;
      const file = fs.createWriteStream(destPath);
      const req = client.get(url, { headers: { 'User-Agent': 'Cubirium/1.6' }, timeout: timeoutMs }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          file.close();
          try { fs.unlinkSync(destPath); } catch (_) {}
          const nextUrl = res.headers.location.startsWith('http')
            ? res.headers.location
            : new URL(res.headers.location, url).toString();
          return resolve(this.downloadFile(nextUrl, destPath, onProgress, timeoutMs));
        }
        if (res.statusCode !== 200) {
          file.close();
          res.resume();
          try { fs.unlinkSync(destPath); } catch (_) {}
          return reject(new Error(`Téléchargement échoué HTTP ${res.statusCode} (${url})`));
        }
        const total = parseInt(res.headers['content-length'] || '0', 10);
        let cur = 0;
        res.on('data', chunk => {
          cur += chunk.length;
          if (total > 0 && onProgress) {
            onProgress(Math.round((cur / total) * 100));
          }
        });
        res.pipe(file);
        file.on('finish', () => {
          file.close(() => resolve(destPath));
        });
      });
      req.on('timeout', () => {
        req.destroy();
        file.close();
        try { fs.unlinkSync(destPath); } catch (_) {}
        reject(new Error(`Timeout lors du téléchargement de ${url}`));
      });
      req.on('error', (err) => {
        file.close();
        try { fs.unlinkSync(destPath); } catch (_) {}
        reject(err);
      });
    });
  }

  runJavaInstaller(javaExec, args, targetDir, timeoutMs = 300000) {
    const javaBin = (javaExec && fs.existsSync(javaExec)) ? javaExec : 'java';
    return new Promise((resolve, reject) => {
      const tailLines = [];
      const pushChunk = (buf) => {
        const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean);
        for (const l of lines) {
          tailLines.push(l);
          if (tailLines.length > 20) tailLines.shift();
        }
      };

      const child = spawn(javaBin, args, {
        cwd: targetDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });

      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { child.kill('SIGKILL'); } catch (_) {}
          reject(new Error(`Timeout de l'installeur Java (${Math.round(timeoutMs / 1000)}s)`));
        }
      }, timeoutMs);

      if (child.stdout) child.stdout.on('data', pushChunk);
      if (child.stderr) child.stderr.on('data', pushChunk);

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Impossible de lancer Java (${path.basename(javaBin)}): ${err.message}`));
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code === 0) {
          resolve();
        } else {
          const tail = tailLines.slice(-6).join(' | ');
          reject(new Error(`Installeur Java terminé avec le code ${code} (${path.basename(javaBin)}): ${tail}`));
        }
      });
    });
  }

  /**
   * Retourne la liste réelle des versions Minecraft supportées par un modloader donné
   * (forge, neoforge, fabric, quilt) avec la version de build associée.
   */
  async getAvailableVersions(loader = 'fabric') {
    const normLoader = String(loader || 'fabric').trim().toLowerCase();
    const cached = this._versionsCache.get(normLoader);
    if (cached && (Date.now() - cached.fetchedAt) < VERSIONS_CACHE_TTL_MS) {
      return cached.versions;
    }

    let versions = [];

    if (normLoader === 'forge') {
      const data = await this.fetchJson('https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json');
      const promos = (data && data.promos) ? data.promos : {};
      const byMc = new Map();
      for (const [key, build] of Object.entries(promos)) {
        const m = key.match(/^(.+)-(recommended|latest)$/);
        if (!m) continue;
        const mcVer = m[1];
        const kind = m[2];
        // Exclure les pre-releases anciennes mal formées sans chiffre majeur valide
        if (!/^(?:1\.\d+|2[5-9]\.\d+)/.test(mcVer)) continue;
        if (/_pre/i.test(mcVer)) continue;
        const existing = byMc.get(mcVer) || {};
        existing[kind] = build;
        byMc.set(mcVer, existing);
      }

      versions = Array.from(byMc.entries())
        .map(([mcVer, info]) => {
          const build = info.recommended || info.latest;
          return {
            id: mcVer,
            type: 'release',
            stable: true,
            isSnapshot: false,
            loader: 'forge',
            loaderVersion: build,
            recommended: Boolean(info.recommended),
            label: `Minecraft ${mcVer} — Forge ${build}`
          };
        })
        .sort((a, b) => compareMcVersionsDesc(a.id, b.id));
    } else if (normLoader === 'neoforge') {
      const xml = await this.fetchText('https://maven.neoforged.net/releases/net/neoforged/neoforge/maven-metadata.xml');
      const allBuilds = [...xml.matchAll(/<version>([^<]+)<\/version>/g)].map(m => m[1].trim());
      const byMc = new Map();
      for (const nfVer of allBuilds) {
        const mcVer = neoForgeVersionToMc(nfVer);
        if (!mcVer) continue;
        if (!byMc.has(mcVer)) byMc.set(mcVer, []);
        byMc.get(mcVer).push(nfVer);
      }

      versions = Array.from(byMc.entries())
        .map(([mcVer, builds]) => {
          builds.sort(compareBuildDesc);
          const best = builds[0];
          const isBeta = best.includes('-');
          return {
            id: mcVer,
            type: 'release',
            stable: !isBeta,
            isSnapshot: false,
            loader: 'neoforge',
            loaderVersion: best,
            label: `Minecraft ${mcVer} — NeoForge ${best}`
          };
        })
        .sort((a, b) => compareMcVersionsDesc(a.id, b.id));
    } else if (normLoader === 'fabric') {
      const [games, loaders] = await Promise.all([
        this.fetchJson('https://meta.fabricmc.net/v2/versions/game'),
        this.fetchJson('https://meta.fabricmc.net/v2/versions/loader')
      ]);
      const latestLoader = (Array.isArray(loaders) && loaders.find(l => l.stable)?.version)
        || (Array.isArray(loaders) && loaders[0]?.version)
        || '0.16.10';

      const stableGames = (Array.isArray(games) ? games : []).filter(g => g.stable);
      const snapshotGames = (Array.isArray(games) ? games : []).filter(g => !g.stable).slice(0, 20);

      versions = [
        ...stableGames.map(g => ({
          id: g.version,
          type: 'release',
          stable: true,
          isSnapshot: false,
          loader: 'fabric',
          loaderVersion: latestLoader,
          label: `Minecraft ${g.version} — Fabric ${latestLoader}`
        })),
        ...snapshotGames.map(g => ({
          id: g.version,
          type: 'snapshot',
          stable: false,
          isSnapshot: true,
          loader: 'fabric',
          loaderVersion: latestLoader,
          label: `${g.version} (Snapshot) — Fabric ${latestLoader}`
        }))
      ];
    } else if (normLoader === 'quilt') {
      const [games, loaders] = await Promise.all([
        this.fetchJson('https://meta.quiltmc.org/v3/versions/game'),
        this.fetchJson('https://meta.quiltmc.org/v3/versions/loader')
      ]);
      const latestLoader = (Array.isArray(loaders) && loaders.find(l => l.version && !l.version.includes('beta'))?.version)
        || (Array.isArray(loaders) && loaders[0]?.version)
        || '0.28.1';

      const stableGames = (Array.isArray(games) ? games : []).filter(g => g.stable);
      const snapshotGames = (Array.isArray(games) ? games : []).filter(g => !g.stable).slice(0, 15);

      versions = [
        ...stableGames.map(g => ({
          id: g.version,
          type: 'release',
          stable: true,
          isSnapshot: false,
          loader: 'quilt',
          loaderVersion: latestLoader,
          label: `Minecraft ${g.version} — Quilt ${latestLoader}`
        })),
        ...snapshotGames.map(g => ({
          id: g.version,
          type: 'snapshot',
          stable: false,
          isSnapshot: true,
          loader: 'quilt',
          loaderVersion: latestLoader,
          label: `${g.version} (Snapshot) — Quilt ${latestLoader}`
        }))
      ];
    } else {
      throw new Error(`Modloader non supporté : ${loader}`);
    }

    this._versionsCache.set(normLoader, { fetchedAt: Date.now(), versions });
    return versions;
  }

  async resolveNeoForgeVersion(mcVersion, requestedLoaderVersion = null) {
    const xml = await this.fetchText('https://maven.neoforged.net/releases/net/neoforged/neoforge/maven-metadata.xml');
    const allBuilds = [...xml.matchAll(/<version>([^<]+)<\/version>/g)].map(m => m[1].trim());
    const targetMc = String(mcVersion).trim();

    // N'accepter requestedLoaderVersion que s'il correspond bien à la version MC cible
    if (requestedLoaderVersion && allBuilds.includes(requestedLoaderVersion) && neoForgeVersionToMc(requestedLoaderVersion) === targetMc) {
      return requestedLoaderVersion;
    }

    // Correspondance exacte via mapping général NeoForge -> MC
    const matching = allBuilds.filter(v => neoForgeVersionToMc(v) === targetMc);
    if (matching.length > 0) {
      matching.sort(compareBuildDesc);
      const latest = matching[0];
      console.log(`[Modloader] Version NeoForge détectée pour MC ${mcVersion}: ${latest}`);
      return latest;
    }

    // Secours par préfixe exact
    const prefixes = mcToNeoForgePrefixes(mcVersion);
    for (const prefix of prefixes) {
      const prefMatches = allBuilds.filter(v => v.startsWith(prefix) && !/alpha|snapshot/i.test(v));
      if (prefMatches.length > 0) {
        prefMatches.sort(compareBuildDesc);
        return prefMatches[0];
      }
    }

    throw new Error(`Aucune version NeoForge n'existe pour Minecraft ${mcVersion}. Sélectionnez une version compatible dans la liste NeoForge.`);
  }

  async resolveForgeVersion(mcVersion, requestedLoaderVersion = null) {
    if (requestedLoaderVersion && /^\d+\.\d+/.test(String(requestedLoaderVersion))) {
      // Vérifier si l'utilisateur/modpack a fourni une version complète (ex: 58.1.26)
      const cleaned = String(requestedLoaderVersion).replace(new RegExp(`^${mcVersion.replace(/\./g, '\\.')}-`), '');
      if (cleaned.split('.').length >= 3) {
        return cleaned;
      }
    }

    const data = await this.fetchJson('https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json');
    if (data && data.promos) {
      const recommendedKey = `${mcVersion}-recommended`;
      const latestKey = `${mcVersion}-latest`;
      const forgeBuild = data.promos[recommendedKey] || data.promos[latestKey];
      if (forgeBuild) {
        console.log(`[Modloader] Version Forge détectée pour MC ${mcVersion}: ${forgeBuild}`);
        return forgeBuild;
      }
    }

    throw new Error(`Aucune version Forge n'est disponible pour Minecraft ${mcVersion}. Sélectionnez une version compatible dans la liste Forge.`);
  }

  async resolveFabricInstallerVersion() {
    if (this._fabricInstallerCache) return this._fabricInstallerCache;
    try {
      const installers = await this.fetchJson('https://meta.fabricmc.net/v2/versions/installer');
      if (Array.isArray(installers) && installers.length > 0) {
        const stable = installers.find(i => i.stable) || installers[0];
        if (stable && stable.version) {
          this._fabricInstallerCache = stable.version;
          return stable.version;
        }
      }
    } catch (_) {}
    return '1.1.2';
  }

  /**
   * Installe le serveur modloader demandé (NeoForge, Forge, Fabric ou Quilt).
   * Ne bascule JAMAIS silencieusement sur un autre loader ni sur une mauvaise version MC.
   */
  async installModloaderServer({ worldId, mcVersion = '1.21.1', loader = 'fabric', loaderVersion = null, javaExec = null, targetDir, onProgress }) {
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }

    const normLoader = String(loader || 'fabric').trim().toLowerCase();
    const serverJarPath = path.join(targetDir, 'server.jar');

    // 1. NeoForge
    if (normLoader === 'neoforge') {
      if (onProgress) onProgress(35, `Recherche de la version NeoForge pour Minecraft ${mcVersion}...`);
      const neoVersion = await this.resolveNeoForgeVersion(mcVersion, loaderVersion);
      const installerUrl = `https://maven.neoforged.net/releases/net/neoforged/neoforge/${neoVersion}/neoforge-${neoVersion}-installer.jar`;
      const tempInstallerPath = path.join(targetDir, 'neoforge-installer.jar');

      if (onProgress) onProgress(40, `Téléchargement de l'installeur NeoForge (${neoVersion})...`);
      await this.downloadFile(installerUrl, tempInstallerPath, (pct) => {
        if (onProgress) onProgress(40 + Math.round(pct * 0.25), `Téléchargement NeoForge ${neoVersion}: ${pct}%`);
      });

      if (onProgress) onProgress(68, `Installation des bibliothèques serveur NeoForge (${neoVersion})...`);
      let curStep = 68;
      const installerTimer = setInterval(() => {
        if (curStep < 88) {
          curStep += 4;
          const messages = [
            "Téléchargement et vérification des dépendances Minecraft...",
            "Extraction des bibliothèques NeoForge...",
            "Génération des configurations de démarrage...",
            "Finalisation des archives serveur..."
          ];
          const msgIdx = Math.min(messages.length - 1, Math.floor((curStep - 70) / 5));
          if (onProgress) onProgress(curStep, messages[msgIdx]);
        }
      }, 3000);

      try {
        await this.runJavaInstaller(javaExec, ['-jar', tempInstallerPath, '--installServer', '.'], targetDir, 300000);
      } finally {
        clearInterval(installerTimer);
      }

      if (onProgress) onProgress(90, "Nettoyage des fichiers temporaires d'installation...");
      try { fs.unlinkSync(tempInstallerPath); } catch (_) {}
      try { fs.unlinkSync(path.join(targetDir, 'neoforge-installer.jar.log')); } catch (_) {}

      return {
        loader: 'neoforge',
        mcVersion,
        loaderVersion: neoVersion,
        neoVersion,
        serverJarPath,
        launchJar: null,
        hasNeoRunSh: fs.existsSync(path.join(targetDir, 'run.sh'))
      };
    }

    // 2. Forge
    if (normLoader === 'forge') {
      if (onProgress) onProgress(35, `Recherche de la version Forge pour Minecraft ${mcVersion}...`);
      const forgeVersion = await this.resolveForgeVersion(mcVersion, loaderVersion);
      const fullVersion = forgeVersion.startsWith(`${mcVersion}-`) ? forgeVersion : `${mcVersion}-${forgeVersion}`;
      const installerUrl = `https://maven.minecraftforge.net/net/minecraftforge/forge/${fullVersion}/forge-${fullVersion}-installer.jar`;
      const tempInstallerPath = path.join(targetDir, 'forge-installer.jar');

      if (onProgress) onProgress(40, `Téléchargement de l'installeur Forge (${fullVersion})...`);
      await this.downloadFile(installerUrl, tempInstallerPath, (pct) => {
        if (onProgress) onProgress(40 + Math.round(pct * 0.25), `Téléchargement Forge ${fullVersion}: ${pct}%`);
      });

      if (onProgress) onProgress(68, `Installation des bibliothèques serveur Forge (${fullVersion})...`);
      let curStep = 68;
      const installerTimer = setInterval(() => {
        if (curStep < 88) {
          curStep += 4;
          const messages = [
            "Téléchargement et vérification des dépendances Minecraft...",
            "Extraction et patching des bibliothèques Forge...",
            "Génération des configurations de démarrage...",
            "Finalisation de l'environnement serveur..."
          ];
          const msgIdx = Math.min(messages.length - 1, Math.floor((curStep - 70) / 5));
          if (onProgress) onProgress(curStep, messages[msgIdx]);
        }
      }, 3000);

      try {
        await this.runJavaInstaller(javaExec, ['-jar', tempInstallerPath, '--installServer', '.'], targetDir, 300000);
      } finally {
        clearInterval(installerTimer);
      }

      if (onProgress) onProgress(90, "Nettoyage des fichiers temporaires d'installation Forge...");
      try { fs.unlinkSync(tempInstallerPath); } catch (_) {}
      try { fs.unlinkSync(path.join(targetDir, 'forge-installer.jar.log')); } catch (_) {}

      const entries = fs.readdirSync(targetDir);
      // Forge 1.20.3+ / 1.21.x / 26.x génère un shim JAR dédié (ex: forge-1.21.8-58.1.26-shim.jar)
      const shimJar = entries.find(f => f.startsWith('forge-') && f.endsWith('-shim.jar'));
      // Forge < 1.17 génère un JAR serveur direct (ex: forge-1.16.5-36.2.39.jar)
      const legacyForgeJar = !shimJar
        ? entries.find(f => f.startsWith('forge-') && f.endsWith('.jar') && !f.includes('installer'))
        : null;

      let launchJar = shimJar || legacyForgeJar || null;
      if (legacyForgeJar && !fs.existsSync(serverJarPath)) {
        try {
          fs.copyFileSync(path.join(targetDir, legacyForgeJar), serverJarPath);
        } catch (_) {}
      }

      return {
        loader: 'forge',
        mcVersion,
        loaderVersion: forgeVersion,
        forgeVersion,
        fullVersion,
        serverJarPath,
        launchJar,
        hasRunSh: fs.existsSync(path.join(targetDir, 'run.sh'))
      };
    }

    // 3. Fabric
    if (normLoader === 'fabric') {
      if (onProgress) onProgress(30, `Recherche du loader Fabric pour Minecraft ${mcVersion}...`);
      const meta = await this.fetchJson(`https://meta.fabricmc.net/v2/versions/loader/${encodeURIComponent(mcVersion)}`);
      if (!Array.isArray(meta) || meta.length === 0 || !meta[0]?.loader?.version) {
        throw new Error(`Fabric n'est pas disponible pour Minecraft ${mcVersion}. Sélectionnez une version compatible dans la liste Fabric.`);
      }

      const resolvedLoader = (loaderVersion && meta.find(m => m.loader?.version === loaderVersion)?.loader?.version)
        || meta.find(m => m.loader?.stable)?.loader?.version
        || meta[0].loader.version;
      const installerVersion = await this.resolveFabricInstallerVersion();

      const fabricUrl = `https://meta.fabricmc.net/v2/versions/loader/${encodeURIComponent(mcVersion)}/${encodeURIComponent(resolvedLoader)}/${encodeURIComponent(installerVersion)}/server/jar`;
      if (onProgress) onProgress(42, `Téléchargement du Fabric Server (${mcVersion} / ${resolvedLoader})...`);

      await this.downloadFile(fabricUrl, serverJarPath, (pct) => {
        if (onProgress) onProgress(42 + Math.round(pct * 0.48), `Téléchargement Fabric: ${pct}%`);
      });

      return {
        loader: 'fabric',
        mcVersion,
        loaderVersion: resolvedLoader,
        serverJarPath,
        launchJar: 'server.jar'
      };
    }

    // 4. Quilt
    if (normLoader === 'quilt') {
      if (onProgress) onProgress(30, `Recherche du loader Quilt pour Minecraft ${mcVersion}...`);
      const meta = await this.fetchJson(`https://meta.quiltmc.org/v3/versions/loader/${encodeURIComponent(mcVersion)}`);
      if (!Array.isArray(meta) || meta.length === 0 || !meta[0]?.loader?.version) {
        throw new Error(`Quilt n'est pas disponible pour Minecraft ${mcVersion}. Sélectionnez une version compatible dans la liste Quilt.`);
      }

      const resolvedLoader = (loaderVersion && meta.find(m => m.loader?.version === loaderVersion)?.loader?.version)
        || meta.find(m => m.loader?.version && !m.loader.version.includes('beta'))?.loader?.version
        || meta[0].loader.version;

      const tempInstallerPath = path.join(targetDir, 'quilt-installer.jar');
      const installerUrl = 'https://quiltmc.org/api/v1/download-latest-installer/java-universal';
      if (onProgress) onProgress(40, `Téléchargement de l'installeur Quilt (${resolvedLoader})...`);
      await this.downloadFile(installerUrl, tempInstallerPath, (pct) => {
        if (onProgress) onProgress(40 + Math.round(pct * 0.25), `Téléchargement Quilt: ${pct}%`);
      });

      if (onProgress) onProgress(68, `Installation du serveur Quilt (${mcVersion} / ${resolvedLoader})...`);
      await this.runJavaInstaller(
        javaExec,
        ['-jar', tempInstallerPath, 'install', 'server', mcVersion, resolvedLoader, '--download-server', '--install-dir=.'],
        targetDir,
        240000
      );

      try { fs.unlinkSync(tempInstallerPath); } catch (_) {}
      const launchJar = fs.existsSync(path.join(targetDir, 'quilt-server-launch.jar'))
        ? 'quilt-server-launch.jar'
        : 'server.jar';

      return {
        loader: 'quilt',
        mcVersion,
        loaderVersion: resolvedLoader,
        serverJarPath,
        launchJar
      };
    }

    throw new Error(`Modloader inconnu : ${loader}`);
  }
}

module.exports = new ModloaderInstallerService();
