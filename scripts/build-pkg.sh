#!/bin/bash
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

echo "=== Packaging de l'Installeur macOS Natif (.pkg) ==="
echo "Application : Cubirium"

# 1. Dossiers de construction
BUILD_TMP="$PROJECT_ROOT/.build-pkg-tmp"
DIST_DIR="$PROJECT_ROOT/dist"
STAGING_APP="$BUILD_TMP/Cubirium.app"
PKG_OUT="$DIST_DIR/mac-Cubirium.pkg"

rm -rf "$BUILD_TMP"
mkdir -p "$BUILD_TMP" "$DIST_DIR"

# 2. Compilation de l'exécutable natif 100 % Rust (Tauri v2)
echo "-> Compilation de l'exécutable natif Rust (cargo build --release)..."
(cd "$PROJECT_ROOT/src-tauri" && cargo build --release)
mkdir -p "$PROJECT_ROOT/Cubirium.app/Contents/MacOS"
cp "$PROJECT_ROOT/src-tauri/target/release/cubirium" "$PROJECT_ROOT/Cubirium.app/Contents/MacOS/Cubirium"
chmod +x "$PROJECT_ROOT/Cubirium.app/Contents/MacOS/Cubirium"

# 2.1 Synchronisation des assets web, icônes et métadonnées (zéro Node.js embarqué)
LOCAL_RESOURCES="$PROJECT_ROOT/Cubirium.app/Contents/Resources"
mkdir -p "$LOCAL_RESOURCES/manager"
rm -rf "$LOCAL_RESOURCES/bin" "$LOCAL_RESOURCES/manager/src" "$LOCAL_RESOURCES/manager/public"
cp -R "$PROJECT_ROOT/manager/public" "$LOCAL_RESOURCES/manager/"
rm -rf "$LOCAL_RESOURCES/manager/logs" "$LOCAL_RESOURCES/manager/app-settings.json" "$LOCAL_RESOURCES/manager/cache" "$LOCAL_RESOURCES/manager/public/cache"
rm -f "$LOCAL_RESOURCES/manager/.welcome-completed"

# Intégration de l'icône macOS (.icns)
if [ -f "$PROJECT_ROOT/src-tauri/icons/icon.icns" ]; then
  cp "$PROJECT_ROOT/src-tauri/icons/icon.icns" "$LOCAL_RESOURCES/AppIcon.icns"
fi

# Création du fichier standard PkgInfo
echo -n "APPL????" > "$PROJECT_ROOT/Cubirium.app/Contents/PkgInfo"

# Mise à jour automatique de Info.plist avec la version de Cargo.toml (source unique de vérité)
APP_VERSION=$(grep -m1 '^version' "$PROJECT_ROOT/src-tauri/Cargo.toml" | sed -E 's/.*"([^"]+)".*/\1/')
if [ -z "$APP_VERSION" ]; then
  echo "Erreur: impossible de lire la version dans src-tauri/Cargo.toml" >&2
  exit 1
fi
TAURI_VERSION=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$PROJECT_ROOT/src-tauri/tauri.conf.json','utf8')).version)")
PKG_VERSION=$(node -e "console.log(JSON.parse(require('fs').readFileSync('$PROJECT_ROOT/package.json','utf8')).version)")
if [ "$APP_VERSION" != "$TAURI_VERSION" ] || [ "$APP_VERSION" != "$PKG_VERSION" ]; then
  echo "Erreur: versions désynchronisées (Cargo.toml=$APP_VERSION, tauri.conf.json=$TAURI_VERSION, package.json=$PKG_VERSION). Lancez npm run version:set -- $APP_VERSION" >&2
  exit 1
fi
PLIST_FILE="$PROJECT_ROOT/Cubirium.app/Contents/Info.plist"
if [ -f "$PROJECT_ROOT/src-tauri/Info.plist" ]; then
  cp "$PROJECT_ROOT/src-tauri/Info.plist" "$PLIST_FILE"
fi
if [ -f "$PLIST_FILE" ] && [ -x /usr/libexec/PlistBuddy ]; then
  /usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $APP_VERSION" "$PLIST_FILE" 2>/dev/null || true
  /usr/libexec/PlistBuddy -c "Set :CFBundleVersion $APP_VERSION" "$PLIST_FILE" 2>/dev/null || true
elif [ -f "$PLIST_FILE" ]; then
  sed -i '' "s/<string>[0-9]*\.[0-9]*\.[0-9]*<\/string>/<string>$APP_VERSION<\/string>/g" "$PLIST_FILE" 2>/dev/null || true
fi

