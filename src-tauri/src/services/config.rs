use once_cell::sync::OnceCell;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use uuid::Uuid;

pub const DEFAULT_CUBIRIUM_HOST: &str = "relay.cubirium.fr";
pub const DEFAULT_CUBIRIUM_PORT: u16 = 443;
pub const CUBIRIUM_DOMAIN: &str = "cubirium.fr";

static CACHED_DOWNLOADS_DIR: OnceCell<PathBuf> = OnceCell::new();

type SettingsCacheEntry = (Option<std::time::SystemTime>, u64, AppSettings);

fn settings_cache() -> &'static std::sync::RwLock<Option<SettingsCacheEntry>> {
    static CACHE: std::sync::OnceLock<std::sync::RwLock<Option<SettingsCacheEntry>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::RwLock::new(None))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LinkedMinecraftAccount {
    pub uuid: String,
    pub username: String,
    #[serde(default = "default_account_source")]
    pub source: String,
    #[serde(default)]
    pub linked_at: i64,
}

fn default_account_source() -> String {
    "launcher".to_string()
}

fn default_overlay_shortcut() -> String {
    "Alt+J".to_string()
}

fn default_overlay_enabled() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    #[serde(default = "default_download_path")]
    pub download_path: String,
    #[serde(default = "default_view_distance")]
    pub default_view_distance: u32,
    #[serde(default = "default_simulation_distance")]
    pub default_simulation_distance: u32,
    #[serde(default = "default_gamemode")]
    pub default_gamemode: String,
    #[serde(default = "default_difficulty")]
    pub default_difficulty: String,
    #[serde(default = "default_max_log_lines")]
    pub max_log_lines: usize,
    #[serde(default)]
    pub max_ram_gb: u32,
    #[serde(default)]
    pub client_max_ram_gb: u32,
    #[serde(default = "default_tunnel_provider")]
    pub tunnel_provider: String,
    #[serde(default = "default_tunnel_relay_host")]
    pub tunnel_relay_host: String,
    #[serde(default = "default_tunnel_relay_port")]
    pub tunnel_relay_port: u16,
    #[serde(default)]
    pub tunnel_auth_token: String,
    #[serde(default)]
    pub custom_domain_prefix: String,
    #[serde(default)]
    pub domain_claimed: bool,
    #[serde(default)]
    pub tunnel_client_id: String,
    #[serde(default)]
    pub tunnel_owner_token: String,
    #[serde(default)]
    pub linked_accounts: Vec<LinkedMinecraftAccount>,
    #[serde(default)]
    pub active_account_uuid: String,
    #[serde(default = "default_overlay_shortcut")]
    pub overlay_shortcut: String,
    #[serde(default = "default_overlay_enabled")]
    pub overlay_enabled: bool,
    #[serde(flatten)]
    pub extra: BTreeMap<String, Value>,
}

fn default_download_path() -> String {
    get_real_system_downloads_dir().to_string_lossy().to_string()
}
fn default_view_distance() -> u32 {
    12
}
fn default_simulation_distance() -> u32 {
    4
}
fn default_gamemode() -> String {
    "survival".to_string()
}
fn default_difficulty() -> String {
    "normal".to_string()
}
fn default_max_log_lines() -> usize {
    1000
}
fn default_tunnel_provider() -> String {
    "cubirium".to_string()
}
fn default_tunnel_relay_host() -> String {
    DEFAULT_CUBIRIUM_HOST.to_string()
}
fn default_tunnel_relay_port() -> u16 {
    DEFAULT_CUBIRIUM_PORT
}

impl Default for AppSettings {
    fn default() -> Self {
        let mut s = Self {
            download_path: default_download_path(),
            default_view_distance: 12,
            default_simulation_distance: 4,
            default_gamemode: "survival".to_string(),
            default_difficulty: "normal".to_string(),
            max_log_lines: 1000,
            max_ram_gb: 0,
            client_max_ram_gb: 0,
            tunnel_provider: "cubirium".to_string(),
            tunnel_relay_host: DEFAULT_CUBIRIUM_HOST.to_string(),
            tunnel_relay_port: DEFAULT_CUBIRIUM_PORT,
            tunnel_auth_token: String::new(),
            custom_domain_prefix: String::new(),
            domain_claimed: false,
            tunnel_client_id: String::new(),
            tunnel_owner_token: String::new(),
            linked_accounts: Vec::new(),
            active_account_uuid: String::new(),
            overlay_shortcut: default_overlay_shortcut(),
            overlay_enabled: default_overlay_enabled(),
            extra: BTreeMap::new(),
        };
        ensure_client_identity(&mut s);
        s
    }
}

