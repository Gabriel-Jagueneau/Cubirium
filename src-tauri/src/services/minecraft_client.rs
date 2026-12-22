use crate::services::config::{app_support_dir, get_settings};
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedLauncherAccount {
    pub uuid: String,
    pub username: String,
    pub is_active_in_launcher: bool,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ServersDatRoot {
    #[serde(default)]
    servers: Vec<ServerDatEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ServerDatEntry {
    name: String,
    ip: String,
    #[serde(rename = "acceptTextures", skip_serializing_if = "Option::is_none")]
    accept_textures: Option<i8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    icon: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    hidden: Option<i8>,
}

/// Retourne le répertoire `.minecraft` officiel selon l'OS.
pub fn official_minecraft_dir() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        return dirs::home_dir().map(|h| h.join("Library/Application Support/minecraft"));
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            return Some(PathBuf::from(appdata).join(".minecraft"));
        }
        return dirs::data_dir().map(|d| d.join(".minecraft"));
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        return dirs::home_dir().map(|h| h.join(".minecraft"));
    }
}

/// Vérifie si le Launcher Minecraft officiel est installé sur la machine.
pub fn is_official_launcher_installed() -> bool {
    #[cfg(target_os = "macos")]
    {
        if Path::new("/Applications/Minecraft.app").exists() {
            return true;
        }
        if let Some(h) = dirs::home_dir() {
            if h.join("Applications/Minecraft.app").exists() {
                return true;
            }
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            if PathBuf::from(&local)
                .join("Microsoft/WindowsApps/Minecraft.exe")
                .exists()
            {
                return true;
            }
        }
        for p in [
            r"C:\Program Files (x86)\Minecraft Launcher\MinecraftLauncher.exe",
            r"C:\Program Files\Minecraft Launcher\MinecraftLauncher.exe",
        ] {
            if Path::new(p).exists() {
                return true;
            }
        }
    }
    official_minecraft_dir().map(|d| d.exists()).unwrap_or(false)
}

/// Lit les profils publics (UUID + pseudo) déjà connectés dans le Launcher Minecraft officiel.
/// Ne lit jamais aucun jeton d'authentification ni identifiant sensible.
pub fn detect_launcher_accounts() -> Vec<DetectedLauncherAccount> {
    let Some(mc_dir) = official_minecraft_dir() else {
        return Vec::new();
    };
    let mut found = Vec::new();
    let mut seen = HashSet::new();

    for fname in [
        "launcher_accounts.json",
        "launcher_accounts_microsoft_store.json",
    ] {
        let p = mc_dir.join(fname);
        let Ok(raw) = fs::read_to_string(&p) else {
            continue;
        };
        let Ok(json_val) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let active_local_id = json_val["activeAccountLocalId"]
            .as_str()
            .unwrap_or("")
            .to_string();

        if let Some(accounts) = json_val["accounts"].as_object() {
            for (local_id, acc) in accounts {
                let mp = &acc["minecraftProfile"];
                let Some(raw_uuid) = mp["id"].as_str() else {
                    continue;
                };
                let Some(name) = mp["name"].as_str() else {
                    continue;
                };
                let clean_uuid = raw_uuid.trim().replace('-', "").to_lowercase();
                let clean_name = name.trim().to_string();
                if clean_uuid.len() != 32 || clean_name.is_empty() {
                    continue;
                }
                if seen.insert(clean_uuid.clone()) {
                    found.push(DetectedLauncherAccount {
                        uuid: clean_uuid,
                        username: clean_name,
                        is_active_in_launcher: !active_local_id.is_empty()
                            && local_id == &active_local_id,
                        source: "launcher".to_string(),
                    });
                }
            }
        }
    }

    // Mettre le compte actif du launcher en premier
    found.sort_by(|a, b| {
        b.is_active_in_launcher
            .cmp(&a.is_active_in_launcher)
            .then_with(|| a.username.to_lowercase().cmp(&b.username.to_lowercase()))
    });
    found
}

/// Vérifie si l'utilisateur hôte (un de ses comptes liés) est actuellement connecté dans son propre serveur.
pub fn is_host_in_players_list(players: &[String]) -> bool {
    let cfg = get_settings();
    if cfg.linked_accounts.is_empty() || players.is_empty() {
        return false;
    }
    players.iter().any(|p| {
        cfg.linked_accounts
            .iter()
            .any(|a| a.username.eq_ignore_ascii_case(p.trim()))
    })
}

fn sanitize_profile_key(world_id: &str) -> String {
    let clean: String = world_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .collect();
    format!("cubirium_{}", clean)
}

