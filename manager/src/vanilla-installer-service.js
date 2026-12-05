const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');

// URLs directes de secours officielles Mojang pour les versions les plus courantes
const OFFICIAL_FALLBACK_URLS = {
  '26.3': 'https://piston-data.mojang.com/v1/objects/33680f5f2ac32864d6d7cf5e56a705fdb3e05f4c/server.jar',
  '1.21.1': 'https://piston-data.mojang.com/v1/objects/450698d1863ab5180c13350526025e1dd24cb3e0/server.jar',
  '1.21': 'https://piston-data.mojang.com/v1/objects/e6252194605ec0793b5aeef0ef01a8b1be4b06b3/server.jar',
  '1.20.6': 'https://piston-data.mojang.com/v1/objects/145ff0858209bcfc164859ba735d4199aafa1eea/server.jar',
  '1.20.4': 'https://piston-data.mojang.com/v1/objects/8dd1a28015f51b1803213892b50b7b4fc76e594d/server.jar',
  '1.20.2': 'https://piston-data.mojang.com/v1/objects/5b868151bd42b4045553d70ded784e92a14b0f8d/server.jar',
  '1.20.1': 'https://piston-data.mojang.com/v1/objects/84194a5cce759e5d665deeab2421e10e85f1663b/server.jar',
  '1.19.4': 'https://piston-data.mojang.com/v1/objects/8f3112a10497510d647223b7b9148d423b497a5b/server.jar',
  '1.18.2': 'https://piston-data.mojang.com/v1/objects/c8f83c5655308435b3d30b96e1f92c0b83cc59cf/server.jar',
  '1.16.5': 'https://piston-data.mojang.com/v1/objects/1b557e7b033b583cd9f66746b7a9ab1ec1673ced/server.jar',
  '1.12.2': 'https://piston-data.mojang.com/v1/objects/886945bfb2b978778c3a0288fd7fab09d315b25f/server.jar',
  '1.8.9': 'https://launcher.mojang.com/v1/objects/b58b2ceb36e01bcd8dbf49c8fb66c55a9f0676cd/server.jar',
  '1.7.10': 'https://launcher.mojang.com/v1/objects/952438ac4e01b4d115c5fc38f891710c4941df29/server.jar'
};

class VanillaInstallerService {
  constructor() {
    this.manifestUrl = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json';
    this.cachedVersions = null;
  }