impl AppSettings {
    /// Returns settings JSON safe to send to frontend (without tunnelOwnerToken).
    pub fn to_public_json(&self) -> Value {
        let mut val = serde_json::to_value(self).unwrap_or(Value::Object(Map::new()));
        if let Some(obj) = val.as_object_mut() {
            obj.remove("tunnelOwnerToken");
        }
        val
    }
}

pub fn app_support_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            return PathBuf::from(appdata).join("Cubirium");
        }
        dirs::home_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("AppData")
            .join("Roaming")
            .join("Cubirium")
    }
    #[cfg(target_os = "macos")]
    {
        dirs::home_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("Library")
            .join("Application Support")
            .join("Cubirium")
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        dirs::data_dir()
            .unwrap_or_else(|| dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")))
            .join("Cubirium")
    }
}

pub fn legacy_app_support_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = std::env::var("APPDATA") {
            return PathBuf::from(appdata).join("MinecraftServerManager");
        }
        dirs::home_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("AppData")
            .join("Roaming")
            .join("MinecraftServerManager")
    }
    #[cfg(target_os = "macos")]
    {
        dirs::home_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("Library")
            .join("Application Support")
            .join("MinecraftServerManager")
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        dirs::data_dir()
            .unwrap_or_else(|| dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")))
            .join("MinecraftServerManager")
    }
}

pub fn get_real_system_downloads_dir() -> PathBuf {
    CACHED_DOWNLOADS_DIR
        .get_or_init(|| {
            if let Some(dl) = dirs::download_dir() {
                if dl.exists() {
                    return dl;
                }
            }
            let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
            for candidate in [
                home.join("Downloads"),
                home.join("Téléchargements"),
                home.join("OneDrive").join("Downloads"),
                home.join("OneDrive").join("Téléchargements"),
            ] {
                if candidate.exists() {
                    return candidate;
                }
            }
            let fallback = home.join("Downloads");
            let _ = fs::create_dir_all(&fallback);
            fallback
        })
        .clone()
}

pub fn expand_tilde(input: &str) -> PathBuf {
    let trimmed = input.trim();
    if trimmed == "~" {
        return dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    }
    if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        return dirs::home_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join(rest);
    }
    PathBuf::from(trimmed)
}

pub fn resolve_base_data_dir() -> PathBuf {
    let support = app_support_dir();
    let legacy = legacy_app_support_dir();
    if !support.exists() && legacy.exists() {
        let _ = fs::create_dir_all(&support);
        let legacy_cfg = legacy.join("app-settings.json");
        if legacy_cfg.exists() {
            let _ = fs::copy(&legacy_cfg, support.join("app-settings.json"));
        }
    }
    let _ = fs::create_dir_all(&support);
    support
}

pub fn config_path() -> PathBuf {
    let support = resolve_base_data_dir();
    let support_cfg = support.join("app-settings.json");
    if support_cfg.exists() {
        return support_cfg;
    }
    // Check dev repo manager/app-settings.json if running in dev and support config doesn't exist yet
    if let Ok(cwd) = std::env::current_dir() {
        for candidate in [
            cwd.join("manager").join("app-settings.json"),
            cwd.join("..").join("manager").join("app-settings.json"),
        ] {
            if candidate.exists() {
                return candidate;
            }
        }
    }
    support_cfg
}