/// Synchronise les mods du monde (mods serveur + mods client exclus dans `.cubirium-client-only-mods`)
/// vers le dossier isolé `client-instances/<worldId>/mods/` à la manière de CurseForge.
fn sync_client_instance_mods(world_path: &Path, instance_dir: &Path) -> Result<usize, String> {
    let target_mods = instance_dir.join("mods");
    fs::create_dir_all(&target_mods).map_err(|e| format!("Création dossier mods client: {}", e))?;

    let mut desired: std::collections::HashMap<String, PathBuf> = std::collections::HashMap::new();
    for src_dir in [
        world_path.join("mods"),
        world_path.join(".cubirium-client-only-mods"),
    ] {
        if let Ok(rd) = fs::read_dir(&src_dir) {
            for entry in rd.flatten() {
                let p = entry.path();
                if p.is_file()
                    && p.extension()
                        .map(|x| x.eq_ignore_ascii_case("jar"))
                        .unwrap_or(false)
                {
                    if let Some(fname) = p.file_name().and_then(|s| s.to_str()) {
                        desired.entry(fname.to_string()).or_insert(p);
                    }
                }
            }
        }
    }

    // Supprimer les anciens mods obsolètes de l'instance client
    if let Ok(rd) = fs::read_dir(&target_mods) {
        for entry in rd.flatten() {
            let p = entry.path();
            if p.is_file() {
                let fname = entry.file_name().to_string_lossy().to_string();
                if !desired.contains_key(&fname) {
                    let _ = fs::remove_file(&p);
                }
            }
        }
    }

    // Copier ou hard-linker chaque mod souhaité
    let mut synced = 0usize;
    for (fname, src) in &desired {
        let dst = target_mods.join(fname);
        let need_copy = match (fs::metadata(src), fs::metadata(&dst)) {
            (Ok(sm), Ok(dm)) => sm.len() != dm.len(),
            _ => true,
        };
        if need_copy {
            let _ = fs::remove_file(&dst);
            if fs::hard_link(src, &dst).is_err() {
                fs::copy(src, &dst)
                    .map_err(|e| format!("Copie mod client {} échouée: {}", fname, e))?;
            }
        }
        synced += 1;
    }

    Ok(synced)
}

/// Construit une icône 64x64 PNG (base64 brut sans préfixe data:, requis par `servers.dat` NBT et `server-icon.png`).
fn cubirium_server_icon_64_png(public_dir: &Path) -> Option<(Vec<u8>, String)> {
    for cand in [
        public_dir.join("assets").join("logo.png"),
        public_dir.join("assets").join("favicon.png"),
        public_dir.join("favicon.png"),
    ] {
        if let Ok(img) = image::open(&cand) {
            let resized = img.resize_exact(64, 64, image::imageops::FilterType::Lanczos3);
            let mut png_bytes = std::io::Cursor::new(Vec::new());
            if resized.write_to(&mut png_bytes, image::ImageFormat::Png).is_ok() {
                let raw = png_bytes.into_inner();
                let b64 = base64::engine::general_purpose::STANDARD.encode(&raw);
                return Some((raw, b64));
            }
        }
    }
    None
}

/// Écrit ou met à jour `servers.dat` (NBT non compressé) dans l'instance client
/// afin que le serveur apparaisse directement en haut de la liste Multijoueur avec le logo Cubirium.
fn upsert_servers_dat(
    instance_dir: &Path,
    world_id: &str,
    server_address: &str,
    icon_b64: Option<String>,
) -> Result<(), String> {
    let servers_path = instance_dir.join("servers.dat");
    let mut root = if servers_path.exists() {
        fs::read(&servers_path)
            .ok()
            .and_then(|bytes| fastnbt::from_bytes::<ServersDatRoot>(&bytes).ok())
            .unwrap_or(ServersDatRoot {
                servers: Vec::new(),
            })
    } else {
        ServersDatRoot {
            servers: Vec::new(),
        }
    };

    let entry_name = world_id.to_string();
    let legacy_name = format!("Cubirium - {}", world_id);
    root.servers.retain(|s| {
        s.name != entry_name
            && s.name != legacy_name
            && !s.ip.eq_ignore_ascii_case(server_address)
    });
    root.servers.insert(
        0,
        ServerDatEntry {
            name: entry_name,
            ip: server_address.to_string(),
            accept_textures: Some(1),
            icon: icon_b64,
            hidden: Some(0),
        },
    );

    let bytes = fastnbt::to_bytes(&root)
        .map_err(|e| format!("Sérialisation servers.dat échouée: {}", e))?;
    fs::write(&servers_path, bytes).map_err(|e| format!("Écriture servers.dat échouée: {}", e))?;
    Ok(())
}

/// Extrait `(loader_kind, loader_ver)` depuis `loader.txt` ou `launcherVersion`.
fn parse_loader_info(world_path: &Path, world_type: &str, launcher_version: &str) -> (String, Option<String>) {
    let raw = fs::read_to_string(world_path.join("loader.txt"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| launcher_version.to_string());
    let low = raw.to_lowercase();

    if world_type.eq_ignore_ascii_case("vanilla") || world_type.eq_ignore_ascii_case("crossplay") {
        return ("vanilla".to_string(), None);
    }
    let kind = if low.contains("neoforge") {
        "neoforge"
    } else if low.contains("forge") {
        "forge"
    } else if low.contains("fabric") {
        "fabric"
    } else if low.contains("quilt") {
        "quilt"
    } else {
        "vanilla"
    };

    // Extraire le numéro de version du loader (ex. "fabric 0.16.10" ou "NeoForge 21.1.72 (1.21.1)")
    let mut ver: Option<String> = None;
    for tok in raw.split_whitespace().skip(1) {
        let clean = tok.trim_matches(|c| c == '(' || c == ')' || c == ',');
        if clean.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false) {
            ver = Some(clean.to_string());
            break;
        }
    }

    (kind.to_string(), ver)
}