  fetchJson(url) {
    return new Promise((resolve, reject) => {
      const client = url.startsWith('https') ? https : http;
      client.get(url, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          return resolve(this.fetchJson(res.headers.location));
        }
        if (res.statusCode !== 200) {
          return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
        }
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(e);
          }
        });
      }).on('error', reject);
    });
  }

  downloadFile(url, destPath, onProgress) {
    return new Promise((resolve, reject) => {
      const client = url.startsWith('https') ? https : http;
      const file = fs.createWriteStream(destPath);

      client.get(url, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          file.close();
          fs.unlinkSync(destPath);
          return resolve(this.downloadFile(res.headers.location, destPath, onProgress));
        }

        if (res.statusCode !== 200) {
          file.close();
          fs.unlinkSync(destPath);
          return reject(new Error(`Download failed with HTTP ${res.statusCode}`));
        }

        const totalBytes = parseInt(res.headers['content-length'] || '0', 10);
        let downloadedBytes = 0;

        res.on('data', (chunk) => {
          downloadedBytes += chunk.length;
          if (totalBytes > 0 && onProgress) {
            onProgress(Math.round((downloadedBytes / totalBytes) * 100));
          }
        });

        res.pipe(file);

        file.on('finish', () => {
          file.close(() => resolve(destPath));
        });
      }).on('error', (err) => {
        file.close();
        if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
        reject(err);
      });
    });
  }

  _computeRequiredJava(versionId) {
    const v = String(versionId || '').trim().toLowerCase();
    if (/^(?:25|26|27)\./.test(v) || /^(?:25|26|27)w/.test(v)) return 25;
    if (/^1\.(?:20\.[5-9]|2[1-9])/.test(v) || /^24w/.test(v)) return 21;
    if (/^1\.(?:1[7-9]|20(?:\.[0-4])?)(?:[^\d]|$)/.test(v) || /^2[1-3]w/.test(v)) return 17;
    return 8;
  }

  _computeVersionGroup(versionId, type) {
    const v = String(versionId || '').trim();
    if (type && type !== 'release') {
      return 'Snapshots & Pré-versions';
    }
    const yearMatch = v.match(/^(\d{2})\./);
    if (yearMatch) {
      return `Minecraft ${yearMatch[1]}.x`;
    }
    const minorMatch = v.match(/^1\.(\d+)/);
    if (minorMatch) {
      return `Minecraft 1.${minorMatch[1]}.x`;
    }
    return 'Autres versions';
  }

  async getAvailableVersions() {
    try {
      const manifest = await this.fetchJson(this.manifestUrl);
      if (manifest && manifest.versions) {
        const latestRelease = manifest.latest?.release;
        const latestSnapshot = manifest.latest?.snapshot;

        // Toutes les releases officielles disposant d'un server.jar Mojang (de la plus récente jusqu'à 1.2.5)
        const allReleases = manifest.versions.filter(v => v.type === 'release');
        const idx125 = allReleases.findIndex(v => v.id === '1.2.5');
        const targetReleases = idx125 !== -1 ? allReleases.slice(0, idx125 + 1) : allReleases;

        // Ajouter aussi les 30 snapshots / pré-versions les plus récentes
        const recentSnapshots = manifest.versions
          .filter(v => v.type === 'snapshot')
          .slice(0, 30);

        const formatEntry = (v, isLatestRel = false) => {
          const reqJava = this._computeRequiredJava(v.id);
          const group = this._computeVersionGroup(v.id, v.type);
          const suffix = isLatestRel
            ? ` (Dernière version — Java ${reqJava})`
            : ` (Java ${reqJava})`;
          return {
            id: v.id,
            type: v.type || 'release',
            group,
            releaseTime: v.releaseTime,
            url: v.url,
            requiredJava: reqJava,
            isLatest: isLatestRel,
            label: `${v.id}${suffix}`
          };
        };

        const seen = new Set();
        const list = [];
        const latestGroup = targetReleases.length > 0
          ? this._computeVersionGroup(targetReleases[0].id, 'release')
          : null;

        // 1. Dernier groupe stable en tête (ex. Minecraft 26.x) pour sélection par défaut sûre
        for (const r of targetReleases) {
          if (this._computeVersionGroup(r.id, 'release') !== latestGroup) break;
          if (seen.has(r.id)) continue;
          seen.add(r.id);
          list.push(formatEntry(r, r.id === latestRelease));
        }

        // 2. Snapshots & Pré-versions récentes juste en dessous (visibles immédiatement sans scroller)
        for (const s of recentSnapshots) {
          if (seen.has(s.id)) continue;
          seen.add(s.id);
          const entry = formatEntry(s, false);
          if (s.id === latestSnapshot) {
            entry.label = `${s.id} (Dernier snapshot — Java ${entry.requiredJava})`;
          }
          list.push(entry);
        }

        // 3. Toutes les autres versions stables de la plus récente jusqu'à 1.2.5
        for (const r of targetReleases) {
          if (seen.has(r.id)) continue;
          seen.add(r.id);
          list.push(formatEntry(r, r.id === latestRelease));
        }

        this.cachedVersions = list;
        return this.cachedVersions;
      }
    } catch (e) {
      // En cas d'indisponibilité réseau, utiliser les versions de repli
    }

    const fallbackList = Object.keys(OFFICIAL_FALLBACK_URLS).map((v, index) => {
      const reqJava = this._computeRequiredJava(v);
      const group = this._computeVersionGroup(v, 'release');
      return {
        id: v,
        type: 'release',
        group,
        releaseTime: 'Officiel',
        url: null,
        requiredJava: reqJava,
        isLatest: index === 0,
        label: index === 0 ? `${v} (Dernière version — Java ${reqJava})` : `${v} (Java ${reqJava})`
      };
    });

    return fallbackList;
  }

  findLocalServerJar(version) {
    if (!version) return null;
    const cacheDir = path.join(__dirname, '..', 'cache', 'server-jars');
    const specificCached = path.join(cacheDir, `server-${version}.jar`);
    if (fs.existsSync(specificCached) && fs.statSync(specificCached).size > 300000) {
      return specificCached;
    }
    return null;
  }

  async installVanillaServer(worldName, version, targetDir, onProgress, options = {}) {
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }

    let downloadUrl = OFFICIAL_FALLBACK_URLS[version];
    let detectedMetaJava = null;

    if (!downloadUrl) {
      try {
        const versions = await this.getAvailableVersions();
        const found = versions.find(v => v.id === version);
        if (found && found.url) {
          const versionMeta = await this.fetchJson(found.url);
          if (versionMeta?.downloads?.server?.url) {
            downloadUrl = versionMeta.downloads.server.url;
          }
          if (versionMeta?.javaVersion?.majorVersion) {
            const jv = Number(versionMeta.javaVersion.majorVersion);
            detectedMetaJava = jv === 16 ? 17 : jv;
          }
        }
      } catch (e) {
        // ignore
      }
    }

    const serverJarPath = path.join(targetDir, 'server.jar');
    const cacheDir = path.join(__dirname, '..', 'cache', 'server-jars');
    const cachedJar = path.join(cacheDir, `server-${version}.jar`);

    // 1. Vérification si déjà en cache (seuil 300 Ko pour supporter les anciennes versions 1.2.5+)
    if (fs.existsSync(cachedJar) && fs.statSync(cachedJar).size > 300000) {
      if (onProgress) onProgress(40, `Installation via le cache local (${version})...`);
      fs.copyFileSync(cachedJar, serverJarPath);
    } else {
      let downloadSuccess = false;

      // 2. Tenter le téléchargement réseau si URL disponible
      if (downloadUrl) {
        try {
          if (onProgress) onProgress(10, 'Téléchargement de server.jar en cours...');
          await this.downloadFile(downloadUrl, serverJarPath, (pct) => {
            if (onProgress) onProgress(10 + Math.round(pct * 0.7), `Téléchargement de server.jar (${pct}%)...`);
          });
          if (fs.existsSync(serverJarPath) && fs.statSync(serverJarPath).size > 300000) {
            downloadSuccess = true;
            try {
              if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });
              fs.copyFileSync(serverJarPath, cachedJar);
            } catch (ce) {}
          }
        } catch (netErr) {
          console.warn(`[VanillaInstaller] Téléchargement réseau échoué (${netErr.message}), bascule sur le cache local.`);
        }
      }

      // 3. Fallback sur le jar exact de cette version en cache si hors-ligne
      if (!downloadSuccess) {
        const localJar = this.findLocalServerJar(version);
        if (localJar) {
          if (onProgress) onProgress(60, `Réseau indisponible : initialisation avec le cache ${version}...`);
          fs.copyFileSync(localJar, serverJarPath);
        } else {
          throw new Error(`Impossible de télécharger server.jar (${version}) depuis Mojang. Vérifiez votre connexion internet ou choisissez une version disposant d'un serveur officiel (1.2.5+).`);
        }
      }
    }

    // 1. eula.txt
    if (onProgress) onProgress(85, "Configuration de l'EULA...");
    fs.writeFileSync(
      path.join(targetDir, 'eula.txt'),
      '# By changing the setting below to TRUE you are indicating your agreement to the Mojang EULA.\neula=true\n',
      'utf8'
    );

    // 2. server.properties
    if (onProgress) onProgress(90, 'Création des paramètres du serveur...');
    const isOffline = !!(options && options.offline);
    const customSeed = (options && options.seed) ? options.seed.trim() : '';
    const configService = require('./config-service');
    const appDefaults = configService.getSettings();
    const serverProps = `# Minecraft server properties
server-port=25565
motd=Cubirium Vanilla ${version}
max-players=20
online-mode=${isOffline ? 'false' : 'true'}
level-seed=${customSeed}
enforce-secure-profile=false
difficulty=${appDefaults.defaultDifficulty || 'normal'}
gamemode=${appDefaults.defaultGamemode || 'survival'}
pvp=true
view-distance=${appDefaults.defaultViewDistance || 12}
simulation-distance=${appDefaults.defaultSimulationDistance || 4}
sync-chunk-writes=false
allow-flight=true
network-compression-threshold=512
white-list=false
broadcast-console-to-ops=false
`;
    fs.writeFileSync(path.join(targetDir, 'server.properties'), serverProps, 'utf8');

    // 3. run.sh & version.txt
    if (onProgress) onProgress(95, 'Génération du script de démarrage...');
    const reqMajor = detectedMetaJava || this._computeRequiredJava(version);
    fs.writeFileSync(path.join(targetDir, 'version.txt'), `${version}\n`, 'utf8');

    const jvmFlags = reqMajor <= 8
      ? '-Xms2G -Xmx4G -Djava.net.preferIPv4Stack=true -XX:+UseG1GC'
      : '-Xms3G -Xmx6G -Djava.net.preferIPv4Stack=true -Djava.util.concurrent.ForkJoinPool.common.parallelism=6 -XX:+UnlockExperimentalVMOptions -XX:+UseG1GC -XX:+ParallelRefProcEnabled -XX:MaxGCPauseMillis=50 -XX:G1NewSizePercent=30 -XX:G1MaxNewSizePercent=40 -XX:G1ReservePercent=20 -XX:+DisableExplicitGC';

    const runScript = `#!/usr/bin/env sh
# Script de lancement automatique Vanilla ${version} (Java ${reqMajor})

JAVA_CUBIRIUM_REQ="$HOME/Library/Application Support/Cubirium/runtime/java-${reqMajor}/bin/java"
JAVA_CUBIRIUM_25="$HOME/Library/Application Support/Cubirium/runtime/java-25/bin/java"
JAVA_CUBIRIUM_21="$HOME/Library/Application Support/Cubirium/runtime/java-21/bin/java"
JAVA_CUBIRIUM_17="$HOME/Library/Application Support/Cubirium/runtime/java-17/bin/java"
JAVA_CUBIRIUM_8="$HOME/Library/Application Support/Cubirium/runtime/java-8/bin/java"

JAVA_BIN=""
if [ -n "$JAVA_EXEC" ] && [ -x "$JAVA_EXEC" ]; then
    JAVA_BIN="$JAVA_EXEC"
elif [ -n "$JAVA_BIN" ] && [ -x "$JAVA_BIN" ]; then
    JAVA_BIN="$JAVA_BIN"
elif [ -x "$JAVA_CUBIRIUM_REQ" ]; then
    JAVA_BIN="$JAVA_CUBIRIUM_REQ"
elif [ -n "$JAVA_HOME" ] && [ -x "$JAVA_HOME/bin/java" ]; then
    JAVA_BIN="$JAVA_HOME/bin/java"
elif [ -x "$JAVA_CUBIRIUM_21" ]; then
    JAVA_BIN="$JAVA_CUBIRIUM_21"
elif [ -x "$JAVA_CUBIRIUM_25" ]; then
    JAVA_BIN="$JAVA_CUBIRIUM_25"
elif [ -x "$JAVA_CUBIRIUM_17" ]; then
    JAVA_BIN="$JAVA_CUBIRIUM_17"
elif [ -x "$JAVA_CUBIRIUM_8" ]; then
    JAVA_BIN="$JAVA_CUBIRIUM_8"
elif command -v java >/dev/null 2>&1; then
    JAVA_BIN="java"
else
    echo "Erreur: Aucun runtime Java ${reqMajor} trouvé sur le système."
    exit 1
fi

JAVA_VER_STR=$("$JAVA_BIN" -version 2>&1 | head -n 1)
echo "Lancement Vanilla ${version} avec $JAVA_VER_STR"

exec "$JAVA_BIN" ${jvmFlags} -jar server.jar nogui "$@"
`;
    const runPath = path.join(targetDir, 'run.sh');
    fs.writeFileSync(runPath, runScript, { mode: 0o755 });

    // 4. run.bat pour Windows
    const runBatScript = `@echo off
rem Script de démarrage Vanilla ${version} (Java ${reqMajor})
cd /d "%~dp0"
set "JAVA_EXEC="
if defined JAVA_BIN if exist "%JAVA_BIN%" set "JAVA_EXEC=%JAVA_BIN%"
if not defined JAVA_EXEC if exist "%LOCALAPPDATA%\\Cubirium\\runtime\\java-${reqMajor}\\bin\\java.exe" set "JAVA_EXEC=%LOCALAPPDATA%\\Cubirium\\runtime\\java-${reqMajor}\\bin\\java.exe"
if not defined JAVA_EXEC if exist "%APPDATA%\\Cubirium\\runtime\\java-${reqMajor}\\bin\\java.exe" set "JAVA_EXEC=%APPDATA%\\Cubirium\\runtime\\java-${reqMajor}\\bin\\java.exe"
if not defined JAVA_EXEC if defined JAVA_HOME if exist "%JAVA_HOME%\\bin\\java.exe" set "JAVA_EXEC=%JAVA_HOME%\\bin\\java.exe"
if not defined JAVA_EXEC if exist "%LOCALAPPDATA%\\Cubirium\\runtime\\java-21\\bin\\java.exe" set "JAVA_EXEC=%LOCALAPPDATA%\\Cubirium\\runtime\\java-21\\bin\\java.exe"
if not defined JAVA_EXEC set "JAVA_EXEC=java"

"%JAVA_EXEC%" ${reqMajor <= 8 ? '-Xms2G -Xmx4G -XX:+UseG1GC' : '-Xms3G -Xmx6G -XX:+UnlockExperimentalVMOptions -XX:+UseG1GC'} -jar server.jar nogui %*
`;
    fs.writeFileSync(path.join(targetDir, 'run.bat'), runBatScript, 'utf8');

    if (onProgress) onProgress(100, 'Installation Vanilla terminée avec succès !');
    return {
      worldName,
      version,
      path: targetDir,
      jar: serverJarPath
    };
  }
}

module.exports = new VanillaInstallerService();