pub fn resolve_public_dir(resource_dir: Option<&Path>) -> PathBuf {
    if let Some(res) = resource_dir {
        let p = res.join("manager").join("public");
        if p.join("index.html").exists() {
            return p;
        }
        let p2 = res.join("public");
        if p2.join("index.html").exists() {
            return p2;
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for rel in [
                "../Resources/manager/public",
                "manager/public",
                "../../manager/public",
                "../../../manager/public",
            ] {
                let cand = dir.join(rel);
                if cand.join("index.html").exists() {
                    return cand.canonicalize().unwrap_or(cand);
                }
            }
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        for cand in [
            cwd.join("manager").join("public"),
            cwd.join("..").join("manager").join("public"),
            cwd.join("public"),
        ] {
            if cand.join("index.html").exists() {
                return cand.canonicalize().unwrap_or(cand);
            }
        }
    }
    PathBuf::from("manager/public")
}

fn generate_hex_token(bytes_len: usize) -> String {
    let mut bytes = vec![0u8; bytes_len];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

pub fn ensure_client_identity(cfg: &mut AppSettings) -> bool {
    let mut changed = false;
    if cfg.tunnel_client_id.trim().len() < 32 {
        cfg.tunnel_client_id = Uuid::new_v4().to_string();
        changed = true;
    }
    if cfg.tunnel_owner_token.trim().len() < 32 {
        cfg.tunnel_owner_token = generate_hex_token(32);
        changed = true;
    }
    changed
}

pub fn get_settings() -> AppSettings {
    let path = config_path();
    let meta = fs::metadata(&path).ok();
    let mtime = meta.as_ref().and_then(|m| m.modified().ok());
    let flen = meta.as_ref().map(|m| m.len()).unwrap_or(0);

    if meta.is_some() {
        if let Ok(guard) = settings_cache().read() {
            if let Some((cm, cl, ref cached)) = *guard {
                if cm == mtime && cl == flen {
                    return cached.clone();
                }
            }
        }
    }

    if path.exists() {
        let raw = match fs::read_to_string(&path) {
            Ok(s) => s,
            Err(_) => {
                // Ne pas écraser la config existante (et le ownerToken) en cas d'erreur de lecture transitoire
                return settings_cache()
                    .read()
                    .ok()
                    .and_then(|g| g.as_ref().map(|(_, _, c)| c.clone()))
                    .unwrap_or_default();
            }
        };
        if let Ok(mut cfg) = serde_json::from_str::<AppSettings>(&raw) {
            let mut needs_save = false;

            if cfg.download_path.trim().is_empty() || !Path::new(&cfg.download_path).exists() {
                cfg.download_path = default_download_path();
                needs_save = true;
            }

            if cfg.tunnel_provider.trim().is_empty()
                || cfg.tunnel_provider == "bore"
                || cfg.tunnel_relay_host == "bore.pub"
                || (cfg.tunnel_provider == "cubirium"
                    && cfg.tunnel_relay_host == "141.253.126.241"
                    && cfg.tunnel_relay_port == 80)
            {
                cfg.tunnel_provider = "cubirium".to_string();
                cfg.tunnel_relay_host = DEFAULT_CUBIRIUM_HOST.to_string();
                cfg.tunnel_relay_port = DEFAULT_CUBIRIUM_PORT;
                needs_save = true;
            }

            if cfg.custom_domain_prefix == "lesMondesAvecMesPotes" {
                cfg.custom_domain_prefix.clear();
                cfg.domain_claimed = false;
                needs_save = true;
            }

            let clamped_logs = cfg.max_log_lines.clamp(100, 10000);
            if clamped_logs != cfg.max_log_lines {
                cfg.max_log_lines = clamped_logs;
                needs_save = true;
            }

            if ensure_client_identity(&mut cfg) {
                needs_save = true;
            }

            if needs_save {
                let _ = write_settings_file(&path, &cfg);
            } else if let Ok(mut guard) = settings_cache().write() {
                *guard = Some((mtime, flen, cfg.clone()));
            }
            return cfg;
        }
        // JSON corrompu : sauvegarder une seule copie .corrupt par version du fichier et conserver un fallback stable en cache
        let _ = fs::copy(&path, path.with_extension("json.corrupt"));
        let fallback = settings_cache()
            .read()
            .ok()
            .and_then(|g| g.as_ref().map(|(_, _, c)| c.clone()))
            .unwrap_or_default();
        if let Ok(mut guard) = settings_cache().write() {
            *guard = Some((mtime, flen, fallback.clone()));
        }
        return fallback;
    }

    let initial = AppSettings::default();
    let _ = write_settings_file(&path, &initial);
    initial
}

fn write_settings_file(path: &Path, cfg: &AppSettings) -> Result<(), String> {
    static WRITE_LOCK: once_cell::sync::Lazy<std::sync::Mutex<()>> =
        once_cell::sync::Lazy::new(|| std::sync::Mutex::new(()));
    let _write_guard = WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Impossible de créer le dossier config: {}", e))?;
    }
    let json = serde_json::to_string_pretty(cfg)
        .map_err(|e| format!("Erreur sérialisation config: {}", e))?;
    let tmp_path = path.with_extension("json.tmp");
    fs::write(&tmp_path, json).map_err(|e| format!("Erreur écriture config: {}", e))?;
    fs::rename(&tmp_path, path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!("Erreur remplacement config: {}", e)
    })?;
    if let Ok(meta) = fs::metadata(path) {
        if let Ok(mut guard) = settings_cache().write() {
            *guard = Some((meta.modified().ok(), meta.len(), cfg.clone()));
        }
    }
    Ok(())
}