/// S'assure que la version client correspondante existe dans `.minecraft/versions/`
/// et retourne le `lastVersionId` exact à inscrire dans `launcher_profiles.json`.
async fn ensure_client_loader_version(
    mc_dir: &Path,
    mc_version: &str,
    loader_kind: &str,
    loader_ver: Option<&str>,
    java_exec: &str,
) -> Result<String, String> {
    let versions_dir = mc_dir.join("versions");
    let _ = fs::create_dir_all(&versions_dir);

    match loader_kind {
        "vanilla" => Ok(mc_version.to_string()),
        "fabric" => {
            let client = reqwest::Client::builder()
                .timeout(Duration::from_secs(20))
                .user_agent(concat!("Cubirium/", env!("CARGO_PKG_VERSION")))
                .build()
                .map_err(|e| e.to_string())?;
            let resolved_loader = match loader_ver {
                Some(v) if !v.is_empty() && v != mc_version => v.to_string(),
                _ => {
                    let list: Value = client
                        .get(format!("https://meta.fabricmc.net/v2/versions/loader/{}", mc_version))
                        .send()
                        .await
                        .map_err(|e| format!("Erreur Fabric Meta: {}", e))?
                        .json()
                        .await
                        .map_err(|e| e.to_string())?;
                    list.as_array()
                        .and_then(|arr| arr.first())
                        .and_then(|e| e["loader"]["version"].as_str())
                        .ok_or_else(|| format!("Aucun loader Fabric trouvé pour Minecraft {}", mc_version))?
                        .to_string()
                }
            };
            let version_id = format!("fabric-loader-{}-{}", resolved_loader, mc_version);
            let vdir = versions_dir.join(&version_id);
            let vjson = vdir.join(format!("{}.json", version_id));
            if !vjson.exists() {
                let profile_url = format!(
                    "https://meta.fabricmc.net/v2/versions/loader/{}/{}/profile/json",
                    mc_version, resolved_loader
                );
                let resp = client
                    .get(&profile_url)
                    .send()
                    .await
                    .map_err(|e| format!("Téléchargement profil Fabric échoué: {}", e))?;
                if !resp.status().is_success() {
                    return Err(format!("Profil client Fabric introuvable (HTTP {}).", resp.status().as_u16()));
                }
                let raw = resp.text().await.map_err(|e| e.to_string())?;
                fs::create_dir_all(&vdir).map_err(|e| e.to_string())?;
                fs::write(&vjson, raw).map_err(|e| e.to_string())?;
            }
            Ok(version_id)
        }
        "quilt" => {
            let client = reqwest::Client::builder()
                .timeout(Duration::from_secs(20))
                .user_agent(concat!("Cubirium/", env!("CARGO_PKG_VERSION")))
                .build()
                .map_err(|e| e.to_string())?;
            let resolved_loader = match loader_ver {
                Some(v) if !v.is_empty() && v != mc_version => v.to_string(),
                _ => {
                    let list: Value = client
                        .get(format!("https://meta.quiltmc.org/v3/versions/loader/{}", mc_version))
                        .send()
                        .await
                        .map_err(|e| format!("Erreur Quilt Meta: {}", e))?
                        .json()
                        .await
                        .map_err(|e| e.to_string())?;
                    list.as_array()
                        .and_then(|arr| arr.first())
                        .and_then(|e| e["loader"]["version"].as_str())
                        .ok_or_else(|| format!("Aucun loader Quilt trouvé pour Minecraft {}", mc_version))?
                        .to_string()
                }
            };
            let version_id = format!("quilt-loader-{}-{}", resolved_loader, mc_version);
            let vdir = versions_dir.join(&version_id);
            let vjson = vdir.join(format!("{}.json", version_id));
            if !vjson.exists() {
                let profile_url = format!(
                    "https://meta.quiltmc.org/v3/versions/loader/{}/{}/profile/json",
                    mc_version, resolved_loader
                );
                let resp = client
                    .get(&profile_url)
                    .send()
                    .await
                    .map_err(|e| format!("Téléchargement profil Quilt échoué: {}", e))?;
                if !resp.status().is_success() {
                    return Err(format!("Profil client Quilt introuvable (HTTP {}).", resp.status().as_u16()));
                }
                let raw = resp.text().await.map_err(|e| e.to_string())?;
                fs::create_dir_all(&vdir).map_err(|e| e.to_string())?;
                fs::write(&vjson, raw).map_err(|e| e.to_string())?;
            }
            Ok(version_id)
        }
        "neoforge" | "forge" => {
            // 1. Vérifier si une version client correspondante est déjà installée dans .minecraft/versions/
            if let Ok(rd) = fs::read_dir(&versions_dir) {
                let mut candidates: Vec<String> = rd
                    .flatten()
                    .filter(|e| e.path().is_dir())
                    .map(|e| e.file_name().to_string_lossy().to_string())
                    .filter(|name| {
                        let low = name.to_lowercase();
                        if loader_kind == "neoforge" {
                            if let Some(lv) = loader_ver {
                                low.contains("neoforge") && low.contains(&lv.to_lowercase())
                            } else {
                                let prefix = mc_version.strip_prefix("1.").unwrap_or(mc_version);
                                low.starts_with(&format!("neoforge-{}", prefix))
                            }
                        } else {
                            if let Some(lv) = loader_ver {
                                low.contains("forge")
                                    && !low.contains("neoforge")
                                    && low.contains(mc_version)
                                    && low.contains(&lv.to_lowercase())
                            } else {
                                low.starts_with(&format!("{}-forge-", mc_version))
                            }
                        }
                    })
                    .collect();
                candidates.sort();
                if let Some(best) = candidates.pop() {
                    if versions_dir.join(&best).join(format!("{}.json", best)).exists() {
                        return Ok(best);
                    }
                }
            }

            // 2. Sinon télécharger et exécuter l'installeur client silencieusement (--installClient)
            let client = reqwest::Client::builder()
                .timeout(Duration::from_secs(60))
                .user_agent(concat!("Cubirium/", env!("CARGO_PKG_VERSION")))
                .build()
                .map_err(|e| e.to_string())?;

            let (installer_url, expected_id) = if loader_kind == "neoforge" {
                let lv = match loader_ver {
                    Some(v) if !v.is_empty() && v != mc_version => v.to_string(),
                    _ => {
                        let meta: Value = client
                            .get("https://maven.neoforged.net/api/maven/versions/releases/net/neoforged/neoforge")
                            .send()
                            .await
                            .map_err(|e| format!("Erreur NeoForge Maven: {}", e))?
                            .json()
                            .await
                            .map_err(|e| e.to_string())?;
                        let prefix = format!("{}.", mc_version.strip_prefix("1.").unwrap_or(mc_version));
                        meta["versions"]
                            .as_array()
                            .and_then(|arr| {
                                arr.iter()
                                    .filter_map(|v| v.as_str())
                                    .filter(|v| v.starts_with(&prefix) && !v.contains("beta"))
                                    .last()
                                    .map(|s| s.to_string())
                            })
                            .ok_or_else(|| format!("Aucune version NeoForge trouvée pour {}", mc_version))?
                    }
                };
                (
                    format!(
                        "https://maven.neoforged.net/releases/net/neoforged/neoforge/{}/neoforge-{}-installer.jar",
                        lv, lv
                    ),
                    format!("neoforge-{}", lv),
                )
            } else {
                let lv = match loader_ver {
                    Some(v) if !v.is_empty() && v != mc_version => v.to_string(),
                    _ => {
                        let promos: Value = client
                            .get("https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json")
                            .send()
                            .await
                            .map_err(|e| format!("Erreur Forge promos: {}", e))?
                            .json()
                            .await
                            .map_err(|e| e.to_string())?;
                        let rec = promos["promos"][format!("{}-recommended", mc_version)].as_str();
                        let lat = promos["promos"][format!("{}-latest", mc_version)].as_str();
                        rec.or(lat)
                            .ok_or_else(|| format!("Aucune version Forge trouvée pour {}", mc_version))?
                            .to_string()
                    }
                };
                let full_ver = if lv.starts_with(&format!("{}-", mc_version)) {
                    lv.clone()
                } else {
                    format!("{}-{}", mc_version, lv)
                };
                (
                    format!(
                        "https://maven.minecraftforge.net/net/minecraftforge/forge/{}/forge-{}-installer.jar",
                        full_ver, full_ver
                    ),
                    format!(
                        "{}-forge-{}",
                        mc_version,
                        lv.strip_prefix(&format!("{}-", mc_version)).unwrap_or(&lv)
                    ),
                )
            };

            let tmp_dir = app_support_dir().join("temp-client-installers");
            let _ = fs::create_dir_all(&tmp_dir);
            let installer_jar = tmp_dir.join(format!("{}-installer.jar", expected_id));
            let resp = client
                .get(&installer_url)
                .send()
                .await
                .map_err(|e| format!("Téléchargement installeur {} échoué: {}", loader_kind, e))?;
            if !resp.status().is_success() {
                return Err(format!(
                    "Installeur client {} introuvable (HTTP {}).",
                    loader_kind,
                    resp.status().as_u16()
                ));
            }
            let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
            fs::write(&installer_jar, &bytes).map_err(|e| e.to_string())?;

            let mc_dir_owned = mc_dir.to_path_buf();
            let jar_owned = installer_jar.clone();
            let java_owned = java_exec.to_string();
            let status = tokio::task::spawn_blocking(move || {
                let mut cmd = std::process::Command::new(&java_owned);
                cmd.arg("-jar")
                    .arg(&jar_owned)
                    .arg("--installClient")
                    .arg(&mc_dir_owned);
                #[cfg(target_os = "windows")]
                {
                    use std::os::windows::process::CommandExt;
                    cmd.creation_flags(0x08000000);
                }
                cmd.output()
            })
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| format!("Échec exécution installeur client : {}", e))?;

            let _ = fs::remove_file(&installer_jar);
            if !status.status.success() {
                let err_txt = String::from_utf8_lossy(&status.stderr);
                return Err(format!(
                    "L'installation client {} a échoué : {}",
                    loader_kind,
                    err_txt.lines().last().unwrap_or("erreur inconnue")
                ));
            }

            Ok(expected_id)
        }
        _ => Ok(mc_version.to_string()),
    }
}