# 3. Préparation du bundle .app (100 % Rust)
echo "-> Préparation du bundle .app..."
cp -R "$PROJECT_ROOT/Cubirium.app" "$STAGING_APP"
RESOURCES_DIR="$STAGING_APP/Contents/Resources"

if [ -f "$PROJECT_ROOT/src-tauri/icons/icon.icns" ]; then
  cp "$PROJECT_ROOT/src-tauri/icons/icon.icns" "$RESOURCES_DIR/AppIcon.icns"
fi

# 6. Signature de code ad-hoc
echo "-> Signature ad-hoc du bundle..."
codesign --force --deep --sign - "$STAGING_APP" 2>/dev/null || true

# 7. Préparation des scripts d'installation (postinstall)
PKG_SCRIPTS="$BUILD_TMP/pkg-scripts"
mkdir -p "$PKG_SCRIPTS"

cat << 'EOF' > "$PKG_SCRIPTS/postinstall"
#!/bin/bash
LOGGED_USER=$(stat -f "%Su" /dev/console 2>/dev/null || echo "")

if [ -z "$LOGGED_USER" ] || [ "$LOGGED_USER" = "root" ]; then
  LOGGED_USER=$(who | awk 'NR==1{print $1}')
fi

APP_TARGET="/Applications/Cubirium.app"

# Retirer les restrictions de quarantaine Apple Gatekeeper
xattr -cr "$APP_TARGET" 2>/dev/null || true