pub fn save_settings_patch(patch: &Value) -> Result<AppSettings, String> {
    let mut cfg = get_settings();
    if let Some(obj) = patch.as_object() {
        if let Some(v) = obj.get("downloadPath").and_then(|v| v.as_str()) {
            let expanded = expand_tilde(v);
            let _ = fs::create_dir_all(&expanded);
            if expanded.exists() {
                cfg.download_path = expanded.to_string_lossy().to_string();
            } else {
                cfg.download_path = default_download_path();
            }
        }
        if let Some(v) = obj.get("defaultViewDistance").and_then(|v| v.as_u64()) {
            cfg.default_view_distance = (v as u32).clamp(2, 32);
        }
        if let Some(v) = obj.get("defaultSimulationDistance").and_then(|v| v.as_u64()) {
            cfg.default_simulation_distance = (v as u32).clamp(2, 32);
        }
        if let Some(v) = obj.get("defaultGamemode").and_then(|v| v.as_str()) {
            cfg.default_gamemode = v.to_string();
        }
        if let Some(v) = obj.get("defaultDifficulty").and_then(|v| v.as_str()) {
            cfg.default_difficulty = v.to_string();
        }
        if let Some(v) = obj.get("maxLogLines").and_then(|v| v.as_u64()) {
            cfg.max_log_lines = (v as usize).clamp(100, 10000);
        }
        if let Some(v) = obj.get("maxRamGb").and_then(|v| v.as_u64()) {
            cfg.max_ram_gb = (v as u32).clamp(0, 64);
        }
        if let Some(v) = obj.get("clientMaxRamGb").and_then(|v| v.as_u64()) {
            cfg.client_max_ram_gb = (v as u32).clamp(0, 64);
        }
        if let Some(v) = obj.get("tunnelProvider").and_then(|v| v.as_str()) {
            if matches!(v, "custom" | "bore" | "cubirium") {
                cfg.tunnel_provider = v.to_string();
            }
        }
        if let Some(v) = obj.get("tunnelRelayHost").and_then(|v| v.as_str()) {
            let t = v.trim();
            if !t.is_empty()
                && !t.contains('\r')
                && !t.contains('\n')
                && !t.contains('/')
                && !t.contains(' ')
                && !t.contains('@')
                && t.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '[' | ']'))
            {
                cfg.tunnel_relay_host = t.to_string();
            }
        }
        if let Some(v) = obj.get("tunnelRelayPort").and_then(|v| v.as_u64()) {
            if v > 0 && v <= 65535 {
                cfg.tunnel_relay_port = v as u16;
            }
        }
        // Migrer également à l'écriture si l'ancien couple IP/port clair est renvoyé
        if cfg.tunnel_relay_host == "141.253.126.241" && cfg.tunnel_relay_port == 80 {
            cfg.tunnel_relay_host = DEFAULT_CUBIRIUM_HOST.to_string();
            cfg.tunnel_relay_port = DEFAULT_CUBIRIUM_PORT;
        }
        if let Some(v) = obj.get("tunnelAuthToken").and_then(|v| v.as_str()) {
            cfg.tunnel_auth_token = v.to_string();
        }
        if let Some(v) = obj.get("customDomainPrefix").and_then(|v| v.as_str()) {
            let lower = v.trim().to_lowercase();
            let clean = lower
                .strip_suffix(".cubirium.fr")
                .unwrap_or(&lower)
                .to_string();
            cfg.custom_domain_prefix = clean;
        }
        if let Some(v) = obj.get("domainClaimed").and_then(|v| v.as_bool()) {
            cfg.domain_claimed = v;
        }
        if let Some(v) = obj.get("overlayShortcut").and_then(|v| v.as_str()) {
            let trimmed = v.trim();
            if !trimmed.is_empty() && trimmed.len() <= 64 {
                cfg.overlay_shortcut = trimmed.to_string();
            }
        }
        if let Some(v) = obj.get("overlayEnabled").and_then(|v| v.as_bool()) {
            cfg.overlay_enabled = v;
        }
        if let Some(v) = obj.get("activeAccountUuid").and_then(|v| v.as_str()) {
            let clean = v.trim().replace('-', "").to_lowercase();
            if clean.is_empty() || cfg.linked_accounts.iter().any(|a| a.uuid == clean) {
                cfg.active_account_uuid = clean;
            }
        }
    }

    ensure_client_identity(&mut cfg);
    write_settings_file(&config_path(), &cfg)?;
    Ok(cfg)
}

