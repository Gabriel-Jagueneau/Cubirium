const os = require('os');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

function readJarEntry(jarPath, entryPath) {
  const isWin = process.platform === 'win32';
  if (isWin) {
    try {
      const normForward = entryPath.replace(/\\/g, '/');
      const normBack = entryPath.replace(/\//g, '\\');
      try {
        return execSync(`tar -xOf "${jarPath}" "${normForward}" 2>nul`, { maxBuffer: 1024 * 1024, windowsHide: true }).toString('utf8');
      } catch (_) {
        return execSync(`tar -xOf "${jarPath}" "${normBack}" 2>nul`, { maxBuffer: 1024 * 1024, windowsHide: true }).toString('utf8');
      }
    } catch (_) {
      try {
        const norm = entryPath.replace(/\\/g, '/');
        const ps = `Add-Type -AssemblyName System.IO.Compression.FileSystem; $z = [System.IO.Compression.ZipFile]::OpenRead('${jarPath.replace(/'/g, "''")}'); $e = $z.Entries | Where-Object { ($_.FullName -replace '\\\\','/') -eq '${norm}' } | Select-Object -First 1; if ($e) { $sr = New-Object System.IO.StreamReader($e.Open()); $sr.ReadToEnd() }`;
        return execSync(`powershell -NoProfile -NonInteractive -Command "${ps}"`, { maxBuffer: 1024 * 1024, windowsHide: true }).toString('utf8');
      } catch (__) {
        return '';
      }
    }
  } else {
    try {
      return execSync(`/usr/bin/unzip -p "${jarPath}" "${entryPath}" 2>/dev/null || unzip -p "${jarPath}" "${entryPath}" 2>/dev/null`, { maxBuffer: 1024 * 1024 }).toString('utf8');
    } catch (_) {
      return '';
    }
  }
}

// Liste ciblée des mods purement client (moteurs graphiques et cosmétiques sans code serveur)
// connus pour planter systématiquement sur un serveur dédié headless
const STRICT_CLIENT_CRASH_PATTERNS = [
  // Graphismes, shaders, moteurs de rendu exclusivement client
  /optifine/i,
  /sodium[_-]?fabric/i,
  /rubidium/i,
  /embeddium/i,
  /iris-mc|\biris-/i,
  /oculus/i,
  /canvas/i,
  /indium/i,
  /reeses[_-]?sodium/i,
  /sodium[_-]?extra/i,
  /entityculling/i,
  /cullleaves/i,
  /lambdynamiclights/i,
  /fabric[_-]?skyboxes/i,
  /custom[_-]?fog/i,
  /nvidium/i,
  /vulkanmod/i,
  /gpumemleakfix/i,

  // HUD, Écrans personnalisés, Menus exclusivement client
  /fancymenu/i,
  /drippy/i,
  /customloadingscreen/i,
  /\bmodmenu-/i,
  /betterf3/i,
  /inventoryhud/i,
  /armorstatushud/i,
  /chat[_-]?heads/i,
  /authme[_-]?client/i,
  /borderless/i,
  /fullscreenwindowed/i,

  // Animations et cosmétiques visuels client
  /skinlayers3d|3d[_-]?skin[_-]?layers/i,
  /waveycapes/i,
  /notenoughanimations/i,
  /firstperson/i,
  /eatinganimation/i,
  /visuallayers/i,
  /customskinloader/i,
  /physicsmod[_-]client/i,
  /dynamic[_-]?crosshair/i,
  /visuality/i,

  // Utilitaires de schéma / capture / zoom client
  /replaymod/i,
  /minihud/i,
  /litematica/i,
  /tweakeroo/i,
  /itemscroller/i,
  /freecam/i,
  /zoomify/i,
  /ok[_-]?zoomer/i,
  /wi[_-]?zoom/i,
  /logical[_-]?zoom/i,
  /gammautils/i
];

function isPlausibleMcVersion(v) {
  if (!v) return false;
  const s = String(v).trim();
  // Versions modernes CalVer (26.1, 26.1.2, 26.3...)
  if (/^2[5-9]\.\d+(?:\.\d+)?$/.test(s)) return true;
  // Versions classiques 1.7.x -> 1.29.x
  if (/^1\.(?:[7-9]|[12]\d)(?:\.\d{1,2})?$/.test(s)) return true;
  // Versions historiques connues 1.2.5 -> 1.6.4
  if (/^1\.(?:2\.5|3\.2|4\.7|5\.2|6\.4)$/.test(s)) return true;
  return false;
}

function compareMcVersionsDesc(a, b) {
  const pa = String(a || '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b || '').split('.').map(n => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return db - da;
  }
  return 0;
}

function neoForgeToMcVersion(nfVer) {
  if (!nfVer) return null;
  const parts = String(nfVer).trim().split('.').map(p => p.replace(/[^0-9].*$/, '')).filter(Boolean);
  if (parts.length < 2) return null;
  const major = parseInt(parts[0], 10);
  if (Number.isNaN(major)) return null;
  // NeoForge 26.x+ utilise <year>.<drop>.<hotfix>.<build> (ex: 26.1.2.130 -> 26.1.2, 26.3.0.119 -> 26.3)
  if (major >= 25) {
    if (parts.length >= 4 && parts[2] !== '0') {
      return `${parts[0]}.${parts[1]}.${parts[2]}`;
    }
    return `${parts[0]}.${parts[1]}`;
  }
  // NeoForge 20.x - 21.x utilise <mcMinor>.<mcPatch>.<build> (ex: 21.8.57 -> 1.21.8, 21.0.167 -> 1.21)
  if (major >= 20 && major <= 24) {
    const patch = parts[1];
    return patch === '0' ? `1.${major}` : `1.${major}.${patch}`;
  }
  return null;
}

function forgeMajorToMcVersion(forgeVer) {
  if (!forgeVer) return null;
  const majorMatch = String(forgeVer).trim().match(/^(\d+)/);
  if (!majorMatch) return null;
  const major = parseInt(majorMatch[1], 10);
  const map = {
    66: '26.3', 65: '26.2', 64: '26.1.2', 63: '26.1.1', 62: '26.1',
    61: '1.21.11', 60: '1.21.10', 59: '1.21.9', 58: '1.21.8', 57: '1.21.7',
    56: '1.21.6', 55: '1.21.5', 54: '1.21.4', 53: '1.21.3', 52: '1.21.1', 51: '1.21',
    50: '1.20.6', 49: '1.20.4', 48: '1.20.2', 47: '1.20.1', 46: '1.20',
    45: '1.19.4', 44: '1.19.3', 43: '1.19.2', 41: '1.19',
    40: '1.18.2', 39: '1.18.1', 38: '1.18',
    37: '1.17.1', 36: '1.16.5', 31: '1.15.2', 28: '1.14.4'
  };
  return map[major] || null;
}

function parseTomlDependencies(tomlContent) {
  const deps = {};
  if (!tomlContent) return deps;
  // Supprimer les commentaires TOML hors chaînes (approximation sûre sur les lignes)
  const cleaned = tomlContent.replace(/(^|\s)#[^\r\n]*/g, '$1');
  const blocks = cleaned.split(/^\s*\[\[/m);
  for (const rawBlock of blocks) {
    if (!/^dependencies/i.test(rawBlock.trim())) continue;
    const modIdMatch = rawBlock.match(/modId\s*=\s*["']([^"']+)["']/i);
    if (!modIdMatch) continue;
    const id = modIdMatch[1].trim().toLowerCase();
    const rangeMatch = rawBlock.match(/versionRange\s*=\s*["']([^"']+)["']/i);
    const typeMatch = rawBlock.match(/type\s*=\s*["']([^"']+)["']/i);
    const mandatoryMatch = rawBlock.match(/mandatory\s*=\s*(true|false)/i);
    const sideMatch = rawBlock.match(/side\s*=\s*["']([^"']+)["']/i);
    const isRequired = typeMatch
      ? typeMatch[1].toLowerCase() === 'required'
      : (mandatoryMatch ? mandatoryMatch[1].toLowerCase() === 'true' : true);
    deps[id] = {
      versionRange: rangeMatch ? rangeMatch[1].trim() : null,
      required: isRequired,
      side: sideMatch ? sideMatch[1].trim().toUpperCase() : 'BOTH'
    };
  }
  return deps;
}

function parseMcVersionRange(rawRange) {
  if (!rawRange) return null;
  if (Array.isArray(rawRange)) {
    const valid = rawRange.map(r => extractMcVersionFromRange(r)).filter(Boolean);
    if (valid.length === 0) return null;
    valid.sort((a, b) => compareMcVersionsDesc(a.version, b.version));
    return {
      min: valid[valid.length - 1].version,
      minInclusive: true,
      max: valid[0].version,
      maxInclusive: true
    };
  }
  const str = String(rawRange).trim();
  if (!str || str === '*') return null;

  // Format Maven : [1.21.6,), [1.20.6,1.21.9), [1.21.6,1.21.8], [1.21.8]
  const m = str.match(/^([\[\(])\s*([^,\[\]\(\)]*)\s*(?:,\s*([^,\[\]\(\)]*)\s*)?([\]\)])$/);
  if (m) {
    const [, openB, lowerRaw, upperRaw, closeB] = m;
    const hasComma = str.includes(',');
    const min = lowerRaw && isPlausibleMcVersion(lowerRaw.trim()) ? lowerRaw.trim() : null;
    const max = upperRaw && isPlausibleMcVersion(upperRaw.trim()) ? upperRaw.trim() : null;
    if (!hasComma && min) {
      return { min, minInclusive: openB === '[', max: min, maxInclusive: closeB === ']' };
    }
    if (min || max) {
      return {
        min,
        minInclusive: openB === '[',
        max,
        maxInclusive: closeB === ']'
      };
    }
    return null;
  }

  // Format Fabric / SemVer : ~1.21.8 (>=1.21.8 <1.22), ^1.21.4 (>=1.21.4 <2.0), 1.21.x (>=1.21 <1.22)
  const tilde = str.match(/^~\s*([0-9]+\.[0-9]+(?:\.[0-9]+)?)$/);
  if (tilde && isPlausibleMcVersion(tilde[1])) {
    const parts = tilde[1].split('.').map(n => parseInt(n, 10));
    const upper = parts.length >= 2 ? `${parts[0]}.${parts[1] + 1}` : null;
    return { min: tilde[1], minInclusive: true, max: upper, maxInclusive: false };
  }
  const caret = str.match(/^\^\s*([0-9]+\.[0-9]+(?:\.[0-9]+)?)$/);
  if (caret && isPlausibleMcVersion(caret[1])) {
    const parts = caret[1].split('.').map(n => parseInt(n, 10));
    const upper = parts[0] >= 25 ? `${parts[0] + 1}.0` : `${parts[0]}.${(parts[1] || 0) + 1}`;
    return { min: caret[1], minInclusive: true, max: upper, maxInclusive: false };
  }
  const wild = str.match(/^([0-9]+\.[0-9]+)\.(?:x|\*)$/i);
  if (wild && isPlausibleMcVersion(wild[1])) {
    const parts = wild[1].split('.').map(n => parseInt(n, 10));
    return { min: wild[1], minInclusive: true, max: `${parts[0]}.${parts[1] + 1}`, maxInclusive: false };
  }

  // Format Fabric / SemVer : >=1.21.6 <=1.21.8, >=1.21.6 <1.21.9, =1.21.8
  let min = null, minInclusive = true, max = null, maxInclusive = true;
  const ge = str.match(/>=\s*([0-9]+\.[0-9]+(?:\.[0-9]+)?)/);
  const gt = !ge ? str.match(/>\s*([0-9]+\.[0-9]+(?:\.[0-9]+)?)/) : null;
  const le = str.match(/<=\s*([0-9]+\.[0-9]+(?:\.[0-9]+)?)/);
  const lt = !le ? str.match(/<\s*([0-9]+\.[0-9]+(?:\.[0-9]+)?)/) : null;
  if (ge && isPlausibleMcVersion(ge[1])) { min = ge[1]; minInclusive = true; }
  else if (gt && isPlausibleMcVersion(gt[1])) { min = gt[1]; minInclusive = false; }
  if (le && isPlausibleMcVersion(le[1])) { max = le[1]; maxInclusive = true; }
  else if (lt && isPlausibleMcVersion(lt[1])) { max = lt[1]; maxInclusive = false; }
  if (min || max) return { min, minInclusive, max, maxInclusive };

  const exact = str.match(/^=?\s*([0-9]+\.[0-9]+(?:\.[0-9]+)?)$/);
  if (exact && isPlausibleMcVersion(exact[1])) {
    return { min: exact[1], minInclusive: true, max: exact[1], maxInclusive: true };
  }
  return null;
}

function isVersionInMcRange(ver, range) {
  if (!ver || !range) return true;
  if (range.min) {
    const cmp = compareMcVersionsDesc(ver, range.min); // > 0 means ver < range.min
    if (range.minInclusive !== false ? cmp > 0 : cmp >= 0) return false;
  }
  if (range.max) {
    const cmp = compareMcVersionsDesc(ver, range.max); // < 0 means ver > range.max
    if (range.maxInclusive !== false ? cmp < 0 : cmp <= 0) return false;
  }
  return true;
}

function intersectMcRanges(ranges) {
  let effMin = null, effMinInc = true;
  let effMax = null, effMaxInc = true;
  for (const r of ranges) {
    if (!r) continue;
    if (r.min) {
      if (!effMin) {
        effMin = r.min; effMinInc = r.minInclusive !== false;
      } else {
        const cmp = compareMcVersionsDesc(r.min, effMin); // < 0 means r.min > effMin
        if (cmp < 0) { effMin = r.min; effMinInc = r.minInclusive !== false; }
        else if (cmp === 0) { effMinInc = effMinInc && (r.minInclusive !== false); }
      }
    }
    if (r.max) {
      if (!effMax) {
        effMax = r.max; effMaxInc = r.maxInclusive !== false;
      } else {
        const cmp = compareMcVersionsDesc(r.max, effMax); // > 0 means r.max < effMax
        if (cmp > 0) { effMax = r.max; effMaxInc = r.maxInclusive !== false; }
        else if (cmp === 0) { effMaxInc = effMaxInc && (r.maxInclusive !== false); }
      }
    }
  }
  if (!effMin && !effMax) return null;
  // Vérifier que l'intersection n'est pas vide (effMin <= effMax)
  if (effMin && effMax) {
    const cmp = compareMcVersionsDesc(effMin, effMax); // < 0 means effMin > effMax
    if (cmp < 0 || (cmp === 0 && (!effMinInc || !effMaxInc))) return null;
  }
  return { min: effMin, minInclusive: effMinInc, max: effMax, maxInclusive: effMaxInc };
}

function extractMcVersionFromRange(rawRange) {
  if (!rawRange) return null;
  if (Array.isArray(rawRange)) {
    const valid = rawRange
      .map(item => extractMcVersionFromRange(item))
      .filter(Boolean);
    if (valid.length === 0) return null;
    valid.sort((a, b) => compareMcVersionsDesc(a.version, b.version));
    return { version: valid[0].version, exact: true, isRange: valid.length > 1 };
  }

  const str = String(rawRange).trim();
  if (!str || str === '*') return null;

  // Format Maven : [1.21.8], [1.21.8,1.22), [1.21.6,1.21.8], [1.21.4,)
  const mavenMatch = str.match(/^([\[\(])\s*([^,\[\]\(\)]*)\s*(?:,\s*([^,\[\]\(\)]*)\s*)?([\]\)])$/);
  if (mavenMatch) {
    const [, openBracket, lowerRaw, upperRaw, closeBracket] = mavenMatch;
    const lower = lowerRaw && isPlausibleMcVersion(lowerRaw.trim()) ? lowerRaw.trim() : null;
    const upper = upperRaw && isPlausibleMcVersion(upperRaw.trim()) ? upperRaw.trim() : null;

    if (lower && !upperRaw && openBracket === '[' && closeBracket === ']') {
      return { version: lower, exact: true, isRange: false };
    }
    // Borne supérieure incluse (ex: [1.21.6,1.21.8]) -> privilégier la borne haute incluse
    if (upper && closeBracket === ']') {
      return { version: upper, exact: lower === upper, isRange: lower !== upper };
    }
    // Borne inférieure incluse (ex: [1.21.8,1.22) ou [1.21.8,))
    if (lower) {
      return { version: lower, exact: false, isRange: true };
    }
    return null;
  }

  // Format Fabric / SemVer : >=1.21.6 <=1.21.8, ~1.21.8, ^1.21.8, =1.21.8, 1.21.x
  const normalized = str.replace(/\.x\b/gi, '');
  const leMatch = normalized.match(/<=\s*([0-9]+\.[0-9]+(?:\.[0-9]+)?)/);
  if (leMatch && isPlausibleMcVersion(leMatch[1])) {
    return { version: leMatch[1], exact: false, isRange: true };
  }
  const exactMatch = normalized.match(/^=?\s*([0-9]+\.[0-9]+(?:\.[0-9]+)?)$/);
  if (exactMatch && isPlausibleMcVersion(exactMatch[1])) {
    return { version: exactMatch[1], exact: true, isRange: false };
  }
  const allMatches = [...normalized.matchAll(/(?:^|[^0-9.])([0-9]+\.[0-9]+(?:\.[0-9]+)?)(?=$|[^0-9.])/g)]
    .map(m => m[1])
    .filter(isPlausibleMcVersion);
  if (allMatches.length > 0) {
    return { version: allMatches[0], exact: false, isRange: true };
  }
  return null;
}

function extractMcVersionFromFilename(filename) {
  if (!filename) return null;
  const base = String(filename).replace(/\.jar$/i, '');

  // 1. Marqueurs explicites : mc1.21.8, mc-1.21.8, [1.21.8], minecraft-1.21.8
  const explicitPatterns = [
    /(?:^|[^a-z])(?:mc|minecraft)[-_+ ]?([0-9]+\.[0-9]+(?:\.[0-9]+)?)(?=$|[^0-9.])/gi,
    /\[([0-9]+\.[0-9]+(?:\.[0-9]+)?)\]/g
  ];
  for (const re of explicitPatterns) {
    const found = [...base.matchAll(re)].map(m => m[1]).filter(isPlausibleMcVersion);
    if (found.length > 0) {
      found.sort((a, b) => (b.split('.').length - a.split('.').length) || compareMcVersionsDesc(a, b));
      return found[0];
    }
  }

  // 2. Scan de toutes les versions MC plausibles dans le nom (évite les versions du mod comme 1.0.4 ou 14.0)
  const candidates = [...base.matchAll(/(?:^|[^0-9.])([0-9]+\.[0-9]+(?:\.[0-9]+)?)(?=$|[^0-9.])/g)]
    .map(m => m[1])
    .filter(isPlausibleMcVersion);
  if (candidates.length === 0) return null;

  // Privilégier les versions précises à 3 segments (ex: 1.21.8) ou 26.x sur les versions génériques à 2 segments
  candidates.sort((a, b) => {
    const aSpec = a.startsWith('1.') ? a.split('.').length : 3;
    const bSpec = b.startsWith('1.') ? b.split('.').length : 3;
    if (aSpec !== bSpec) return bSpec - aSpec;
    return compareMcVersionsDesc(a, b);
  });
  return candidates[0];
}

function extractLoaderHintFromFilename(filename) {
  if (!filename) return null;
  const lower = String(filename).toLowerCase();
  // Correspondance stricte par séparateurs pour éviter les faux positifs (ex: kotlinforforge, forgotten, reforged)
  if (/(?:^|[^a-z])neoforge(?:$|[^a-z])/.test(lower)) return 'neoforge';
  if (/(?:^|[^a-z])quilt(?:$|[^a-z])/.test(lower)) return 'quilt';
  if (/(?:^|[^a-z])fabric(?:$|[^a-z])/.test(lower)) return 'fabric';
  if (/(?:^|[^a-z])forge(?:$|[^a-z])/.test(lower)) return 'forge';
  return null;
}

function extractJarEntriesToDir(jarPath, entryPaths, destDir) {
  if (!entryPaths || entryPaths.length === 0) return;
  const isWin = process.platform === 'win32';
  for (const entryPath of entryPaths) {
    try {
      if (isWin) {
        const norm = entryPath.replace(/\\/g, '/');
        execSync(`tar -xf "${jarPath}" -C "${destDir}" "${norm}" 2>nul`, { stdio: 'ignore', windowsHide: true });
      } else {
        execSync(`/usr/bin/unzip -q -o "${jarPath}" "${entryPath}" -d "${destDir}" 2>/dev/null || unzip -q -o "${jarPath}" "${entryPath}" -d "${destDir}" 2>/dev/null`, { stdio: 'ignore' });
      }
    } catch (_) {}
  }
}

class ModFilterService {
  constructor() {}

  /**
   * Inspecte les métadonnées d'un fichier jar individuel (support multi-loader inclus)
   */
  inspectJar(jarPath, { isServerPack = false } = {}) {
    const filename = path.basename(jarPath);
    let isClientOnly = false;
    let reason = null;
    let modId = null;
    let modName = null;
    let detectedMcVersion = null;
    let mcVersionIsExact = false;
    let detectedLoaderVersion = null;
    let hasManifest = false;

    const supportedLoaders = new Set();
    const manifestReasons = [];
    const manifestClientFlags = [];
    const detectedMcRanges = [];

    const acceptMcCandidate = (candidate, rawRange = null) => {
      if (rawRange) {
        const parsedRange = parseMcVersionRange(rawRange);
        if (parsedRange) detectedMcRanges.push(parsedRange);
      }
      if (!candidate || !candidate.version || !isPlausibleMcVersion(candidate.version)) return;
      if (!detectedMcVersion) {
        detectedMcVersion = candidate.version;
        mcVersionIsExact = !!candidate.exact;
        return;
      }
      // Préférer une version exacte ou plus précise (ex: 1.21.8 vs 1.21)
      if (!mcVersionIsExact && candidate.exact) {
        detectedMcVersion = candidate.version;
        mcVersionIsExact = true;
      } else if (candidate.version.startsWith(`${detectedMcVersion}.`)) {
        detectedMcVersion = candidate.version;
        mcVersionIsExact = !!candidate.exact;
      }
    };

    // 1. Inspection Fabric (fabric.mod.json)
    try {
      const fabricJson = readJarEntry(jarPath, 'fabric.mod.json');
      if (fabricJson && fabricJson.trim()) {
        hasManifest = true;
        supportedLoaders.add('fabric');
        const parsed = JSON.parse(fabricJson);
        modId = parsed.id || modId;
        modName = parsed.name || modName;

        const hasServerEntrypoint = parsed.entrypoints && (parsed.entrypoints.server || parsed.entrypoints.main);
        const onlyClientEntrypoint = parsed.entrypoints && parsed.entrypoints.client && !parsed.entrypoints.server && !parsed.entrypoints.main;

        if (parsed.environment === 'client' || (onlyClientEntrypoint && !hasServerEntrypoint)) {
          manifestClientFlags.push(true);
          manifestReasons.push("Déclaré réservé au client dans fabric.mod.json");
        } else {
          manifestClientFlags.push(false);
          manifestReasons.push("Compatible serveur (Fabric)");
        }

        if (parsed.depends && parsed.depends.minecraft) {
          acceptMcCandidate(extractMcVersionFromRange(parsed.depends.minecraft), parsed.depends.minecraft);
        }
        if (parsed.depends && parsed.depends.fabricloader && !detectedLoaderVersion) {
          const lv = String(parsed.depends.fabricloader).match(/([0-9]+\.[0-9]+(?:\.[0-9]+)?)/);
          if (lv) detectedLoaderVersion = lv[1];
        }
      }
    } catch (_) {}

    // 2. Inspection NeoForge (META-INF/neoforge.mods.toml)
    try {
      const neoToml = readJarEntry(jarPath, 'META-INF/neoforge.mods.toml');
      if (neoToml && neoToml.trim()) {
        hasManifest = true;
        supportedLoaders.add('neoforge');

        const idMatch = neoToml.match(/modId\s*=\s*["']([^"']+)["']/i);
        if (idMatch && !modId) modId = idMatch[1];
        const nameMatch = neoToml.match(/displayName\s*=\s*["']([^"']+)["']/i);
        if (nameMatch && !modName) modName = nameMatch[1];

        const deps = parseTomlDependencies(neoToml);
        if (deps.neoforge && deps.neoforge.versionRange) {
          const lv = deps.neoforge.versionRange.match(/([0-9]+(?:\.[0-9]+)+)/);
          if (lv) detectedLoaderVersion = lv[1];
        }
        if (deps.minecraft && deps.minecraft.versionRange) {
          acceptMcCandidate(extractMcVersionFromRange(deps.minecraft.versionRange), deps.minecraft.versionRange);
        } else if (detectedLoaderVersion) {
          const derived = neoForgeToMcVersion(detectedLoaderVersion);
          if (derived) acceptMcCandidate({ version: derived, exact: false, isRange: true });
        }

        const modBlocks = neoToml.split(/\[\[mods\]\]/i).slice(1);
        let declaredClientOnly = false;
        for (const block of modBlocks) {
          const modDef = block.split(/\[\[/)[0];
          if (/side\s*=\s*["']CLIENT["']/i.test(modDef) || /clientSideOnly\s*=\s*true/i.test(modDef)) {
            declaredClientOnly = true;
            break;
          }
        }
        manifestClientFlags.push(declaredClientOnly);
        manifestReasons.push(declaredClientOnly ? "Déclaré réservé au client dans neoforge.mods.toml" : "Compatible serveur (NeoForge)");
      }
    } catch (_) {}

    // 3. Inspection Forge (META-INF/mods.toml)
    try {
      const forgeToml = readJarEntry(jarPath, 'META-INF/mods.toml');
      if (forgeToml && forgeToml.trim()) {
        hasManifest = true;
        const deps = parseTomlDependencies(forgeToml);
        const isActuallyNeoOnly = Boolean(deps.neoforge && deps.neoforge.required && !deps.forge);
        supportedLoaders.add(isActuallyNeoOnly ? 'neoforge' : 'forge');

        const idMatch = forgeToml.match(/modId\s*=\s*["']([^"']+)["']/i);
        if (idMatch && !modId) modId = idMatch[1];
        const nameMatch = forgeToml.match(/displayName\s*=\s*["']([^"']+)["']/i);
        if (nameMatch && !modName) modName = nameMatch[1];

        let forgeDepVer = null;
        if (deps.neoforge && deps.neoforge.versionRange) {
          const lv = deps.neoforge.versionRange.match(/([0-9]+(?:\.[0-9]+)+)/);
          if (lv && !detectedLoaderVersion) detectedLoaderVersion = lv[1];
        }
        if (deps.forge && deps.forge.versionRange) {
          const lv = deps.forge.versionRange.match(/([0-9]+(?:\.[0-9]+)*)/);
          if (lv) {
            forgeDepVer = lv[1];
            if (!detectedLoaderVersion) detectedLoaderVersion = lv[1];
          }
        }

        if (deps.minecraft && deps.minecraft.versionRange) {
          acceptMcCandidate(extractMcVersionFromRange(deps.minecraft.versionRange), deps.minecraft.versionRange);
        } else if (isActuallyNeoOnly && detectedLoaderVersion) {
          const derived = neoForgeToMcVersion(detectedLoaderVersion);
          if (derived) acceptMcCandidate({ version: derived, exact: false, isRange: true });
        } else if (forgeDepVer && !detectedMcVersion) {
          const derivedForgeMc = forgeMajorToMcVersion(forgeDepVer);
          if (derivedForgeMc) acceptMcCandidate({ version: derivedForgeMc, exact: false, isRange: true });
        }

        const modBlocks = forgeToml.split(/\[\[mods\]\]/i).slice(1);
        let declaredClientOnly = false;
        for (const block of modBlocks) {
          const modDef = block.split(/\[\[/)[0];
          if (/side\s*=\s*["']CLIENT["']/i.test(modDef) || /clientSideOnly\s*=\s*true/i.test(modDef)) {
            declaredClientOnly = true;
            break;
          }
        }
        manifestClientFlags.push(declaredClientOnly);
        manifestReasons.push(declaredClientOnly ? "Déclaré réservé au client dans mods.toml" : "Compatible serveur (Forge)");
      }
    } catch (_) {}

    // 4. Inspection Quilt (quilt.mod.json)
    try {
      const quiltJson = readJarEntry(jarPath, 'quilt.mod.json');
      if (quiltJson && quiltJson.trim()) {
        hasManifest = true;
        supportedLoaders.add('quilt');
        const parsed = JSON.parse(quiltJson);
        if (parsed.quilt_loader && parsed.quilt_loader.id && !modId) modId = parsed.quilt_loader.id;
        if (parsed.quilt_loader && parsed.quilt_loader.metadata && parsed.quilt_loader.metadata.name && !modName) {
          modName = parsed.quilt_loader.metadata.name;
        }
        const isClient = parsed.quilt_loader && parsed.quilt_loader.environment === 'client';
        manifestClientFlags.push(Boolean(isClient));
        manifestReasons.push(isClient ? "Déclaré réservé au client dans quilt.mod.json" : "Compatible serveur (Quilt)");
        if (parsed.quilt_loader && Array.isArray(parsed.quilt_loader.depends)) {
          const mcDep = parsed.quilt_loader.depends.find(d => d && d.id === 'minecraft');
          if (mcDep && mcDep.versions) acceptMcCandidate(extractMcVersionFromRange(mcDep.versions), mcDep.versions);
        }
      }
    } catch (_) {}

    // 5. Inspection Legacy Forge 1.7.10 - 1.12.2 (mcmod.info)
    if (!hasManifest) {
      try {
        const mcmodInfo = readJarEntry(jarPath, 'mcmod.info');
        if (mcmodInfo && mcmodInfo.trim()) {
          hasManifest = true;
          supportedLoaders.add('forge');
          try {
            const parsed = JSON.parse(mcmodInfo);
            const m = Array.isArray(parsed) ? parsed[0] : (parsed.modList ? parsed.modList[0] : null);
            if (m) {
              modId = m.modid || modId;
              modName = m.name || modName;
              if (m.mcversion && isPlausibleMcVersion(m.mcversion)) {
                acceptMcCandidate({ version: m.mcversion, exact: true, isRange: false }, m.mcversion);
              }
            }
          } catch (_) {}
          manifestClientFlags.push(false);
          manifestReasons.push("Compatible serveur (Legacy Forge)");
        }
      } catch (_) {}
    }

    // 5-bis. Inspection Jar-in-Jar (META-INF/jarjar/metadata.json) pour les conteneurs (ex: KotlinForForge, bibliothèques bundlées)
    if (!hasManifest) {
      try {
        const jarJarMetaRaw = readJarEntry(jarPath, 'META-INF/jarjar/metadata.json');
        if (jarJarMetaRaw && jarJarMetaRaw.trim()) {
          const jarJarMeta = JSON.parse(jarJarMetaRaw);
          const nestedPaths = (Array.isArray(jarJarMeta.jars) ? jarJarMeta.jars : [])
            .map(j => j && j.path)
            .filter(p => typeof p === 'string' && p.toLowerCase().endsWith('.jar'))
            // Ignorer les bibliothèques purement runtime (stdlib, coroutines, netty, guava, etc.)
            .filter(p => !/(?:kotlin-stdlib|kotlin-reflect|kotlinx-|guava|netty|gson|slf4j|annotations|jsr305)/i.test(path.basename(p)))
            .slice(0, 6);

          if (nestedPaths.length > 0) {
            const tmpJj = fs.mkdtempSync(path.join(os.tmpdir(), 'cubirium_jj_'));
            try {
              extractJarEntriesToDir(jarPath, nestedPaths, tmpJj);
              for (const rel of nestedPaths) {
                const fullNested = path.join(tmpJj, rel);
                if (!fs.existsSync(fullNested)) continue;
                const subInfo = this.inspectJar(fullNested, { isServerPack });
                if (subInfo.hasManifest) {
                  hasManifest = true;
                  for (const l of (subInfo.supportedLoaders || [])) supportedLoaders.add(l);
                  if (!modId && subInfo.modId) modId = subInfo.modId;
                  if (!modName && subInfo.modName && subInfo.modName !== subInfo.filename) modName = subInfo.modName;
                  if (subInfo.detectedMcVersion) {
                    acceptMcCandidate({ version: subInfo.detectedMcVersion, exact: false, isRange: true });
                  }
                  if (subInfo.mcVersionRange) {
                    detectedMcRanges.push(subInfo.mcVersionRange);
                  }
                  manifestClientFlags.push(Boolean(subInfo.isClientOnly));
                  if (subInfo.reason) manifestReasons.push(subInfo.reason);
                }
              }
            } finally {
              try { fs.rmSync(tmpJj, { recursive: true, force: true }); } catch (_) {}
            }
          }
        }
      } catch (_) {}
    }

    // Statut client/serveur agrégé sur tous les manifests trouvés
    if (manifestClientFlags.length > 0) {
      isClientOnly = manifestClientFlags.every(Boolean);
      reason = isClientOnly
        ? manifestReasons[0]
        : (manifestReasons.find(r => r.startsWith('Compatible')) || manifestReasons[0]);
    }

    // 6. Règle spéciale : si c'est un pack de serveur officiel, tous les mods sont conservés
    if (isServerPack) {
      isClientOnly = false;
      reason = "Inclus d'office (Pack de serveur)";
    } else {
      // 7. Heuristiques sur le nom de fichier :
      if (!hasManifest || isClientOnly) {
        for (const pattern of STRICT_CLIENT_CRASH_PATTERNS) {
          if (pattern.test(filename)) {
            isClientOnly = true;
            reason = `Mod client visuel identifié (${pattern.source})`;
            break;
          }
        }
      } else {
        for (const crashPattern of [/optifine/i, /embeddium/i, /rubidium/i, /oculus/i]) {
          if (crashPattern.test(filename)) {
            isClientOnly = true;
            reason = `Moteur graphique client incompatible serveur (${crashPattern.source})`;
            break;
          }
        }
      }
    }

    // 8. Heuristique intelligente sur le nom de fichier pour la version MC :
    // - Ne jamais capturer la version du mod (ex: 1.0.5) ni contredire la plage déclarée dans le manifest
    // - Compléter ou affiner si le manifest n'a donné qu'une plage large (ex: >=1.21 ou [1.21.4,1.22))
    const manifestRange = intersectMcRanges(detectedMcRanges);
    const fnMcVersion = extractMcVersionFromFilename(filename);
    if (fnMcVersion) {
      const fitsManifest = !manifestRange || isVersionInMcRange(fnMcVersion, manifestRange);
      if (!detectedMcVersion) {
        detectedMcVersion = fnMcVersion;
      } else if (fitsManifest && (!mcVersionIsExact || fnMcVersion.startsWith(`${detectedMcVersion}.`))) {
        detectedMcVersion = fnMcVersion;
      }
    }

    // Normalisation générale si une version NeoForge (ex: 21.8.x / 20.4.x) s'est glissée comme version MC
    if (detectedMcVersion && /^(?:20|21)\.\d+/.test(detectedMcVersion)) {
      const mapped = neoForgeToMcVersion(detectedMcVersion);
      if (mapped) detectedMcVersion = mapped;
    }

    // Résolution du loader pour ce JAR (avec prise en compte du nom de fichier pour les JARs multi-loaders)
    const fnLoaderHint = extractLoaderHintFromFilename(filename);
    if (supportedLoaders.size === 0 && fnLoaderHint) {
      supportedLoaders.add(fnLoaderHint);
    }

    const supportedLoadersList = Array.from(supportedLoaders);
    let detectedLoader = null;
    if (fnLoaderHint && supportedLoaders.has(fnLoaderHint)) {
      detectedLoader = fnLoaderHint;
    } else if (supportedLoadersList.length === 1) {
      detectedLoader = supportedLoadersList[0];
    } else if (supportedLoadersList.length > 1) {
      // Multi-loader sans indice dans le nom : priorité Forge / NeoForge / Fabric / Quilt
      const priority = ['forge', 'neoforge', 'fabric', 'quilt'];
      detectedLoader = priority.find(l => supportedLoaders.has(l)) || supportedLoadersList[0];
    }

    const stats = fs.existsSync(jarPath) ? fs.statSync(jarPath) : { size: 0 };

    const mcVersionRange = intersectMcRanges(detectedMcRanges);

    return {
      filename,
      filepath: jarPath,
      size: stats.size,
      modId: modId || filename.replace(/\.jar$/i, ''),
      modName: modName || filename,
      hasManifest,
      isClientOnly,
      detectedLoader,
      supportedLoaders: supportedLoadersList,
      detectedMcVersion,
      mcVersionRange,
      detectedLoaderVersion: null,
      reason: reason || (isClientOnly ? 'Mod purement client' : 'Compatible serveur')
    };
  }

  /**
   * Analyse un dossier contenant des fichiers jars ou un zip de modpack
   */
  async analyze(sourcePath, onProgress) {
    if (!fs.existsSync(sourcePath)) {
      throw new Error(`Le chemin source n'existe pas: ${sourcePath}`);
    }

    const stat = fs.statSync(sourcePath);
    let workingDir = sourcePath;
    let isTempZip = false;

    // Si c'est un fichier ZIP / mrpack
    if (stat.isFile() && (sourcePath.toLowerCase().endsWith('.zip') || sourcePath.toLowerCase().endsWith('.mrpack'))) {
      if (onProgress) onProgress(5, "Décompression de l'archive du modpack...", 0, 0);
      const tempExtract = path.join(os.tmpdir(), `modpack_extract_${Date.now()}`);
      fs.mkdirSync(tempExtract, { recursive: true });
      if (process.platform === 'win32') {
        try {
          execSync(`tar -xf "${sourcePath}" -C "${tempExtract}" 2>nul`, { stdio: 'ignore', windowsHide: true });
        } catch (_) {
          execSync(`powershell -NoProfile -NonInteractive -Command "Expand-Archive -LiteralPath '${sourcePath}' -DestinationPath '${tempExtract}' -Force"`, { stdio: 'ignore', windowsHide: true });
        }
      } else {
        execSync(`/usr/bin/unzip -q "${sourcePath}" -d "${tempExtract}" 2>/dev/null || unzip -q "${sourcePath}" -d "${tempExtract}" 2>/dev/null`);
      }
      workingDir = tempExtract;
      isTempZip = true;
    }

    // Détection si la source est un Pack Serveur officiel
    const sourceBase = path.basename(sourcePath).toLowerCase();
    const parentBase = path.basename(path.dirname(sourcePath)).toLowerCase();
    const isServerPack = /server[_\s-]*pack|server[_\s-]*files|serverpack|serverfiles/i.test(sourceBase) ||
      /server[_\s-]*pack|server[_\s-]*files|serverpack|serverfiles/i.test(parentBase) ||
      fs.existsSync(path.join(workingDir, 'server.properties')) ||
      fs.existsSync(path.join(workingDir, 'run.sh')) ||
      fs.existsSync(path.join(workingDir, 'run.bat')) ||
      fs.existsSync(path.join(workingDir, 'server.jar')) ||
      fs.existsSync(path.join(path.dirname(workingDir), 'server.properties')) ||
      fs.existsSync(path.join(path.dirname(workingDir), 'run.sh')) ||
      fs.existsSync(path.join(path.dirname(workingDir), 'server.jar'));

    // Trouver tous les fichiers .jar
    const jarFiles = [];
    if (stat.isFile() && sourcePath.toLowerCase().endsWith('.jar')) {
      jarFiles.push(sourcePath);
    } else {
      const findJars = (dir) => {
        try {
          const entries = fs.readdirSync(dir, { withFileTypes: true });
          for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
              if (!entry.name.startsWith('.')) {
                findJars(fullPath);
              }
            } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.jar')) {
              jarFiles.push(fullPath);
            }
          }
        } catch (e) {}
      };
      findJars(workingDir);
    }

    const totalJars = jarFiles.length;
    if (onProgress) {
      onProgress(15, `${totalJars} mod(s) détecté(s), début du tri intelligent...`, 0, totalJars);
    }

    // Analyse Modrinth mrpack index si présent
    const modrinthIndex = path.join(workingDir, 'modrinth.index.json');
    let modrinthServerUnsupported = new Set();
    let modrinthServerSupported = new Set();
    let packGameVersion = null;
    let packLoader = null;
    let packLoaderVersion = null;

    if (fs.existsSync(modrinthIndex)) {
      try {
        const mdata = JSON.parse(fs.readFileSync(modrinthIndex, 'utf8'));
        if (mdata.dependencies) {
          packGameVersion = mdata.dependencies.minecraft || null;
          if (mdata.dependencies['fabric-loader']) {
            packLoader = 'fabric';
            packLoaderVersion = mdata.dependencies['fabric-loader'];
          } else if (mdata.dependencies['neoforge']) {
            packLoader = 'neoforge';
            packLoaderVersion = mdata.dependencies['neoforge'];
          } else if (mdata.dependencies['forge']) {
            packLoader = 'forge';
            packLoaderVersion = mdata.dependencies['forge'];
          } else if (mdata.dependencies['quilt-loader']) {
            packLoader = 'quilt';
            packLoaderVersion = mdata.dependencies['quilt-loader'];
          }
        }
        if (mdata.files && Array.isArray(mdata.files)) {
          for (const f of mdata.files) {
            if (f.path) {
              const fname = path.basename(f.path);
              if (f.env && f.env.server === 'unsupported') {
                modrinthServerUnsupported.add(fname);
              } else if (f.env && (f.env.server === 'required' || f.env.server === 'optional')) {
                modrinthServerSupported.add(fname);
              }
            }
          }
        }
      } catch (e) {}
    }

    // Analyse CurseForge manifest.json si présent (dans workingDir ou son parent immédiat)
    const cfManifestCandidates = [
      path.join(workingDir, 'manifest.json'),
      path.join(path.dirname(workingDir), 'manifest.json')
    ];
    for (const cfPath of cfManifestCandidates) {
      if (!packGameVersion && fs.existsSync(cfPath)) {
        try {
          const cf = JSON.parse(fs.readFileSync(cfPath, 'utf8'));
          if (cf && cf.minecraft) {
            if (cf.minecraft.version && isPlausibleMcVersion(cf.minecraft.version)) {
              packGameVersion = cf.minecraft.version;
            }
            if (Array.isArray(cf.minecraft.modLoaders)) {
              const primary = cf.minecraft.modLoaders.find(ml => ml && ml.primary) || cf.minecraft.modLoaders[0];
              if (primary && primary.id) {
                const mlMatch = String(primary.id).match(/^(neoforge|forge|fabric|quilt)[-_](.+)$/i);
                if (mlMatch) {
                  packLoader = mlMatch[1].toLowerCase();
                  packLoaderVersion = mlMatch[2];
                }
              }
            }
          }
        } catch (_) {}
      }
    }

    const serverMods = [];
    const clientOnlyMods = [];
    const strictManifestLoaderCounts = {};
    const strictFilenameLoaderCounts = {};
    const allLoaderCounts = {};
    const preferredLoaderCounts = {};
    const versionCounts = {};
    const loaderVersionVotes = {};

    for (let i = 0; i < jarFiles.length; i++) {
      const jarPath = jarFiles[i];
      const filename = path.basename(jarPath);
      const pct = totalJars > 0 ? (15 + Math.round(((i + 1) / totalJars) * 80)) : 95;
      if (onProgress) {
        onProgress(pct, `Tri du mod ${i + 1}/${totalJars} : ${filename}`, i + 1, totalJars);
      }

      const info = this.inspectJar(jarPath, { isServerPack });
      if (modrinthServerUnsupported.has(info.filename)) {
        info.isClientOnly = true;
        info.reason = "Marqué 'env.server: unsupported' dans modrinth.index.json";
      } else if (modrinthServerSupported.has(info.filename)) {
        info.isClientOnly = false;
        info.reason = "Compatible serveur selon modrinth.index.json";
      }

      const loaders = Array.isArray(info.supportedLoaders) && info.supportedLoaders.length > 0
        ? info.supportedLoaders
        : (info.detectedLoader ? [info.detectedLoader] : []);

      if (loaders.length === 1) {
        if (info.hasManifest) {
          strictManifestLoaderCounts[loaders[0]] = (strictManifestLoaderCounts[loaders[0]] || 0) + 1;
        } else {
          strictFilenameLoaderCounts[loaders[0]] = (strictFilenameLoaderCounts[loaders[0]] || 0) + 1;
        }
      }
      for (const l of loaders) {
        allLoaderCounts[l] = (allLoaderCounts[l] || 0) + 1;
      }
      if (info.detectedLoader) {
        preferredLoaderCounts[info.detectedLoader] = (preferredLoaderCounts[info.detectedLoader] || 0) + 1;
      }
      if (info.detectedMcVersion) {
        versionCounts[info.detectedMcVersion] = (versionCounts[info.detectedMcVersion] || 0) + 1;
      }
      if (info.detectedLoaderVersion && info.detectedLoader) {
        const key = `${info.detectedLoader}:${info.detectedLoaderVersion}`;
        loaderVersionVotes[key] = (loaderVersionVotes[key] || 0) + 1;
      }

      if (info.isClientOnly) {
        clientOnlyMods.push(info);
      } else {
        serverMods.push(info);
      }
    }

    if (onProgress) {
      onProgress(100, `Tri terminé : ${serverMods.length} mods serveur, ${clientOnlyMods.length} mods client exclus.`, totalJars, totalJars);
    }

    // Déterminer les loaders compatibles avec l'ensemble des mods
    const modsWithLoaderInfo = [...serverMods, ...clientOnlyMods].filter(
      m => (Array.isArray(m.supportedLoaders) && m.supportedLoaders.length > 0) || m.detectedLoader
    );
    let supportedLoaders = [];
    if (modsWithLoaderInfo.length > 0) {
      let common = null;
      for (const m of modsWithLoaderInfo) {
        const set = new Set(
          (Array.isArray(m.supportedLoaders) && m.supportedLoaders.length > 0)
            ? m.supportedLoaders
            : [m.detectedLoader]
        );
        if (common === null) {
          common = set;
        } else {
          common = new Set([...common].filter(x => set.has(x)));
        }
      }
      supportedLoaders = common && common.size > 0
        ? Array.from(common)
        : Object.entries(allLoaderCounts).sort((a, b) => b[1] - a[1]).map(([k]) => k);
    }

    // Déterminer le loader prédominant :
    // 1. Manifest du modpack (Modrinth / CurseForge)
    // 2. Mods mono-loader avec vrai manifest interne (neoforge.mods.toml / mods.toml / fabric.mod.json)
    // 3. Mods mono-loader détectés par nom de fichier
    // 4. Vote préféré des mods multi-loader
    let detectedLoader = packLoader || null;
    if (!detectedLoader) {
      const sortedStrictManifest = Object.entries(strictManifestLoaderCounts).sort((a, b) => b[1] - a[1]);
      if (sortedStrictManifest.length > 0) {
        detectedLoader = sortedStrictManifest[0][0];
      }
    }
    if (!detectedLoader) {
      const sortedStrictFn = Object.entries(strictFilenameLoaderCounts).sort((a, b) => b[1] - a[1]);
      if (sortedStrictFn.length > 0) {
        detectedLoader = sortedStrictFn[0][0];
      }
    }
    if (!detectedLoader) {
      const sortedPreferred = Object.entries(preferredLoaderCounts).sort((a, b) => b[1] - a[1]);
      if (sortedPreferred.length > 0) {
        detectedLoader = sortedPreferred[0][0];
      }
    }
    if (!detectedLoader) detectedLoader = 'fabric';
    if (supportedLoaders.length === 0) supportedLoaders = [detectedLoader];
    else if (!supportedLoaders.includes(detectedLoader)) supportedLoaders.unshift(detectedLoader);

    // Déterminer la version Minecraft prédominante (à égalité : version la plus précise puis plus récente)
    let detectedMcVersion = packGameVersion || null;
    if (!detectedMcVersion) {
      const sortedVersions = Object.entries(versionCounts).sort((a, b) => {
        if (b[1] !== a[1]) return b[1] - a[1];
        const aSpec = a[0].startsWith('1.') ? a[0].split('.').length : 3;
        const bSpec = b[0].startsWith('1.') ? b[0].split('.').length : 3;
        if (bSpec !== aSpec) return bSpec - aSpec;
        return compareMcVersionsDesc(a[0], b[0]);
      });
      if (sortedVersions.length > 0) detectedMcVersion = sortedVersions[0][0];
    }
    const mcVersionDetected = Boolean(detectedMcVersion);
    if (!detectedMcVersion) detectedMcVersion = '1.21.1';

    let detectedLoaderVersion = packLoaderVersion || null;
    if (!detectedLoaderVersion) {
      const matchingVotes = Object.entries(loaderVersionVotes)
        .filter(([k]) => k.startsWith(`${detectedLoader}:`))
        .sort((a, b) => b[1] - a[1]);
      if (matchingVotes.length > 0) {
        detectedLoaderVersion = matchingVotes[0][0].split(':').slice(1).join(':');
      }
    }

    const mcVersionRange = intersectMcRanges(
      [...serverMods, ...clientOnlyMods].map(m => m.mcVersionRange).filter(Boolean)
    );

    return {
      isZip: isTempZip,
      workingDir,
      tempExtractDir: isTempZip ? workingDir : null,
      totalCount: jarFiles.length,
      detectedLoader,
      supportedLoaders,
      detectedMcVersion,
      mcVersionDetected,
      mcVersionRange,
      detectedLoaderVersion,
      isServerPack,
      serverMods,
      clientOnlyMods
    };
  }

  /**
   * Déploie les mods serveur filtrés vers le dossier mods cible
   */
  async deployServerMods(analysisResult, targetModsDir, overrideSelection = null, onProgress = null, keepAllMods = false) {
    if (!fs.existsSync(targetModsDir)) {
      fs.mkdirSync(targetModsDir, { recursive: true });
    }

    const allMods = [...(analysisResult.serverMods || []), ...(analysisResult.clientOnlyMods || [])];
    let toInstall = analysisResult.serverMods || [];

    if (keepAllMods) {
      toInstall = allMods;
    } else if (overrideSelection && Array.isArray(overrideSelection) && overrideSelection.length > 0) {
      const selSet = new Set(overrideSelection.map(s => String(s).trim().toLowerCase()));
      toInstall = allMods.filter(m => selSet.has(m.filename.trim().toLowerCase()));
    }

    let installedCount = 0;
    const installedList = [];
    const totalMods = toInstall.length;

    for (const mod of toInstall) {
      const dest = path.join(targetModsDir, mod.filename);
      fs.copyFileSync(mod.filepath, dest);
      installedCount++;
      installedList.push(mod.filename);
      if (onProgress && totalMods > 0 && (installedCount % 10 === 0 || installedCount === totalMods)) {
        const pct = 15 + Math.round((installedCount / totalMods) * 15);
        onProgress(pct, `Déploiement des mods serveur (${installedCount}/${totalMods})...`);
      }
    }

    // Nettoyage éventuel du dossier temporaire extrait
    if (analysisResult.tempExtractDir && fs.existsSync(analysisResult.tempExtractDir)) {
      try {
        fs.rmSync(analysisResult.tempExtractDir, { recursive: true, force: true });
      } catch (e) {}
    }

    return {
      installedCount,
      installedList,
      targetModsDir
    };
  }
}

module.exports = new ModFilterService();