/// Construit une icône PNG base64 Data URI depuis le logo Cubirium pour le profil Minecraft Launcher.
fn cubirium_launcher_icon_data_uri(public_dir: &Path) -> String {
    for cand in [
        public_dir.join("assets").join("favicon.png"),
        public_dir.join("favicon.png"),
        public_dir.join("assets").join("logo.png"),
    ] {
        if let Ok(bytes) = fs::read(&cand) {
            if bytes.len() <= 200_000 {
                let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
                return format!("data:image/png;base64,{}", b64);
            }
        }
    }
    "Grass".to_string()
}

/// Calcule la quantité de RAM (en Go) à allouer au client Minecraft (`-Xmx`).
fn resolve_client_ram_gb(world_type: &str) -> u32 {
    let configured = get_settings().client_max_ram_gb;
    if configured > 0 {
        return configured.clamp(2, 64);
    }
    let is_modded = !world_type.eq_ignore_ascii_case("vanilla")
        && !world_type.eq_ignore_ascii_case("crossplay");
    let mut sys = sysinfo::System::new();
    sys.refresh_memory();
    let total_gb = (sys.total_memory() / (1024 * 1024 * 1024)) as u32;
    if is_modded {
        if total_gb >= 12 {
            6
        } else {
            4
        }
    } else {
        4
    }
}