pub fn link_minecraft_account(
    uuid: &str,
    username: &str,
    source: &str,
) -> Result<AppSettings, String> {
    let clean_uuid = uuid.trim().replace('-', "").to_lowercase();
    let clean_name = username.trim().to_string();
    if clean_uuid.len() != 32 || !clean_uuid.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("UUID Minecraft invalide.".to_string());
    }
    if clean_name.is_empty() || clean_name.len() > 32 {
        return Err("Pseudo Minecraft invalide.".to_string());
    }
    let mut cfg = get_settings();
    let now_ms = chrono::Utc::now().timestamp_millis();
    if let Some(existing) = cfg
        .linked_accounts
        .iter_mut()
        .find(|a| a.uuid == clean_uuid)
    {
        existing.username = clean_name;
        existing.source = source.to_string();
        existing.linked_at = now_ms;
    } else {
        cfg.linked_accounts.push(LinkedMinecraftAccount {
            uuid: clean_uuid.clone(),
            username: clean_name,
            source: source.to_string(),
            linked_at: now_ms,
        });
    }
    cfg.active_account_uuid = clean_uuid;
    ensure_client_identity(&mut cfg);
    write_settings_file(&config_path(), &cfg)?;
    Ok(cfg)
}

pub fn unlink_minecraft_account(uuid: &str) -> Result<AppSettings, String> {
    let clean_uuid = uuid.trim().replace('-', "").to_lowercase();
    let mut cfg = get_settings();
    cfg.linked_accounts.retain(|a| a.uuid != clean_uuid);
    if cfg.active_account_uuid == clean_uuid {
        cfg.active_account_uuid = cfg
            .linked_accounts
            .first()
            .map(|a| a.uuid.clone())
            .unwrap_or_default();
    }
    ensure_client_identity(&mut cfg);
    write_settings_file(&config_path(), &cfg)?;
    Ok(cfg)
}

pub fn set_active_minecraft_account(uuid: &str) -> Result<AppSettings, String> {
    let clean_uuid = uuid.trim().replace('-', "").to_lowercase();
    let mut cfg = get_settings();
    if !cfg.linked_accounts.iter().any(|a| a.uuid == clean_uuid) {
        return Err("Compte introuvable dans les connexions.".to_string());
    }
    cfg.active_account_uuid = clean_uuid;
    ensure_client_identity(&mut cfg);
    write_settings_file(&config_path(), &cfg)?;
    Ok(cfg)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn public_json_hides_owner_token() {
        let cfg = AppSettings::default();
        assert!(!cfg.tunnel_owner_token.is_empty());
        let pub_val = cfg.to_public_json();
        assert!(pub_val.get("tunnelOwnerToken").is_none());
        assert!(pub_val.get("tunnelClientId").is_some());
    }
}
