#!/usr/bin/env node
/**
 * Met à jour la version Cubirium en une seule commande sur toutes les métadonnées internes
 * (Cargo.toml, tauri.conf.json, package.json et Info.plist) — compatible macOS et Windows.
 *
 * Usage : node scripts/set-version.js 2.0.6
 *    ou : npm run version:set -- 2.0.6
 */
const fs = require("fs");
const path = require("path");

const rawArg = (process.argv[2] || "").trim().replace(/^v/, "");
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(rawArg)) {
  console.error("Usage : node scripts/set-version.js <x.y.z>");
  process.exit(1);
}

const root = path.resolve(__dirname, "..");

function updateJsonVersion(relPath) {
  const filePath = path.join(root, relPath);
  const raw = fs.readFileSync(filePath, "utf8");
  const data = JSON.parse(raw);
  data.version = rawArg;
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const out = JSON.stringify(data, null, 2).replace(/\n/g, eol) + (raw.endsWith("\n") ? eol : "");
  fs.writeFileSync(filePath, out, "utf8");
  // Relire pour valider le JSON écrit
  JSON.parse(fs.readFileSync(filePath, "utf8"));
  console.log(`OK ${relPath} -> ${rawArg}`);
}

function updateCargoToml(relPath) {
  const filePath = path.join(root, relPath);
  const raw = fs.readFileSync(filePath, "utf8");
  const updated = raw.replace(/^version\s*=\s*"[^"]+"/m, `version = "${rawArg}"`);
  if (updated === raw && !raw.includes(`version = "${rawArg}"`)) {
    console.error(`Impossible de mettre à jour version dans ${relPath}`);
    process.exit(1);
  }
  fs.writeFileSync(filePath, updated, "utf8");
  console.log(`OK ${relPath} -> ${rawArg}`);
}

function updateInfoPlist(relPath) {
  const filePath = path.join(root, relPath);
  if (!fs.existsSync(filePath)) return;
  const raw = fs.readFileSync(filePath, "utf8");
  const updated = raw
    .replace(
      /(<key>CFBundleShortVersionString<\/key>\s*<string>)[^<]+(<\/string>)/,
      `$1${rawArg}$2`
    )
    .replace(
      /(<key>CFBundleVersion<\/key>\s*<string>)[^<]+(<\/string>)/,
      `$1${rawArg}$2`
    );
  fs.writeFileSync(filePath, updated, "utf8");
  console.log(`OK ${relPath} -> ${rawArg}`);
}

updateCargoToml(path.join("src-tauri", "Cargo.toml"));
updateJsonVersion(path.join("src-tauri", "tauri.conf.json"));
updateJsonVersion("package.json");
updateInfoPlist(path.join("src-tauri", "Info.plist"));
console.log(`\nVersion Cubirium synchronisée sur ${rawArg} (source unique pour macOS, Windows et l'UI).`);