/// Enregistre ou met à jour un profil CurseForge-style dans `.minecraft/launcher_profiles.json`
/// sans jamais altérer les autres profils de l'utilisateur.
fn upsert_launcher_profile(
    mc_dir: &Path,
    world_id: &str,
    version_id: &str,
    instance_dir: &Path,
    icon_uri: &str,
    java_args: &str,
) -> Result<String, String> {
    let profiles_path = mc_dir.join("launcher_profiles.json");
    let mut root: Value = if profiles_path.exists() {
        fs::read_to_string(&profiles_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_else(|| json!({ "profiles": {}, "version": 3 }))
    } else {
        json!({ "profiles": {}, "version": 3 })
    };

    if !root["profiles"].is_object() {
        root["profiles"] = json!({});
    }

    // Supprimer toute ancienne configuration temporaire Cubirium afin de n'en garder qu'une seule active
    if let Some(map) = root["profiles"].as_object_mut() {
        map.retain(|k, _| !k.starts_with("cubirium_"));
    }

    let profile_key = sanitize_profile_key(world_id);
    let now = chrono::Utc::now();
    let created_iso = now.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    // +15s pour garantir que le profil Cubirium reste strictement en tête du tri "ByLastPlayed"
    // même si le Launcher réécrit un timestamp au démarrage.
    let last_used_iso = (now + chrono::Duration::seconds(15))
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let profile_name = world_id.to_string();

    root["profiles"][&profile_key] = json!({
        "created": created_iso,
        "gameDir": instance_dir.to_string_lossy(),
        "icon": icon_uri,
        "javaArgs": java_args,
        "lastUsed": last_used_iso,
        "lastVersionId": version_id,
        "name": profile_name,
        "type": "custom"
    });
    root["selectedProfile"] = json!(&profile_key);

    let serialized = serde_json::to_string_pretty(&root)
        .map_err(|e| format!("Sérialisation launcher_profiles.json échouée: {}", e))?;
    fs::write(&profiles_path, serialized)
        .map_err(|e| format!("Écriture launcher_profiles.json échouée: {}", e))?;

    // Forcer le Launcher officiel sur l'onglet "Minecraft: Java Edition -> Jouer"
    // avec le profil Cubirium sélectionné (évite d'arriver sur Realms ou un autre onglet).
    let _ = sync_launcher_ui_state(
        mc_dir,
        &profile_key,
        &profile_name,
        version_id,
        instance_dir,
        icon_uri,
        java_args,
        &created_iso,
        &last_used_iso,
    );

    Ok(profile_name)
}

/// Supprime les configurations temporaires `cubirium_*` du Launcher Minecraft officiel
/// (appelé à l'arrêt du serveur, à la fermeture et au démarrage de Cubirium).
pub fn cleanup_temporary_launcher_profiles() {
    let Some(mc_dir) = official_minecraft_dir() else {
        return;
    };
    let profiles_path = mc_dir.join("launcher_profiles.json");
    let mut fallback_profile: Option<(String, Value)> = None;

    if let Ok(raw) = fs::read_to_string(&profiles_path) {
        if let Ok(mut root) = serde_json::from_str::<Value>(&raw) {
            let mut modified = false;
            if let Some(map) = root["profiles"].as_object_mut() {
                let before = map.len();
                map.retain(|k, _| !k.starts_with("cubirium_"));
                if map.len() != before {
                    modified = true;
                }
                // Chercher le profil "latest-release" de l'utilisateur pour restaurer proprement la sélection
                if let Some((k, v)) = map
                    .iter()
                    .find(|(_, v)| v["type"].as_str() == Some("latest-release"))
                    .or_else(|| map.iter().next())
                {
                    fallback_profile = Some((k.clone(), v.clone()));
                }
            }
            if root["selectedProfile"]
                .as_str()
                .map(|s| s.starts_with("cubirium_"))
                .unwrap_or(false)
            {
                if let Some((ref fk, _)) = fallback_profile {
                    root["selectedProfile"] = json!(fk);
                } else if let Some(obj) = root.as_object_mut() {
                    obj.remove("selectedProfile");
                }
                modified = true;
            }
            if modified {
                if let Ok(serialized) = serde_json::to_string_pretty(&root) {
                    let _ = fs::write(&profiles_path, serialized);
                }
            }
        }
    }

    // Nettoyer aussi launcher_ui_state.json s'il pointe encore vers une config cubirium_*
    let state_path = mc_dir.join("launcher_ui_state.json");
    if let Ok(raw) = fs::read_to_string(&state_path) {
        if let Some(json_start) = raw.find('{') {
            let prefix = &raw[..json_start];
            if let Ok(mut root) = serde_json::from_str::<Value>(&raw[json_start..]) {
                if let Some(ui_str) = root["data"]["UiSettings"].as_str() {
                    if let Ok(mut ui_settings) = serde_json::from_str::<Value>(ui_str) {
                        let is_cubirium_selected = ui_settings["homePageLastSelected"]
                            ["javaConfiguration"]["id"]
                            .as_str()
                            .map(|s| s.starts_with("cubirium_"))
                            .unwrap_or(false);
                        if is_cubirium_selected {
                            if let Some((fk, fv)) = fallback_profile {
                                ui_settings["homePageLastSelected"]["javaConfiguration"] = json!({
                                    "id": fk,
                                    "name": fv["name"].as_str().unwrap_or(""),
                                    "type": fv["type"].as_str().unwrap_or("latest-release"),
                                    "versionId": fv["lastVersionId"].as_str().unwrap_or("latest-release"),
                                    "icon": fv["icon"].as_str().unwrap_or("Grass"),
                                    "created": fv["created"].as_str().unwrap_or("1970-01-02T00:00:00.000Z"),
                                    "lastUsed": fv["lastUsed"].as_str().unwrap_or("1970-01-02T00:00:00.000Z"),
                                    "resolution": {}
                                });
                            } else if let Some(obj) = ui_settings.as_object_mut() {
                                obj.remove("homePageLastSelected");
                            }
                            if let Ok(new_ui_str) = serde_json::to_string(&ui_settings) {
                                root["data"]["UiSettings"] = Value::String(new_ui_str);
                                if let Ok(body) = serde_json::to_string_pretty(&root) {
                                    let _ = fs::write(&state_path, format!("{}{}", prefix, body));
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

/// Met à jour `launcher_ui_state.json` (en préservant son en-tête `#$ ... $#`) pour que le
/// Launcher officiel s'ouvre directement sur la page Java -> Jouer avec le profil Cubirium.
fn sync_launcher_ui_state(
    mc_dir: &Path,
    profile_key: &str,
    profile_name: &str,
    version_id: &str,
    instance_dir: &Path,
    icon_uri: &str,
    java_args: &str,
    created_iso: &str,
    last_used_iso: &str,
) -> Result<(), String> {
    let state_path = mc_dir.join("launcher_ui_state.json");
    if !state_path.exists() {
        return Ok(());
    }
    let raw = fs::read_to_string(&state_path).map_err(|e| e.to_string())?;
    let Some(json_start) = raw.find('{') else {
        return Ok(());
    };
    let prefix = &raw[..json_start];
    let mut root: Value = serde_json::from_str(&raw[json_start..]).map_err(|e| e.to_string())?;

    let mut ui_settings: Value = root["data"]["UiSettings"]
        .as_str()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_else(|| json!({}));

    ui_settings["lastVisitedPage"] = json!("java");
    ui_settings["homePageLastSelected"] = json!({
        "productId": "java",
        "displayName": "Minecraft: Java Edition",
        "versionId": "retail",
        "javaConfiguration": {
            "id": profile_key,
            "name": profile_name,
            "type": "custom",
            "versionId": version_id,
            "gameDir": instance_dir.to_string_lossy(),
            "icon": icon_uri,
            "javaArgs": java_args,
            "created": created_iso,
            "lastUsed": last_used_iso,
            "resolution": {}
        }
    });

    let ui_settings_str = serde_json::to_string(&ui_settings).map_err(|e| e.to_string())?;
    if !root["data"].is_object() {
        root["data"] = json!({});
    }
    root["data"]["UiSettings"] = Value::String(ui_settings_str);

    let body = serde_json::to_string_pretty(&root).map_err(|e| e.to_string())?;
    fs::write(&state_path, format!("{}{}", prefix, body)).map_err(|e| e.to_string())?;
    Ok(())
}

/// Ferme proprement le Launcher Minecraft officiel s'il est déjà ouvert
/// (sans jamais toucher au processus Java du jeu Minecraft en cours),
/// afin qu'il recharge la nouvelle configuration au redémarrage.
fn close_official_minecraft_launcher_if_running() {
    #[cfg(target_os = "macos")]
    {
        let is_running = std::process::Command::new("pgrep")
            .args(["-f", "Minecraft.app/Contents/MacOS/launcher"])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        if !is_running {
            return;
        }
        let _ = std::process::Command::new("osascript")
            .args(["-e", "tell application \"Minecraft\" to quit"])
            .output();
        for _ in 0..20 {
            std::thread::sleep(Duration::from_millis(120));
            let still = std::process::Command::new("pgrep")
                .args(["-f", "Minecraft.app/Contents/MacOS/launcher"])
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false);
            if !still {
                return;
            }
        }
        let _ = std::process::Command::new("pkill")
            .args(["-f", "Minecraft.app/Contents/MacOS/launcher"])
            .output();
        std::thread::sleep(Duration::from_millis(250));
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        for proc_name in ["Minecraft.exe", "MinecraftLauncher.exe"] {
            let _ = std::process::Command::new("taskkill")
                .args(["/IM", proc_name, "/T"])
                .creation_flags(0x08000000)
                .output();
        }
        std::thread::sleep(Duration::from_millis(600));
    }
}

/// Ouvre l'application officielle Minecraft Launcher (macOS / Windows / Linux).
pub fn open_official_minecraft_launcher() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        if Path::new("/Applications/Minecraft.app").exists() {
            std::process::Command::new("open")
                .args(["-a", "/Applications/Minecraft.app"])
                .spawn()
                .map_err(|e| format!("Impossible d'ouvrir Minecraft.app : {}", e))?;
            return Ok(());
        }
        if let Some(h) = dirs::home_dir() {
            let user_app = h.join("Applications/Minecraft.app");
            if user_app.exists() {
                std::process::Command::new("open")
                    .args(["-a", &user_app.to_string_lossy()])
                    .spawn()
                    .map_err(|e| format!("Impossible d'ouvrir Minecraft.app : {}", e))?;
                return Ok(());
            }
        }
        std::process::Command::new("open")
            .args(["-b", "com.mojang.minecraftlauncher"])
            .spawn()
            .map_err(|e| format!("Launcher Minecraft introuvable : {}", e))?;
        return Ok(());
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            let store_exe = PathBuf::from(&local).join("Microsoft/WindowsApps/Minecraft.exe");
            if store_exe.exists() {
                std::process::Command::new(&store_exe)
                    .creation_flags(0x08000000)
                    .spawn()
                    .map_err(|e| format!("Impossible d'ouvrir Minecraft.exe : {}", e))?;
                return Ok(());
            }
        }
        for exe in [
            r"C:\Program Files (x86)\Minecraft Launcher\MinecraftLauncher.exe",
            r"C:\Program Files\Minecraft Launcher\MinecraftLauncher.exe",
        ] {
            if Path::new(exe).exists() {
                std::process::Command::new(exe)
                    .creation_flags(0x08000000)
                    .spawn()
                    .map_err(|e| format!("Impossible d'ouvrir MinecraftLauncher.exe : {}", e))?;
                return Ok(());
            }
        }
        std::process::Command::new("cmd")
            .args(["/C", "start", "", "minecraft:"])
            .creation_flags(0x08000000)
            .spawn()
            .map_err(|e| format!("Impossible de lancer Minecraft Launcher : {}", e))?;
        return Ok(());
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        std::process::Command::new("minecraft-launcher")
            .spawn()
            .map_err(|e| format!("Impossible de lancer minecraft-launcher : {}", e))?;
        Ok(())
    }
}

/// Désactive l'écran d'accueil d'accessibilité (Narrator) dans l'instance isolée
/// sans écraser les autres réglages du joueur dans `options.txt`.
fn ensure_client_options_no_narrator(instance_dir: &Path) {
    let options_path = instance_dir.join("options.txt");
    let raw = fs::read_to_string(&options_path).unwrap_or_default();
    let eol = if raw.contains("\r\n") { "\r\n" } else { "\n" };

    let mut has_onboard = false;
    let mut has_narrator = false;
    let mut has_hotkey = false;
    let mut changed = !options_path.exists();
    let mut lines: Vec<String> = Vec::new();

    for line in raw.lines() {
        if let Some((k, v)) = line.split_once(':') {
            match k.trim() {
                "onboardAccessibility" => {
                    has_onboard = true;
                    if v.trim() != "false" {
                        lines.push("onboardAccessibility:false".to_string());
                        changed = true;
                    } else {
                        lines.push(line.to_string());
                    }
                    continue;
                }
                "narrator" => {
                    has_narrator = true;
                    lines.push(line.to_string());
                    continue;
                }
                "narratorHotkey" => {
                    has_hotkey = true;
                    lines.push(line.to_string());
                    continue;
                }
                _ => {}
            }
        }
        lines.push(line.to_string());
    }

    if !has_onboard {
        lines.push("onboardAccessibility:false".to_string());
        changed = true;
    }
    if !has_narrator {
        lines.push("narrator:0".to_string());
        changed = true;
    }
    if !has_hotkey {
        lines.push("narratorHotkey:false".to_string());
        changed = true;
    }

    if changed {
        let mut content = lines.join(eol);
        content.push_str(eol);
        let _ = fs::write(&options_path, content);
    }
}

/// Prépare une instance client isolée (CurseForge-style) pour le monde donné,
/// synchronise les mods, pré-remplit `servers.dat`, enregistre le profil dans le Launcher officiel,
/// et lance le Launcher Minecraft.
pub async fn prepare_and_launch_minecraft_client(
    world_path: &Path,
    world_id: &str,
    world_type: &str,
    mc_version: &str,
    launcher_version: &str,
    server_address: &str,
    public_dir: &Path,
    java_exec: &str,
    client_only: bool,
) -> Result<Value, String> {
    let mc_dir = official_minecraft_dir()
        .ok_or_else(|| "Dossier Minecraft officiel introuvable sur cet ordinateur.".to_string())?;
    if !mc_dir.exists() {
        fs::create_dir_all(&mc_dir)
            .map_err(|e| format!("Impossible de préparer le dossier Minecraft : {}", e))?;
    }

    let instance_dir = app_support_dir()
        .join("client-instances")
        .join(sanitize_profile_key(world_id));
    fs::create_dir_all(&instance_dir)
        .map_err(|e| format!("Impossible de créer l'instance client : {}", e))?;

    // Désactiver l'écran d'accessibilité / Narrator au premier lancement de l'instance isolée
    ensure_client_options_no_narrator(&instance_dir);

    // 1. Synchroniser les mods (serveur + mods client exclus)
    let mods_synced = sync_client_instance_mods(world_path, &instance_dir)?;

    // 2. Sauf en mode client seul, pré-remplir servers.dat (avec le nom du monde et le logo Cubirium 64x64)
    //    et déposer server-icon.png dans le dossier du monde s'il n'en a pas encore.
    if !client_only {
        let server_icon = cubirium_server_icon_64_png(public_dir);
        if let Some((ref png_bytes, _)) = server_icon {
            let server_icon_path = world_path.join("server-icon.png");
            if !server_icon_path.exists() {
                let _ = fs::write(&server_icon_path, png_bytes);
            }
        }
        let _ = upsert_servers_dat(
            &instance_dir,
            world_id,
            server_address,
            server_icon.map(|(_, b64)| b64),
        );
    }

    // 3. Mémoriser les profils existants avant installation du loader afin de supprimer
    //    tout profil parasite auto-créé par l'installeur Forge/NeoForge/Fabric (ex: "forge").
    let profiles_path = mc_dir.join("launcher_profiles.json");
    let pre_existing_profile_keys: HashSet<String> = fs::read_to_string(&profiles_path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v["profiles"].as_object().cloned())
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();

    // Assurer la présence du loader client dans .minecraft/versions/
    let (loader_kind, loader_ver) = parse_loader_info(world_path, world_type, launcher_version);
    let version_id = ensure_client_loader_version(
        &mc_dir,
        mc_version,
        &loader_kind,
        loader_ver.as_deref(),
        java_exec,
    )
    .await?;

    // Nettoyer tout profil parasite ajouté par l'installeur client (Forge/NeoForge/Fabric)
    if let Ok(raw) = fs::read_to_string(&profiles_path) {
        if let Ok(mut root) = serde_json::from_str::<Value>(&raw) {
            if let Some(map) = root["profiles"].as_object_mut() {
                let before = map.len();
                map.retain(|k, _| pre_existing_profile_keys.contains(k));
                if map.len() != before {
                    if let Ok(serialized) = serde_json::to_string_pretty(&root) {
                        let _ = fs::write(&profiles_path, serialized);
                    }
                }
            }
        }
    }

    // 3b. Si le Launcher Minecraft officiel est déjà ouvert, le fermer proprement avant
    //     d'écrire launcher_profiles.json & launcher_ui_state.json afin qu'il recharge la config.
    let _ = tokio::task::spawn_blocking(close_official_minecraft_launcher_if_running).await;

    // 4. Enregistrer/mettre à jour le profil dans launcher_profiles.json (sélectionné automatiquement)
    let client_ram_gb = resolve_client_ram_gb(world_type);
    #[cfg(target_os = "macos")]
    let macos_dock_flags = {
        let icns = Path::new("/Applications/Minecraft.app/Contents/Resources/favicon.icns");
        if icns.exists() {
            " -Xdock:name=Minecraft -Xdock:icon=/Applications/Minecraft.app/Contents/Resources/favicon.icns"
        } else {
            " -Xdock:name=Minecraft"
        }
    };
    #[cfg(not(target_os = "macos"))]
    let macos_dock_flags = "";

    let java_args = format!(
        "-Xmx{}G{} -XX:+UnlockExperimentalVMOptions -XX:+UseG1GC -XX:G1NewSizePercent=20 -XX:G1ReservePercent=20 -XX:MaxGCPauseMillis=50 -XX:G1HeapRegionSize=32M",
        client_ram_gb, macos_dock_flags
    );
    let icon_uri = cubirium_launcher_icon_data_uri(public_dir);
    let profile_name = upsert_launcher_profile(
        &mc_dir,
        world_id,
        &version_id,
        &instance_dir,
        &icon_uri,
        &java_args,
    )?;

    // 5. Lancer le Launcher Minecraft officiel
    open_official_minecraft_launcher()?;

    Ok(json!({
        "success": true,
        "worldId": world_id,
        "profileName": profile_name,
        "versionId": version_id,
        "loader": loader_kind,
        "modsSynced": mods_synced,
        "serverAddress": if client_only { "" } else { server_address },
        "clientOnly": client_only,
        "gameDir": instance_dir.to_string_lossy(),
    }))
}