if [ -n "$LOGGED_USER" ] && [ "$LOGGED_USER" != "root" ]; then
  USER_HOME=$(dscl . -read "/Users/$LOGGED_USER" NFSHomeDirectory 2>/dev/null | awk '{print $2}')
  if [ -z "$USER_HOME" ] || [ ! -d "$USER_HOME" ]; then
    USER_HOME="/Users/$LOGGED_USER"
  fi
  USER_UID=$(id -u "$LOGGED_USER" 2>/dev/null || echo "501")

  # Donner la propriété à l'utilisateur connecté sans rendre le bundle modifiable par tout le groupe staff
  chown -R "$LOGGED_USER:staff" "$APP_TARGET" 2>/dev/null || true
  chmod -R u+rwX,go+rX,go-w "$APP_TARGET" 2>/dev/null || true

  # Nettoyer les anciens résidus WebKit uniquement sur une réinstallation propre (évite de casser l'état lors d'une mise à jour)
  SUPPORT_DIR="$USER_HOME/Library/Application Support/Cubirium"
  if [ ! -f "$SUPPORT_DIR/.welcome-v2-completed" ]; then
    rm -rf "$USER_HOME/Library/WebKit/com.gabriel.cubirium" 2>/dev/null || true
    rm -rf "$USER_HOME/Library/WebKit/fr.gabriel.cubirium" 2>/dev/null || true
    rm -rf "$USER_HOME/Library/WebKit/Cubirium" 2>/dev/null || true
    rm -rf "$USER_HOME/Library/Caches/com.gabriel.cubirium" 2>/dev/null || true
    rm -rf "$USER_HOME/Library/Caches/fr.gabriel.cubirium" 2>/dev/null || true
    rm -rf "$USER_HOME/Library/Saved Application State/com.gabriel.cubirium.savedState" 2>/dev/null || true
    rm -rf "$USER_HOME/Library/Saved Application State/fr.gabriel.cubirium.savedState" 2>/dev/null || true
  fi
  rm -rf "$USER_HOME/Library/WebKit/com.gabriel.minecraftservermanager" 2>/dev/null || true
  rm -rf "$USER_HOME/Library/WebKit/fr.gabriel.minecraftservermanager" 2>/dev/null || true
  rm -rf "$USER_HOME/Library/WebKit/Minecraft Server Manager" 2>/dev/null || true
  rm -rf "$USER_HOME/Library/Caches/com.gabriel.minecraftservermanager" 2>/dev/null || true
  rm -rf "$USER_HOME/Library/Caches/fr.gabriel.minecraftservermanager" 2>/dev/null || true
  rm -rf "$USER_HOME/Library/Saved Application State/com.gabriel.minecraftservermanager.savedState" 2>/dev/null || true
  rm -rf "$USER_HOME/Library/Saved Application State/fr.gabriel.minecraftservermanager.savedState" 2>/dev/null || true

  # Créer le raccourci sur le Bureau
  if [ -d "$USER_HOME/Desktop" ]; then
    rm -rf "$USER_HOME/Desktop/Minecraft Server Manager" 2>/dev/null || true
    rm -rf "$USER_HOME/Desktop/Minecraft Server Manager.app" 2>/dev/null || true
    rm -rf "$USER_HOME/Desktop/Cubirium" 2>/dev/null || true
    DESKTOP_SHORTCUT="$USER_HOME/Desktop/Cubirium.app"
    rm -rf "$DESKTOP_SHORTCUT" 2>/dev/null || true
    ln -sf "$APP_TARGET" "$DESKTOP_SHORTCUT"
    chown -h "$LOGGED_USER" "$DESKTOP_SHORTCUT" 2>/dev/null || true
  fi

  # Enregistrer l'application auprès de LaunchServices et rafraîchir l'icône du Bureau
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$APP_TARGET" 2>/dev/null || true
  launchctl asuser "$USER_UID" /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$APP_TARGET" 2>/dev/null || true
  touch "$APP_TARGET" 2>/dev/null || true
  if [ -e "$DESKTOP_SHORTCUT" ]; then
    touch -h "$DESKTOP_SHORTCUT" 2>/dev/null || true
  fi

  # Vérification et installation automatique du tout dernier runtime Java (Java 25) à l'installation de l'application
  TARGET_RUNTIME="$USER_HOME/Library/Application Support/Cubirium/runtime/java-25"
  JAVA_EXISTS=0
  if [ -x "$TARGET_RUNTIME/bin/java" ] || [ -x "$TARGET_RUNTIME/Contents/Home/bin/java" ]; then
    JAVA_EXISTS=1
  fi
  if [ -x "/opt/homebrew/opt/openjdk@25/bin/java" ] || [ -x "/usr/local/opt/openjdk@25/bin/java" ]; then
    JAVA_EXISTS=1
  fi

  if [ "$JAVA_EXISTS" -eq 0 ]; then
    mkdir -p "$USER_HOME/Library/Application Support/Cubirium/runtime"
    ARCH_NAME=$(uname -m)
    ADOPT_ARCH="x64"
    if [ "$ARCH_NAME" = "arm64" ]; then
      ADOPT_ARCH="aarch64"
    fi
    TMP_PKG_JAVA=$(mktemp /tmp/cubirium_temurin25.XXXXXX)
    TMP_EXTRACT=$(mktemp -d /tmp/cubirium_temurin25_extract.XXXXXX)
    cleanup_java_tmp() {
      rm -f "$TMP_PKG_JAVA"
      rm -rf "$TMP_EXTRACT"
    }
    trap cleanup_java_tmp EXIT
    if curl -fsSL --max-time 120 -o "$TMP_PKG_JAVA" "https://api.adoptium.net/v3/binary/latest/25/ga/mac/${ADOPT_ARCH}/jre/hotspot/normal/eclipse" && [ -s "$TMP_PKG_JAVA" ]; then
      tar -xzf "$TMP_PKG_JAVA" -C "$TMP_EXTRACT" 2>/dev/null || true
      FOUND_HOME=$(find "$TMP_EXTRACT" -name "Home" -type d | head -n 1)
      if [ -n "$FOUND_HOME" ] && [ -x "$FOUND_HOME/bin/java" ]; then
        rm -rf "$TARGET_RUNTIME"
        PARENT_DIR=$(dirname "$(dirname "$FOUND_HOME")")
        cp -R "$PARENT_DIR" "$TARGET_RUNTIME" 2>/dev/null || cp -R "$FOUND_HOME" "$TARGET_RUNTIME" 2>/dev/null || true
      fi
    fi
    cleanup_java_tmp
    trap - EXIT
    chown -R "$LOGGED_USER:staff" "$USER_HOME/Library/Application Support/Cubirium" 2>/dev/null || true
  fi

  # Lancer l'application dans la session graphique de l'utilisateur
  launchctl asuser "$USER_UID" open "$APP_TARGET" 2>/dev/null || \
  sudo -u "$LOGGED_USER" open "$APP_TARGET" 2>/dev/null || \
  open "$APP_TARGET" 2>/dev/null || true
else
  open "$APP_TARGET" 2>/dev/null || true
fi

exit 0
EOF

chmod +x "$PKG_SCRIPTS/postinstall"

# 8. Création de la racine du paquet
PKG_ROOT="$BUILD_TMP/pkg_root"
mkdir -p "$PKG_ROOT"
cp -R "$STAGING_APP" "$PKG_ROOT/"

# 9. Compilation du paquet .pkg natif
echo "-> Génération du paquet natif .pkg..."
rm -f "$PKG_OUT"
pkgbuild --root "$PKG_ROOT" \
  --identifier "fr.gabriel.cubirium" \
  --version "$APP_VERSION" \
  --install-location "/Applications" \
  --scripts "$PKG_SCRIPTS" \
  "$PKG_OUT"

rm -rf "$BUILD_TMP"

echo ""
echo "=== Paquet .pkg généré avec succès ! ==="
echo "Emplacement : $PKG_OUT"
ls -lh "$PKG_OUT"
