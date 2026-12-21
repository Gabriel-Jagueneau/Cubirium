use crate::services::config::{self, app_support_dir, legacy_app_support_dir, resolve_base_data_dir};
use crate::services::installers::{compute_required_java, InstallOptions, InstallerService, ProgressFn};
use crate::services::mod_filter;
use crate::services::tunnel::{PublicWorldInfo, TunnelService, TunnelState};
use chrono::Local;
use once_cell::sync::Lazy;
use regex::Regex;
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{broadcast, Mutex, RwLock};
use uuid::Uuid;
use walkdir::WalkDir;
use zip::write::SimpleFileOptions;
use zip::{ZipArchive, ZipWriter};

static ANSI_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"[\x1b\x9b]\[[0-9;?]*[a-zA-Z]").unwrap());
static JOIN_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r": ([A-Za-z0-9_]{1,16}) joined the game").unwrap());
static LEAVE_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r": ([A-Za-z0-9_]{1,16}) left the game").unwrap());
static READY_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r#"Done \([0-9.,]+s\)! For help, type "help""#).unwrap());
static LIST_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"There are \d+ of a max of \d+ players online:(.*)").unwrap());

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MinecraftState {
    pub status: String,
    pub active_world: Option<String>,
    pub start_time: Option<i64>,
    pub base_runtime: i64,
    pub runtime: i64,
    pub uptime: i64,
    pub players: Vec<String>,
    pub tunnel: TunnelState,
    pub is_downloading_java: bool,
    pub java_download_step: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JavaInfo {
    pub exec_file: String,
    pub java_home: Option<String>,
    pub is_working: bool,
    pub major: u32,
    pub required_major: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldHealth {
    pub status: String,
    pub reason: Option<String>,
    pub last_crash_at: Option<i64>,
    pub code: Option<i32>,
    pub diagnosis: Option<String>,
}

struct McInner {
    status: String,
    active_world: Option<String>,
    start_time: Option<i64>,
    base_runtime: i64,
    players: Vec<String>,
    is_downloading_java: bool,
    java_download_step: String,
    logs_by_world: HashMap<String, VecDeque<String>>,
    world_health: HashMap<String, WorldHealth>,
    migration_status: HashMap<String, Value>,
    player_gamemodes: HashMap<String, (String, Instant)>,
    pending_exports: HashMap<String, (PathBuf, String, Instant)>,
    active_child_pid: Option<u32>,
    stdin_tx: Option<Arc<Mutex<ChildStdin>>>,
    was_stopping: bool,
    final_client_runtime: Option<i64>,
}

pub struct MinecraftService {
    inner: Arc<RwLock<McInner>>,
    games_dir: PathBuf,
    internal_backups_dir: PathBuf,
    sse_tx: broadcast::Sender<Value>,
    tunnel: Arc<TunnelService>,
    installers: Arc<InstallerService>,
}

impl MinecraftService {
    pub fn new(
        sse_tx: broadcast::Sender<Value>,
        tunnel: Arc<TunnelService>,
        installers: Arc<InstallerService>,
    ) -> Self {
        let games_dir = Self::resolve_games_dir();
        let _ = fs::create_dir_all(&games_dir);
        let internal_backups_dir = games_dir
            .parent()
            .unwrap_or(&games_dir)
            .join("world-backups");
        let _ = fs::create_dir_all(&internal_backups_dir);

        Self {
            inner: Arc::new(RwLock::new(McInner {
                status: "STOPPED".to_string(),
                active_world: None,
                start_time: None,
                base_runtime: 0,
                players: Vec::new(),
                is_downloading_java: false,
                java_download_step: String::new(),
                logs_by_world: HashMap::new(),
                world_health: HashMap::new(),
                migration_status: HashMap::new(),
                player_gamemodes: HashMap::new(),
                pending_exports: HashMap::new(),
                active_child_pid: None,
                stdin_tx: None,
                was_stopping: false,
                final_client_runtime: None,
            })),
            games_dir,
            internal_backups_dir,
            sse_tx,
            tunnel,
            installers,
        }
    }

    fn resolve_games_dir() -> PathBuf {
        if let Ok(env_dir) = std::env::var("GAMES_DIR") {
            let p = PathBuf::from(env_dir);
            if !p.as_os_str().is_empty() {
                return p;
            }
        }
        let support_games = app_support_dir().join("games");
        let legacy_games = legacy_app_support_dir().join("games");
        if !support_games.exists() && legacy_games.exists() {
            let _ = copy_dir_recursive(&legacy_games, &support_games);
        }
        support_games
    }

    pub fn games_dir(&self) -> &Path {
        &self.games_dir
    }

    pub fn installers(&self) -> &Arc<InstallerService> {
        &self.installers
    }

    pub fn resolve_world_path(&self, world_id: &str) -> Result<PathBuf, String> {
        let safe = Path::new(world_id)
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .ok_or_else(|| "Identifiant de monde invalide.".to_string())?;
        if safe.is_empty() || safe == "." || safe == ".." || safe != world_id {
            return Err("Identifiant de monde invalide.".to_string());
        }
        let p = self.games_dir.join(&safe);
        if !p.exists() {
            return Err(format!("Monde introuvable: {}", safe));
        }
        Ok(p)
    }

    fn now_ms() -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    }

    pub fn broadcast(&self, event_type: &str, data: Value) {
        let _ = self.sse_tx.send(json!({
            "type": event_type,
            "data": data,
            "timestamp": Self::now_ms(),
        }));
    }

    pub async fn get_state(&self) -> MinecraftState {
        let tunnel_state = self.tunnel.get_state().await;
        let g = self.inner.read().await;
        let is_running = g.active_world.is_some()
            && g.start_time.is_some()
            && g.status != "STOPPED";
        let elapsed = if is_running {
            g.start_time
                .map(|st| ((Self::now_ms() - st) / 1000).max(0))
                .unwrap_or(0)
        } else {
            0
        };
        let active_runtime = if is_running {
            g.base_runtime + elapsed
        } else {
            g.base_runtime
        };
        MinecraftState {
            status: g.status.clone(),
            active_world: g.active_world.clone(),
            start_time: g.start_time,
            base_runtime: g.base_runtime,
            runtime: active_runtime,
            uptime: active_runtime,
            players: g.players.clone(),
            tunnel: tunnel_state,
            is_downloading_java: g.is_downloading_java,
            java_download_step: g.java_download_step.clone(),
        }
    }

    pub async fn set_recent_player_gamemode(&self, world_id: &str, player: &str, mode: &str) {
        let key = format!("{}:{}", world_id, player.to_lowercase());
        self.inner
            .write()
            .await
            .player_gamemodes
            .insert(key, (mode.to_string(), Instant::now()));
    }

    pub async fn get_recent_player_gamemode(&self, world_id: &str, player: &str) -> Option<String> {
        let key = format!("{}:{}", world_id, player.to_lowercase());
        let g = self.inner.read().await;
        g.player_gamemodes.get(&key).and_then(|(m, ts)| {
            if ts.elapsed() < Duration::from_secs(120) {
                Some(m.clone())
            } else {
                None
            }
        })
    }

    pub async fn remove_online_player_from_state(&self, player: &str) {
        let mut g = self.inner.write().await;
        g.players.retain(|p| !p.eq_ignore_ascii_case(player));
        let pl = g.players.clone();
        drop(g);
        self.broadcast("players", json!(pl));
    }

    pub fn read_world_properties_map(&self, world_path: &Path) -> HashMap<String, String> {
        let mut map = HashMap::new();
        if let Ok(raw) = fs::read_to_string(world_path.join("server.properties")) {
            for line in raw.lines() {
                let t = line.trim();
                if t.is_empty() || t.starts_with('#') {
                    continue;
                }
                if let Some((k, v)) = t.split_once('=') {
                    map.insert(k.trim().to_string(), v.trim().to_string());
                }
            }
        }
        map
    }

    fn read_level_dat_parsed(level_dat_path: &Path) -> Option<(i64, Option<String>)> {
        let raw_gz = fs::read(level_dat_path).ok()?;
        Self::read_level_dat_parsed_bytes(&raw_gz)
    }

    fn read_level_dat_parsed_bytes(raw_gz: &[u8]) -> Option<(i64, Option<String>)> {
        use std::io::Read;
        #[derive(serde::Deserialize)]
        struct LevelDatVersion {
            #[serde(rename = "Name")]
            name: Option<String>,
        }
        #[derive(serde::Deserialize)]
        struct LevelDatData {
            #[serde(rename = "Time")]
            time: Option<i64>,
            #[serde(rename = "Version")]
            version: Option<LevelDatVersion>,
        }
        #[derive(serde::Deserialize)]
        struct LevelDatRoot {
            #[serde(rename = "Data")]
            data: Option<LevelDatData>,
        }

        let mut decoder = flate2::read::GzDecoder::new(raw_gz);
        let mut raw = Vec::new();
        decoder.read_to_end(&mut raw).ok()?;
        let parsed: LevelDatRoot = fastnbt::from_bytes(&raw).ok()?;
        let data = parsed.data?;
        let secs = (data.time.unwrap_or(0) / 20).max(0);
        let ver = data
            .version
            .and_then(|v| v.name)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        Some((secs, ver))
    }

    fn read_level_dat_runtime_secs(level_dat_path: &Path) -> i64 {
        Self::read_level_dat_parsed(level_dat_path)
            .map(|(secs, _)| secs)
            .unwrap_or(0)
    }

    fn read_world_runtime(&self, world_path: &Path) -> (i64, i64) {
        for fname in ["runtime.json", ".runtime.json", "world_info.json"] {
            if let Ok(raw) = fs::read_to_string(world_path.join(fname)) {
                if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                    let total = v["totalRuntime"].as_i64().unwrap_or(0);
                    let last = v["lastStartedAt"].as_i64().unwrap_or(0);
                    return (total, last);
                }
            }
        }
        (0, 0)
    }

    fn write_world_runtime(&self, world_path: &Path, total_runtime: i64, last_started_at: i64) {
        let (existing_rt, existing_last) = self.read_world_runtime(world_path);
        let safe_total = existing_rt.max(total_runtime.max(0));
        let safe_last = if last_started_at > 0 {
            last_started_at
        } else {
            existing_last
        };
        let payload = json!({
            "totalRuntime": safe_total,
            "lastStartedAt": safe_last,
            "updatedAt": Self::now_ms(),
        });
        let text = serde_json::to_string_pretty(&payload).unwrap_or_default();
        let _ = fs::write(world_path.join("runtime.json"), &text);
        let _ = fs::write(world_path.join(".runtime.json"), &text);
    }

    fn read_level_dat_version_bytes(raw_gz: &[u8]) -> Option<String> {
        Self::read_level_dat_parsed_bytes(raw_gz).and_then(|(_, ver)| ver)
    }

    fn read_level_dat_version(level_dat_path: &Path) -> Option<String> {
        Self::read_level_dat_parsed(level_dat_path).and_then(|(_, ver)| ver)
    }

    fn read_server_jar_version(world_path: &Path) -> Option<String> {
        use std::io::Read;
        let jar_path = world_path.join("server.jar");
        let file = File::open(&jar_path).ok()?;
        let mut archive = zip::ZipArchive::new(file).ok()?;
        let mut entry = archive.by_name("version.json").ok()?;
        let mut content = String::new();
        entry.read_to_string(&mut content).ok()?;
        let v: Value = serde_json::from_str(&content).ok()?;
        v["id"]
            .as_str()
            .or_else(|| v["name"].as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    }

    fn detect_loader_and_version_from_libraries(world_path: &Path) -> (Option<String>, Option<String>) {
        // Forge: libraries/net/minecraftforge/forge/<mc>-<forgeVer> or fmlloader/<mc>-<forgeVer>
        for sub in [
            "libraries/net/minecraftforge/forge",
            "libraries/net/minecraftforge/fmlloader",
        ] {
            let dir = world_path.join(sub);
            if let Ok(entries) = fs::read_dir(&dir) {
                for e in entries.flatten() {
                    if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                        let name = e.file_name().to_string_lossy().to_string();
                        if let Some((mc, fv)) = name.split_once('-') {
                            if !mc.is_empty() && mc.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false) {
                                return (Some(format!("Forge {}", fv)), Some(mc.to_string()));
                            }
                        }
                    }
                }
            }
        }
        // NeoForge: libraries/net/neoforged/neoforge/<ver>
        let neo_dir = world_path.join("libraries/net/neoforged/neoforge");
        if let Ok(entries) = fs::read_dir(&neo_dir) {
            for e in entries.flatten() {
                if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                    let neo = e.file_name().to_string_lossy().to_string();
                    let parts: Vec<&str> = neo.split('.').collect();
                    if parts.len() >= 2 {
                        if let (Ok(maj), Ok(min)) = (parts[0].parse::<u32>(), parts[1].parse::<u32>()) {
                            let mc = if maj >= 25 {
                                format!("{}.{}", maj, min)
                            } else if min == 0 {
                                format!("1.{}", maj)
                            } else {
                                format!("1.{}.{}", maj, min)
                            };
                            return (Some(format!("NeoForge {}", neo)), Some(mc));
                        }
                    }
                }
            }
        }
        (None, None)
    }

    fn world_version_cache() -> &'static std::sync::RwLock<HashMap<PathBuf, (u64, String)>> {
        static CACHE: std::sync::OnceLock<std::sync::RwLock<HashMap<PathBuf, (u64, String)>>> =
            std::sync::OnceLock::new();
        CACHE.get_or_init(|| std::sync::RwLock::new(HashMap::new()))
    }

    fn world_version_fingerprint(world_path: &Path) -> u64 {
        use std::hash::{Hash, Hasher};
        let mut h = std::collections::hash_map::DefaultHasher::new();
        for rel in ["version.txt", "server.jar", "world/level.dat", "level.dat", "loader.txt"] {
            let p = world_path.join(rel);
            if let Ok(m) = fs::metadata(&p) {
                rel.hash(&mut h);
                m.len().hash(&mut h);
                if let Ok(t) = m.modified() {
                    if let Ok(d) = t.duration_since(std::time::UNIX_EPOCH) {
                        d.as_nanos().hash(&mut h);
                    }
                }
            }
        }
        h.finish()
    }

    pub fn get_world_version(&self, world_path: &Path) -> String {
        let fp = Self::world_version_fingerprint(world_path);
        if let Ok(guard) = Self::world_version_cache().read() {
            if let Some((cached_fp, cached_ver)) = guard.get(world_path) {
                if *cached_fp == fp {
                    return cached_ver.clone();
                }
            }
        }

        let resolved = self.compute_world_version(world_path);
        if let Ok(mut guard) = Self::world_version_cache().write() {
            guard.insert(world_path.to_path_buf(), (fp, resolved.clone()));
        }
        resolved
    }

    fn compute_world_version(&self, world_path: &Path) -> String {
        if let Ok(raw) = fs::read_to_string(world_path.join("version.txt")) {
            let v = raw.trim();
            if !v.is_empty() {
                return v.to_string();
            }
        }
        if let Some(v) = Self::read_server_jar_version(world_path) {
            return v;
        }
        let props = self.read_world_properties_map(world_path);
        let lvl_name = props
            .get("level-name")
            .map(|s| s.as_str())
            .unwrap_or("world");
        for cand in [
            world_path.join(lvl_name).join("level.dat"),
            world_path.join("world").join("level.dat"),
            world_path.join("level.dat"),
        ] {
            if let Some(v) = Self::read_level_dat_version(&cand) {
                return v;
            }
        }
        if let (_, Some(v)) = Self::detect_loader_and_version_from_libraries(world_path) {
            return v;
        }
        "1.21.1".to_string()
    }

    fn get_world_type(&self, world_path: &Path) -> String {
        if let Ok(raw) = fs::read_to_string(world_path.join("type.txt")) {
            match raw.trim().to_lowercase().as_str() {
                "crossplay" => return "Crossplay".to_string(),
                "modded" | "moddé" => return "Moddé".to_string(),
                "vanilla" => return "Vanilla".to_string(),
                _ => {}
            }
        }
        if world_path.join("plugins").join("Geyser-Spigot.jar").exists() {
            return "Crossplay".to_string();
        }
        if world_path.join("mods").exists()
            && fs::read_dir(world_path.join("mods"))
                .map(|mut d| d.next().is_some())
                .unwrap_or(false)
        {
            return "Moddé".to_string();
        }
        "Vanilla".to_string()
    }

    fn dir_size_bytes(path: &Path) -> u64 {
        if !path.exists() {
            return 0;
        }
        WalkDir::new(path)
            .into_iter()
            .flatten()
            .filter(|e| e.file_type().is_file())
            .filter_map(|e| e.metadata().ok().map(|m| m.len()))
            .sum()
    }

    fn format_bytes(bytes: u64) -> String {
        let base: f64 = if cfg!(target_os = "macos") { 1000.0 } else { 1024.0 };
        let kb = base;
        let mb = base * base;
        let gb = base * base * base;
        let b = bytes as f64;
        if b >= gb {
            format!("{:.2} Go", b / gb)
        } else if b >= mb {
            format!("{:.1} Mo", b / mb)
        } else if b >= kb {
            format!("{:.0} Ko", b / kb)
        } else {
            format!("{} o", bytes)
        }
    }

    fn can_launch_world(&self, world_path: &Path) -> bool {
        world_path.join("server.jar").exists()
            || world_path.join("run.sh").exists()
            || world_path.join("run.bat").exists()
            || world_path.join("quilt-server-launch.jar").exists()
            || Self::find_args_file(world_path).is_some()
            || Self::find_forge_shim(world_path).is_some()
    }

    fn inspect_single_world_dir(
        &self,
        path: &Path,
        id: String,
        active_world: &Option<String>,
        status: &str,
        start_time: Option<i64>,
        session_base_runtime: i64,
        world_health: &HashMap<String, WorldHealth>,
    ) -> Option<Value> {
        // Purge empty dirs
        let is_empty = fs::read_dir(path)
            .map(|mut d| d.next().is_none())
            .unwrap_or(false);
        if is_empty {
            let _ = fs::remove_dir(path);
            return None;
        }

        // Monde compacté (.cubirium-compacted.json + .cubirium-archive.tar.zst)
        let compact_meta_path = path.join(".cubirium-compacted.json");
        let compact_archive_path = path.join(".cubirium-archive.tar.zst");
        if compact_meta_path.exists() && compact_archive_path.exists() {
            let meta: Value = fs::read_to_string(&compact_meta_path)
                .ok()
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_else(|| json!({}));
            let compacted_bytes = fs::metadata(&compact_archive_path)
                .map(|m| m.len())
                .unwrap_or(0);
            let original_bytes = meta["originalBytes"].as_u64().unwrap_or(compacted_bytes);
            let saved_pct = if original_bytes > 0 && original_bytes > compacted_bytes {
                (((original_bytes - compacted_bytes) as f64 / original_bytes as f64) * 100.0).round() as u64
            } else {
                0
            };
            let wtype = meta["type"].as_str().unwrap_or("Vanilla").to_string();
            let version = meta["version"].as_str().unwrap_or("Inconnue").to_string();
            let launcher_ver = meta["launcherVersion"].as_str().unwrap_or(&wtype).to_string();
            let mods_count = meta["modsCount"].as_u64().unwrap_or(0) as usize;
            let total_runtime = meta["runtime"].as_i64().unwrap_or(0);
            let last_started_at = meta["lastStartedAt"].as_i64();
            return Some(json!({
                "id": id,
                "name": id,
                "path": path.to_string_lossy(),
                "type": wtype,
                "version": version,
                "launcherVersion": launcher_ver,
                "modsCount": mods_count,
                "port": "25565",
                "motd": "",
                "worldSize": Self::format_bytes(compacted_bytes),
                "originalSize": Self::format_bytes(original_bytes),
                "compactedBytes": compacted_bytes,
                "originalBytes": original_bytes,
                "savedPercent": saved_pct,
                "isCompacted": true,
                "canLaunch": false,
                "needsRepair": false,
                "isCorrupted": false,
                "healthStatus": "healthy",
                "crashReason": null,
                "isRunning": false,
                "startTime": null,
                "lastStartedAt": last_started_at,
                "baseRuntime": total_runtime,
                "runtime": total_runtime,
                "uptime": total_runtime,
                "dimensions": [],
            }));
        }

        let props = self.read_world_properties_map(path);
        let port = props
            .get("server-port")
            .cloned()
            .unwrap_or_else(|| "25565".to_string());
        let motd = props
            .get("motd")
            .cloned()
            .unwrap_or_else(|| "A Minecraft Server".to_string());
        let level_name = props
            .get("level-name")
            .cloned()
            .unwrap_or_else(|| "world".to_string());

        let version = self.get_world_version(path);
        let wtype = self.get_world_type(path);
        let raw_loader = fs::read_to_string(path.join("loader.txt"))
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .or_else(|| Self::detect_loader_and_version_from_libraries(path).0);
        let launcher_ver = match raw_loader {
            Some(l) => {
                let mut parts = l.split_whitespace();
                let head = parts.next().unwrap_or("");
                let rest: Vec<&str> = parts.collect();
                let pretty_head = match head.to_lowercase().as_str() {
                    "neoforge" => "NeoForge".to_string(),
                    "forge" => "Forge".to_string(),
                    "fabric" => "Fabric".to_string(),
                    "quilt" => "Quilt".to_string(),
                    _ => head.to_string(),
                };
                let pretty = if rest.is_empty() {
                    pretty_head
                } else {
                    format!("{} {}", pretty_head, rest.join(" "))
                };
                if pretty.contains(&version) {
                    pretty
                } else {
                    format!("{} ({})", pretty, version)
                }
            }
            None => format!("{} {}", wtype, version),
        };
        let mods_count = fs::read_dir(path.join("mods"))
            .map(|rd| {
                rd.flatten()
                    .filter(|e| {
                        e.path()
                            .extension()
                            .map(|x| x.eq_ignore_ascii_case("jar"))
                            .unwrap_or(false)
                    })
                    .count()
            })
            .unwrap_or(0);

        let (disk_runtime, last_started_at) = self.read_world_runtime(path);
        let is_running = active_world.as_deref() == Some(id.as_str())
            && matches!(status, "RUNNING" | "STARTING" | "STOPPING");
        let base_runtime = if is_running {
            session_base_runtime
        } else {
            disk_runtime
        };
        let elapsed = if is_running {
            start_time
                .map(|st| ((Self::now_ms() - st) / 1000).max(0))
                .unwrap_or(0)
        } else {
            0
        };
        let total_runtime = base_runtime + elapsed;

        let (world_bytes, (ow_loaded, ow_bytes, ow_regions, ow_folder), (ne_loaded, ne_bytes, ne_regions, ne_folder), (en_loaded, en_bytes, en_regions, en_folder)) =
            Self::inspect_world_sizes_single_pass(path, &level_name);

        let dimensions = json!([
            {
                "id": "overworld",
                "name": "Overworld",
                "folder": ow_folder,
                "size": Self::format_bytes(ow_bytes),
                "sizeBytes": ow_bytes,
                "regionCount": ow_regions,
                "isLoaded": ow_loaded,
            },
            {
                "id": "nether",
                "name": "Nether",
                "folder": ne_folder,
                "size": Self::format_bytes(ne_bytes),
                "sizeBytes": ne_bytes,
                "regionCount": ne_regions,
                "isLoaded": ne_loaded,
            },
            {
                "id": "the_end",
                "name": "L'End",
                "folder": en_folder,
                "size": Self::format_bytes(en_bytes),
                "sizeBytes": en_bytes,
                "regionCount": en_regions,
                "isLoaded": en_loaded,
            }
        ]);

        let health = world_health.get(&id);
        let health_status = health
            .map(|h| h.status.as_str())
            .unwrap_or("healthy");

        Some(json!({
            "id": id,
            "name": id,
            "path": path.to_string_lossy(),
            "type": wtype,
            "version": version,
            "launcherVersion": launcher_ver,
            "modsCount": mods_count,
            "port": port,
            "motd": motd,
            "worldSize": Self::format_bytes(world_bytes),
            "isCompacted": false,
            "canLaunch": self.can_launch_world(path),
            "needsRepair": health_status == "needs_repair",
            "isCorrupted": health_status == "corrupted",
            "healthStatus": health_status,
            "crashReason": health.and_then(|h| h.reason.clone()),
            "isRunning": is_running,
            "startTime": if is_running { start_time } else { None },
            "lastStartedAt": last_started_at,
            "baseRuntime": base_runtime,
            "runtime": total_runtime,
            "uptime": total_runtime,
            "dimensions": dimensions,
        }))
    }

    pub async fn list_worlds(&self) -> Vec<Value> {
        let Ok(entries) = fs::read_dir(&self.games_dir) else {
            return Vec::new();
        };

        let (active_world, status, start_time, session_base_runtime, world_health) = {
            let g = self.inner.read().await;
            (
                g.active_world.clone(),
                g.status.clone(),
                g.start_time,
                g.base_runtime,
                g.world_health.clone(),
            )
        };

        let dirs: Vec<(PathBuf, String)> = entries
            .flatten()
            .filter_map(|entry| {
                let path = entry.path();
                if !path.is_dir() {
                    return None;
                }
                let id = entry.file_name().to_string_lossy().to_string();
                if id.starts_with('.') || id.starts_with("__temp_rename_") {
                    return None;
                }
                Some((path, id))
            })
            .collect();

        let mut worlds: Vec<Value> = if dirs.len() <= 1 {
            dirs.into_iter()
                .filter_map(|(path, id)| {
                    self.inspect_single_world_dir(
                        &path,
                        id,
                        &active_world,
                        &status,
                        start_time,
                        session_base_runtime,
                        &world_health,
                    )
                })
                .collect()
        } else {
            std::thread::scope(|s| {
                let handles: Vec<_> = dirs
                    .into_iter()
                    .map(|(path, id)| {
                        let aw = &active_world;
                        let st = status.as_str();
                        let wh = &world_health;
                        s.spawn(move || {
                            self.inspect_single_world_dir(
                                &path,
                                id,
                                aw,
                                st,
                                start_time,
                                session_base_runtime,
                                wh,
                            )
                        })
                    })
                    .collect();
                handles
                    .into_iter()
                    .filter_map(|h| h.join().ok().flatten())
                    .collect()
            })
        };

        worlds.sort_by(|a, b| {
            let la = a["lastStartedAt"].as_i64().unwrap_or(0);
            let lb = b["lastStartedAt"].as_i64().unwrap_or(0);
            lb.cmp(&la).then_with(|| {
                a["name"]
                    .as_str()
                    .unwrap_or("")
                    .cmp(b["name"].as_str().unwrap_or(""))
            })
        });
        worlds
    }

    // ==================== JAVA DETECTION & TEMURIN AUTO-INSTALL ====================

    fn probe_java_major(exec_file: &str) -> Option<u32> {
        let mut cmd = std::process::Command::new(exec_file);
        cmd.arg("-version");
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        let out = cmd.output().ok()?;
        let combined = format!(
            "{}\n{}",
            String::from_utf8_lossy(&out.stderr),
            String::from_utf8_lossy(&out.stdout)
        );
        let re = Regex::new(r#"version "(\d+)(?:\.(\d+))?"#).ok()?;
        let cap = re.captures(&combined)?;
        let first: u32 = cap[1].parse().ok()?;
        if first == 1 {
            cap.get(2).and_then(|m| m.as_str().parse().ok())
        } else {
            Some(first)
        }
    }

    pub fn is_java_compatible(major: u32, required: u32, is_modded: bool) -> bool {
        match required {
            8 => major == 8,
            17 => major == 17,
            21 => {
                if is_modded {
                    major == 21
                } else {
                    major >= 21
                }
            }
            r if r >= 25 => major >= r,
            _ => major >= required,
        }
    }

    /// Parcours unique (single-pass WalkDir) d'un monde : calcule la taille totale
    /// ainsi que l'état, la taille et le nombre de fichiers .mca pour Overworld, Nether et End.
    fn inspect_world_sizes_single_pass(
        world_path: &Path,
        level_name: &str,
    ) -> (
        u64,
        (bool, u64, usize, String),
        (bool, u64, usize, String),
        (bool, u64, usize, String),
    ) {
        let data_dir = world_path.join(level_name);
        let modern_base = data_dir.join("dimensions").join("minecraft");
        let mod_ow = modern_base.join("overworld");
        let mod_ne = modern_base.join("the_nether");
        let mod_en = modern_base.join("the_end");
        let mod_ow_region = mod_ow.join("region");
        let mod_ne_region = mod_ne.join("region");
        let mod_en_region = mod_en.join("region");

        let cls_ow_dirs = [data_dir.join("region"), data_dir.join("entities"), data_dir.join("poi")];
        let cls_ne_dir = [
            data_dir.join("DIM-1"),
            world_path.join(format!("{}_nether", level_name)),
            world_path.join("world_nether"),
        ]
        .into_iter()
        .find(|p| p.exists());
        let cls_en_dir = [
            data_dir.join("DIM1"),
            world_path.join(format!("{}_the_end", level_name)),
            world_path.join("world_the_end"),
        ]
        .into_iter()
        .find(|p| p.exists());
        let cls_ne_region = cls_ne_dir.as_ref().map(|d| d.join("region"));
        let cls_en_region = cls_en_dir.as_ref().map(|d| d.join("region"));

        let use_mod_ow = mod_ow.exists();
        let use_mod_ne = mod_ne.exists();
        let use_mod_en = mod_en.exists();

        let mut total_bytes: u64 = 0;
        let mut ow_bytes: u64 = 0;
        let mut ow_mca: usize = 0;
        let mut ne_bytes: u64 = 0;
        let mut ne_mca: usize = 0;
        let mut en_bytes: u64 = 0;
        let mut en_mca: usize = 0;

        let is_mca = |p: &Path| {
            p.extension()
                .map(|x| x.eq_ignore_ascii_case("mca"))
                .unwrap_or(false)
        };

        for entry in walkdir::WalkDir::new(world_path).into_iter().flatten() {
            if !entry.file_type().is_file() {
                continue;
            }
            let sz = entry.metadata().map(|m| m.len()).unwrap_or(0);
            total_bytes = total_bytes.saturating_add(sz);
            let p = entry.path();
            let mca = is_mca(p);

            if use_mod_ow {
                if p.starts_with(&mod_ow) {
                    ow_bytes = ow_bytes.saturating_add(sz);
                    if mca && p.parent() == Some(mod_ow_region.as_path()) {
                        ow_mca += 1;
                    }
                }
            } else if cls_ow_dirs.iter().any(|d| p.starts_with(d)) {
                ow_bytes = ow_bytes.saturating_add(sz);
                if mca && p.parent() == Some(cls_ow_dirs[0].as_path()) {
                    ow_mca += 1;
                }
            }

            if use_mod_ne {
                if p.starts_with(&mod_ne) {
                    ne_bytes = ne_bytes.saturating_add(sz);
                    if mca && p.parent() == Some(mod_ne_region.as_path()) {
                        ne_mca += 1;
                    }
                }
            } else if let Some(ref d) = cls_ne_dir {
                if p.starts_with(d) {
                    ne_bytes = ne_bytes.saturating_add(sz);
                    if mca && cls_ne_region.as_deref() == p.parent() {
                        ne_mca += 1;
                    }
                }
            }

            if use_mod_en {
                if p.starts_with(&mod_en) {
                    en_bytes = en_bytes.saturating_add(sz);
                    if mca && p.parent() == Some(mod_en_region.as_path()) {
                        en_mca += 1;
                    }
                }
            } else if let Some(ref d) = cls_en_dir {
                if p.starts_with(d) {
                    en_bytes = en_bytes.saturating_add(sz);
                    if mca && cls_en_region.as_deref() == p.parent() {
                        en_mca += 1;
                    }
                }
            }
        }

        let rel = |p: &Path| {
            p.strip_prefix(world_path)
                .unwrap_or(p)
                .to_string_lossy()
                .to_string()
        };

        let ow_loaded = (use_mod_ow || cls_ow_dirs[0].exists()) && (ow_mca > 0 || ow_bytes > 0);
        let ow_folder = if use_mod_ow {
            rel(&mod_ow)
        } else {
            format!("{}/region", level_name)
        };
        let ne_loaded = (use_mod_ne || cls_ne_dir.is_some()) && (ne_mca > 0 || ne_bytes > 0);
        let ne_folder = if use_mod_ne {
            rel(&mod_ne)
        } else if let Some(ref d) = cls_ne_dir {
            rel(d)
        } else {
            format!("{}/DIM-1", level_name)
        };
        let en_loaded = (use_mod_en || cls_en_dir.is_some()) && (en_mca > 0 || en_bytes > 0);
        let en_folder = if use_mod_en {
            rel(&mod_en)
        } else if let Some(ref d) = cls_en_dir {
            rel(d)
        } else {
            format!("{}/DIM1", level_name)
        };

        (
            total_bytes,
            (ow_loaded, if ow_loaded { ow_bytes } else { 0 }, ow_mca, ow_folder),
            (ne_loaded, if ne_loaded { ne_bytes } else { 0 }, ne_mca, ne_folder),
            (en_loaded, if en_loaded { en_bytes } else { 0 }, en_mca, en_folder),
        )
    }

    fn runtime_base_dir() -> PathBuf {
        resolve_base_data_dir().join("runtime")
    }

    pub fn find_java_executable(&self, required_major: u32, is_modded: bool) -> Option<JavaInfo> {
        let mut candidates: Vec<(bool, PathBuf)> = Vec::new();
        let java_bin_name = if cfg!(target_os = "windows") {
            "java.exe"
        } else {
            "java"
        };

        // 1. Local Cubirium runtimes (avec repli lecture sur l'ancien dossier %LOCALAPPDATA%\Cubirium\runtime sous Windows)
        let mut rt_dirs = vec![Self::runtime_base_dir(), app_support_dir().join("runtime")];
        rt_dirs.push(legacy_app_support_dir().join("runtime"));
        #[cfg(target_os = "windows")]
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            rt_dirs.push(PathBuf::from(local).join("Cubirium").join("runtime"));
        }
        for rt in rt_dirs {
            if let Ok(entries) = fs::read_dir(&rt) {
                for e in entries.flatten() {
                    let p = e.path();
                    for sub in [
                        p.join("bin").join(java_bin_name),
                        p.join("Contents/Home/bin").join(java_bin_name),
                    ] {
                        if sub.exists() {
                            candidates.push((true, sub));
                        }
                    }
                    // Also check one level deeper (extracted archive root dir)
                    if let Ok(inner) = fs::read_dir(&p) {
                        for ie in inner.flatten() {
                            let ip = ie.path();
                            for sub in [
                                ip.join("bin").join(java_bin_name),
                                ip.join("Contents/Home/bin").join(java_bin_name),
                            ] {
                                if sub.exists() {
                                    candidates.push((true, sub));
                                }
                            }
                        }
                    }
                }
            }
        }

        // 2. System JDKs
        #[cfg(target_os = "macos")]
        {
            if let Ok(entries) = fs::read_dir("/Library/Java/JavaVirtualMachines") {
                for e in entries.flatten() {
                    let b = e.path().join("Contents/Home/bin/java");
                    if b.exists() {
                        candidates.push((false, b));
                    }
                }
            }
            for prefix in ["/opt/homebrew/opt", "/usr/local/opt"] {
                for pkg in [
                    format!("openjdk@{}", required_major),
                    "openjdk@25".into(),
                    "openjdk@21".into(),
                    "openjdk@17".into(),
                    "openjdk".into(),
                ] {
                    let b = PathBuf::from(prefix).join(pkg).join("bin/java");
                    if b.exists() {
                        candidates.push((false, b));
                    }
                }
            }
        }
        #[cfg(target_os = "windows")]
        {
            for root in ["C:\\Program Files", "C:\\Program Files (x86)"] {
                for vendor in [
                    "Eclipse Adoptium",
                    "Microsoft",
                    "Java",
                    "BellSoft",
                    "Zulu",
                    "Amazon Corretto",
                    "Oracle",
                ] {
                    let vdir = Path::new(root).join(vendor);
                    if let Ok(entries) = fs::read_dir(&vdir) {
                        for e in entries.flatten() {
                            let b = e.path().join("bin").join("java.exe");
                            if b.exists() {
                                candidates.push((false, b));
                            }
                        }
                    }
                }
            }
        }
        if let Ok(jh) = std::env::var("JAVA_HOME") {
            let b = PathBuf::from(jh).join("bin").join(java_bin_name);
            if b.exists() {
                candidates.push((false, b));
            }
        }
        candidates.push((false, PathBuf::from(java_bin_name)));

        let mut working: Vec<(bool, u32, PathBuf)> = Vec::new();
        let mut seen = HashSet::new();
        for (is_local, path) in candidates {
            let key = path.to_string_lossy().to_string();
            if !seen.insert(key.clone()) {
                continue;
            }
            if let Some(maj) = Self::probe_java_major(&key) {
                if Self::is_java_compatible(maj, required_major, is_modded) {
                    working.push((is_local, maj, path));
                }
            }
        }

        working.sort_by(|a, b| {
            b.0.cmp(&a.0)
                .then_with(|| (b.1 == required_major).cmp(&(a.1 == required_major)))
                .then_with(|| b.1.cmp(&a.1))
        });

        let (_, major, exec_path) = working.into_iter().next()?;
        let java_home = exec_path
            .parent()
            .and_then(|p| p.parent())
            .map(|p| p.to_string_lossy().to_string());
        Some(JavaInfo {
            exec_file: exec_path.to_string_lossy().to_string(),
            java_home,
            is_working: true,
            major,
            required_major,
        })
    }

    pub async fn ensure_java_ready(
        &self,
        required_major: u32,
        is_modded: bool,
    ) -> Result<JavaInfo, String> {
        if let Some(info) = self.find_java_executable(required_major, is_modded) {
            return Ok(info);
        }

        {
            let mut g = self.inner.write().await;
            g.is_downloading_java = true;
            g.java_download_step = format!("Téléchargement de Java {} (Eclipse Temurin)...", required_major);
        }
        self.broadcast("status", serde_json::to_value(self.get_state().await).unwrap_or_default());

        let os_param = if cfg!(target_os = "windows") {
            "windows"
        } else if cfg!(target_os = "macos") {
            "mac"
        } else {
            "linux"
        };
        let arch_param = if cfg!(target_os = "macos") && required_major == 8 {
            "x64"
        } else if cfg!(target_arch = "aarch64") {
            "aarch64"
        } else {
            "x64"
        };

        let rt_base = Self::runtime_base_dir();
        let _ = fs::create_dir_all(&rt_base);
        let target_dir = rt_base.join(format!("java-{}", required_major));
        let archive_ext = if cfg!(target_os = "windows") { "zip" } else { "tar.gz" };
        let archive_path = rt_base.join(format!("temp-java-{}.{}", required_major, archive_ext));

        let primary_url = format!(
            "https://api.adoptium.net/v3/binary/latest/{}/ga/{}/{}/jdk/hotspot/normal/eclipse",
            required_major, os_param, arch_param
        );
        let fallback_url = format!(
            "https://api.adoptium.net/v3/binary/latest/{}/ga/{}/{}/jre/hotspot/normal/eclipse",
            required_major, os_param, arch_param
        );

        let dl_res = match self.installers.download_file(&primary_url, &archive_path, None).await {
            Ok(n) => Ok(n),
            Err(_) => self.installers.download_file(&fallback_url, &archive_path, None).await,
        };

        let result: Result<JavaInfo, String> = match dl_res {
            Ok(_) => {
                let _ = fs::remove_dir_all(&target_dir);
                let _ = fs::create_dir_all(&target_dir);
                let extract_res = if archive_ext == "zip" {
                    extract_zip_to_dir(&archive_path, &target_dir)
                } else {
                    extract_targz_to_dir(&archive_path, &target_dir)
                };
                let _ = fs::remove_file(&archive_path);
                match extract_res {
                    Ok(_) => self
                        .find_java_executable(required_major, is_modded)
                        .ok_or_else(|| format!("Java {} installé mais exécutable introuvable.", required_major)),
                    Err(e) => Err(format!("Extraction Java {} échouée: {}", required_major, e)),
                }
            }
            Err(e) => Err(format!("Téléchargement Java {} échoué: {}", required_major, e)),
        };

        {
            let mut g = self.inner.write().await;
            g.is_downloading_java = false;
            g.java_download_step.clear();
        }
        self.broadcast("status", serde_json::to_value(self.get_state().await).unwrap_or_default());
        result
    }

    // ==================== WORLD CREATION ====================

    pub async fn create_world(&self, payload: Value) -> Result<Value, String> {
        let raw_name = payload["name"].as_str().unwrap_or("").trim();
        let mut clean_id: String = raw_name
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '-' })
            .collect();
        clean_id = clean_id.trim_matches('-').to_string();
        if clean_id.is_empty() {
            let mut n = 1;
            while self.games_dir.join(format!("monde-{}", n)).exists() {
                n += 1;
            }
            clean_id = format!("monde-{}", n);
        }

        let target_dir = self.games_dir.join(&clean_id);
        if target_dir.exists() {
            return Err(format!("Un monde nommé '{}' existe déjà.", clean_id));
        }

        let wtype = payload["type"].as_str().unwrap_or("vanilla").to_lowercase();
        let version = payload["version"].as_str().unwrap_or("1.21.1").to_string();
        let options = InstallOptions {
            seed: payload["seed"].as_str().unwrap_or("").to_string(),
            offline: payload["offline"].as_bool().unwrap_or(false),
            gamemode: payload["gamemode"]
                .as_str()
                .map(|s| s.trim().to_lowercase())
                .filter(|s| !s.is_empty()),
            difficulty: payload["difficulty"]
                .as_str()
                .map(|s| s.trim().to_lowercase())
                .filter(|s| !s.is_empty()),
            generate_structures: payload["generateStructures"].as_bool().unwrap_or(true),
            bonus_chest: payload["bonusChest"].as_bool().unwrap_or(false),
        };

        let sse = self.sse_tx.clone();
        let wid_c = clean_id.clone();
        let on_progress: ProgressFn = Arc::new(move |pct: u32, msg: String| {
            let _ = sse.send(json!({
                "type": "install_progress",
                "data": { "progress": pct, "msg": msg, "worldId": wid_c },
                "timestamp": Self::now_ms(),
            }));
        });

        let req_java = compute_required_java(&version);
        let java_info = self.ensure_java_ready(req_java, wtype == "modded").await?;

        if wtype == "crossplay" {
            let res = self
                .installers
                .install_crossplay_server(&clean_id, &target_dir, &version, Some(on_progress), &options, false)
                .await?;
            let (existing_rt, existing_last) = self.read_world_runtime(&target_dir);
        if existing_rt > 0 {
            self.write_world_runtime(&target_dir, existing_rt, existing_last);
        } else {
            let props = self.read_world_properties_map(&target_dir);
            let lvl_name = props
                .get("level-name")
                .map(|s| s.as_str())
                .unwrap_or("world");
            let candidates = [
                target_dir.join(lvl_name).join("level.dat"),
                target_dir.join("world").join("level.dat"),
                target_dir.join("level.dat"),
            ];
            let recovered_secs = candidates
                .iter()
                .map(|p| Self::read_level_dat_runtime_secs(p))
                .find(|&s| s > 0)
                .unwrap_or(0);
            if recovered_secs > 0 {
                self.write_world_runtime(&target_dir, recovered_secs, 0);
            }
        }

        let worlds = self.list_worlds().await;
            self.broadcast("worlds", json!(worlds));
            return Ok(json!({ "success": true, "world": res }));
        }

        if wtype == "modded" {
            let source_path = payload["sourcePath"].as_str().map(config::expand_tilde);
            let mut effective_loader = payload["loader"].as_str().unwrap_or("fabric").to_lowercase();
            let mut effective_version = version.clone();
            let mut effective_loader_ver = payload["loaderVersion"].as_str().map(|s| s.to_string());
            let mut filter_report = Value::Null;

            fs::create_dir_all(target_dir.join("mods")).map_err(|e| e.to_string())?;

            if let Some(ref sp) = source_path {
                if sp.exists() {
                    let analysis = mod_filter::analyze_mods(sp, None)?;
                    if payload["loader"].as_str().map(|s| s.is_empty()).unwrap_or(true) {
                        effective_loader = analysis.detected_loader.clone();
                    }
                    if payload["version"].as_str().map(|s| s.is_empty()).unwrap_or(true) && analysis.mc_version_detected {
                        effective_version = analysis.detected_mc_version.clone();
                    }
                    if effective_loader_ver.is_none() {
                        effective_loader_ver = analysis.detected_loader_version.clone();
                    }
                    let sel: Option<Vec<String>> = payload["selectedMods"]
                        .as_array()
                        .or_else(|| payload["overrideMods"].as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                                .collect()
                        });
                    let keep_all = payload["keepAllMods"].as_bool().unwrap_or(false);
                    filter_report = mod_filter::deploy_server_mods(
                        &analysis,
                        &target_dir.join("mods"),
                        sel.as_deref(),
                        keep_all,
                    )?;
                }
            }

            let install_res = self
                .installers
                .install_modloader_server(
                    &effective_version,
                    &effective_loader,
                    effective_loader_ver.as_deref(),
                    &java_info.exec_file,
                    &target_dir,
                    Some(on_progress.clone()),
                )
                .await?;

            let loader_nice = match effective_loader.as_str() {
                "neoforge" => "NeoForge",
                "forge" => "Forge",
                "fabric" => "Fabric",
                "quilt" => "Quilt",
                _ => "Modded",
            };
            let loader_ver = install_res["loaderVersion"].as_str().unwrap_or("").trim();
            let motd_full = if loader_ver.is_empty() {
                format!("{} {}", loader_nice, effective_version)
            } else {
                format!("{} {} ({})", loader_nice, loader_ver, effective_version)
            };

            InstallerService::write_standard_server_files(
                &target_dir,
                &effective_version,
                &motd_full,
                &options,
                false,
            )?;
            let _ = fs::write(target_dir.join("type.txt"), "modded\n");
            let loader_label = format!(
                "{} {}",
                effective_loader,
                loader_ver
            );
            let _ = fs::write(target_dir.join("loader.txt"), format!("{}\n", loader_label.trim()));
            on_progress(100, "Monde moddé prêt !".to_string());

            let (existing_rt, existing_last) = self.read_world_runtime(&target_dir);
        if existing_rt > 0 {
            self.write_world_runtime(&target_dir, existing_rt, existing_last);
        } else {
            let props = self.read_world_properties_map(&target_dir);
            let lvl_name = props
                .get("level-name")
                .map(|s| s.as_str())
                .unwrap_or("world");
            let candidates = [
                target_dir.join(lvl_name).join("level.dat"),
                target_dir.join("world").join("level.dat"),
                target_dir.join("level.dat"),
            ];
            let recovered_secs = candidates
                .iter()
                .map(|p| Self::read_level_dat_runtime_secs(p))
                .find(|&s| s > 0)
                .unwrap_or(0);
            if recovered_secs > 0 {
                self.write_world_runtime(&target_dir, recovered_secs, 0);
            }
        }

        let worlds = self.list_worlds().await;
            self.broadcast("worlds", json!(worlds));
            return Ok(json!({
                "success": true,
                "worldId": clean_id,
                "path": target_dir.to_string_lossy(),
                "version": effective_version,
                "loader": effective_loader,
                "filterReport": filter_report,
            }));
        }

        // Vanilla
        let res = self
            .installers
            .install_vanilla_server(&clean_id, &version, &target_dir, Some(on_progress), &options, false)
            .await?;
        let (existing_rt, existing_last) = self.read_world_runtime(&target_dir);
        if existing_rt > 0 {
            self.write_world_runtime(&target_dir, existing_rt, existing_last);
        } else {
            let props = self.read_world_properties_map(&target_dir);
            let lvl_name = props
                .get("level-name")
                .map(|s| s.as_str())
                .unwrap_or("world");
            let candidates = [
                target_dir.join(lvl_name).join("level.dat"),
                target_dir.join("world").join("level.dat"),
                target_dir.join("level.dat"),
            ];
            let recovered_secs = candidates
                .iter()
                .map(|p| Self::read_level_dat_runtime_secs(p))
                .find(|&s| s > 0)
                .unwrap_or(0);
            if recovered_secs > 0 {
                self.write_world_runtime(&target_dir, recovered_secs, 0);
            }
        }

        let worlds = self.list_worlds().await;
        self.broadcast("worlds", json!(worlds));
        Ok(json!({ "success": true, "world": res }))
    }

    // ==================== SERVER LIFECYCLE ====================

    fn find_args_file(world_path: &Path) -> Option<PathBuf> {
        let target_name = if cfg!(target_os = "windows") {
            "win_args.txt"
        } else {
            "unix_args.txt"
        };
        let lib_dir = world_path.join("libraries");
        if !lib_dir.exists() {
            return None;
        }
        for e in WalkDir::new(&lib_dir).max_depth(8).into_iter().flatten() {
            if e.file_type().is_file() && e.file_name().to_string_lossy() == target_name {
                return Some(e.path().to_path_buf());
            }
        }
        None
    }

    fn find_forge_shim(world_path: &Path) -> Option<PathBuf> {
        if let Ok(rd) = fs::read_dir(world_path) {
            for e in rd.flatten() {
                let n = e.file_name().to_string_lossy().to_string();
                if (n.starts_with("forge-") && n.ends_with("-shim.jar"))
                    || n == "quilt-server-launch.jar"
                {
                    return Some(e.path());
                }
            }
        }
        None
    }

    fn remove_session_locks(world_path: &Path) {
        for e in WalkDir::new(world_path).max_depth(4).into_iter().flatten() {
            if e.file_type().is_file() && e.file_name().to_string_lossy() == "session.lock" {
                let _ = fs::remove_file(e.path());
            }
        }
    }

    fn deduplicate_launch_scripts(world_path: &Path) {
        for (fname, sep) in [("run.sh", "\n"), ("run.bat", "\r\n")] {
            let path = world_path.join(fname);
            let Ok(raw) = fs::read_to_string(&path) else {
                continue;
            };
            let mut seen = std::collections::HashSet::new();
            let mut out = Vec::new();
            let mut changed = false;
            for line in raw.lines() {
                let trimmed = line.trim();
                let is_java_assign_or_if = trimmed.starts_with("JAVA_CUBIRIUM")
                    || trimmed.starts_with("elif [ -x \"$JAVA_CUBIRIUM")
                    || trimmed.starts_with("if not defined JAVA_EXEC if exist");
                if is_java_assign_or_if {
                    if !seen.insert(trimmed.to_string()) {
                        changed = true;
                        continue;
                    }
                }
                out.push(line);
            }
            if changed {
                let mut rebuilt = out.join(sep);
                if raw.ends_with('\n') {
                    rebuilt.push_str(sep);
                }
                let _ = fs::write(&path, rebuilt);
            }
        }
    }

    fn patch_property(world_path: &Path, key: &str, value: &str) {
        let p = world_path.join("server.properties");
        let raw = fs::read_to_string(&p).unwrap_or_default();
        let mut found = false;
        let mut lines: Vec<String> = raw
            .lines()
            .map(|l| {
                if l.trim_start().starts_with(&format!("{}=", key)) {
                    found = true;
                    format!("{}={}", key, value)
                } else {
                    l.to_string()
                }
            })
            .collect();
        if !found {
            lines.push(format!("{}={}", key, value));
        }
        let _ = fs::write(&p, lines.join("\n") + "\n");
    }

    pub fn start_world<'a>(
        self: &'a Arc<Self>,
        world_id: &'a str,
        force: bool,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<MinecraftState, String>> + Send + 'a>> {
        Box::pin(async move {
        let world_path = self.resolve_world_path(world_id)?;
        if world_path.join(".cubirium-compacted.json").exists() {
            return Err("Ce monde est compacté. Décompactez-le avant de le lancer.".to_string());
        }
        {
            let g = self.inner.read().await;
            if g.status != "STOPPED" {
                return Err("Un serveur est déjà en cours d'exécution.".to_string());
            }
        }

        let version = self.get_world_version(&world_path);
        let wtype = self.get_world_type(&world_path);
        // Corriger automatiquement les anciens MOTD accentués ("Cubirium Moddé ...") par la version complète ASCII
        let props_map = self.read_world_properties_map(&world_path);
        if let Some(cur_motd) = props_map.get("motd") {
            if cur_motd.starts_with("Cubirium Modd") || cur_motd.contains("ModdÃ") {
                let raw_loader = fs::read_to_string(world_path.join("loader.txt"))
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                let ascii_motd = match raw_loader {
                    Some(l) => {
                        let nice = if let Some(rest) = l.strip_prefix("neoforge") {
                            format!("NeoForge{}", rest)
                        } else if let Some(rest) = l.strip_prefix("forge") {
                            format!("Forge{}", rest)
                        } else if let Some(rest) = l.strip_prefix("fabric") {
                            format!("Fabric{}", rest)
                        } else if let Some(rest) = l.strip_prefix("quilt") {
                            format!("Quilt{}", rest)
                        } else {
                            l
                        };
                        if nice.contains(&version) {
                            nice
                        } else {
                            format!("{} ({})", nice.trim(), version)
                        }
                    }
                    None => format!("{} {}", wtype.replace('é', "e"), version),
                };
                Self::patch_property(&world_path, "motd", &ascii_motd);
            }
        }
        let is_modded = wtype == "Moddé";
        let req_java = compute_required_java(&version);
        let java_info = self.ensure_java_ready(req_java, is_modded).await?;

        Self::remove_session_locks(&world_path);
        Self::deduplicate_launch_scripts(&world_path);
        let _ = fs::write(world_path.join("eula.txt"), "eula=true\n");
        Self::patch_property(&world_path, "broadcast-console-to-ops", "false");
        if force {
            Self::patch_property(&world_path, "max-tick-time", "-1");
            for e in WalkDir::new(&world_path).max_depth(5).into_iter().flatten() {
                if e.file_type().is_file()
                    && e.path().extension().map(|x| x == "mca").unwrap_or(false)
                    && e.metadata().map(|m| m.len() == 0).unwrap_or(false)
                {
                    let _ = fs::remove_file(e.path());
                }
            }
        }

        let props = self.read_world_properties_map(&world_path);
        let server_port: u16 = props
            .get("server-port")
            .and_then(|s| s.parse().ok())
            .unwrap_or(25565);
        let max_players: u32 = props
            .get("max-players")
            .and_then(|s| s.parse().ok())
            .unwrap_or(20);
        let gamemode = props
            .get("gamemode")
            .cloned()
            .unwrap_or_else(|| "survival".to_string());

        let (base_runtime, _) = self.read_world_runtime(&world_path);
        let now = Self::now_ms();
        self.write_world_runtime(&world_path, base_runtime, now);

        // Build Java Command (respects configured maxRamGb if > 0)
        let configured_ram_gb = config::get_settings().max_ram_gb;
        let mem_flags: Vec<String> = if configured_ram_gb > 0 {
            let xmx = configured_ram_gb.clamp(1, 64);
            let xms = (xmx / 2).max(1);
            vec![
                format!("-Xms{}G", xms),
                format!("-Xmx{}G", xmx),
                "-XX:+UseG1GC".to_string(),
            ]
        } else if req_java <= 8 {
            vec![
                "-Xms2G".to_string(),
                "-Xmx4G".to_string(),
                "-XX:+UseG1GC".to_string(),
            ]
        } else {
            vec![
                "-Xms3G".to_string(),
                "-Xmx6G".to_string(),
                "-XX:+UseG1GC".to_string(),
            ]
        };

        let mut cmd = if let Some(args_file) = Self::find_args_file(&world_path) {
            let mut c = Command::new(&java_info.exec_file);
            for f in &mem_flags {
                c.arg(f);
            }
            let user_jvm = world_path.join("user_jvm_args.txt");
            if user_jvm.exists() {
                c.arg(format!("@{}", user_jvm.to_string_lossy()));
            }
            c.arg(format!("@{}", args_file.to_string_lossy()));
            c.arg("nogui");
            c
        } else if let Some(shim) = Self::find_forge_shim(&world_path) {
            let mut c = Command::new(&java_info.exec_file);
            for f in &mem_flags {
                c.arg(f);
            }
            c.arg("-jar").arg(shim).arg("nogui");
            c
        } else if world_path.join("server.jar").exists() {
            let mut c = Command::new(&java_info.exec_file);
            for f in &mem_flags {
                c.arg(f);
            }
            c.arg("-jar").arg("server.jar").arg("nogui");
            c
        } else if cfg!(target_os = "windows") && world_path.join("run.bat").exists() {
            let mut c = Command::new("cmd.exe");
            c.args(["/c", "run.bat", "nogui"]);
            c
        } else if world_path.join("run.sh").exists() {
            let mut c = Command::new("/bin/sh");
            c.args(["run.sh", "nogui"]);
            c
        } else {
            return Err("Aucun fichier serveur (server.jar / run.sh) trouvé dans ce monde.".to_string());
        };

        let bonus_chest_marker = world_path.join(".bonus-chest");
        if bonus_chest_marker.exists() {
            if !world_path.join("world").exists() {
                cmd.arg("--bonusChest");
            }
            let _ = fs::remove_file(&bonus_chest_marker);
        }

        cmd.current_dir(&world_path)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .env("JAVA_BIN", &java_info.exec_file)
            .env("JAVA_EXEC", &java_info.exec_file);

        if let Some(ref jh) = java_info.java_home {
            cmd.env("JAVA_HOME", jh);
        }

        #[cfg(target_os = "windows")]
        {
            cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }

        let mut child: Child = cmd
            .spawn()
            .map_err(|e| format!("Impossible de lancer Java: {}", e))?;

        let pid = child.id();
        let stdin = child.stdin.take().map(|s| Arc::new(Mutex::new(s)));
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        {
            let mut g = self.inner.write().await;
            g.status = "STARTING".to_string();
            g.active_world = Some(world_id.to_string());
            g.start_time = Some(now);
            g.base_runtime = base_runtime;
            g.players.clear();
            g.active_child_pid = pid;
            g.stdin_tx = stdin;
            g.was_stopping = false;
            g.final_client_runtime = None;
            g.world_health.remove(world_id);
        }

        self.append_log(
            Some(world_id),
            &format!("Démarrage du serveur '{}' (Minecraft {} — Java {})...", world_id, version, java_info.major),
        )
        .await;

        // Start public tunnel
        let loader_label = fs::read_to_string(world_path.join("loader.txt"))
            .map(|s| s.trim().to_string())
            .unwrap_or_else(|_| wtype.clone());
        self.tunnel
            .set_public_world_info(Some(PublicWorldInfo {
                world_name: world_id.to_string(),
                mc_version: version.clone(),
                loader: loader_label,
                game_mode: gamemode,
                max_players,
            }))
            .await;
        let _ = self.tunnel.start(Some(server_port)).await;

        let state_now = self.get_state().await;
        self.broadcast("status", serde_json::to_value(&state_now).unwrap_or_default());

        // Spawn stdout & stderr readers
        let mc_stdout = Arc::clone(self);
        let wid_out = world_id.to_string();
        let ver_out = version.clone();
        if let Some(out) = stdout {
            tokio::spawn(async move {
                let mut reader = BufReader::new(out).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    mc_stdout.handle_server_log_line(&wid_out, &ver_out, &line).await;
                }
            });
        }

        let mc_stderr = Arc::clone(self);
        let wid_err = world_id.to_string();
        let ver_err = version.clone();
        if let Some(err) = stderr {
            tokio::spawn(async move {
                let mut reader = BufReader::new(err).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    mc_stderr.handle_server_log_line(&wid_err, &ver_err, &line).await;
                }
            });
        }

        // Spawn process exit monitor & periodic runtime saver
        let mc_wait = Arc::clone(self);
        let wid_wait = world_id.to_string();
        let wpath_wait = world_path.clone();
        let launched_at = Instant::now();
        tokio::spawn(async move {
            let mut runtime_tick = tokio::time::interval(Duration::from_secs(2));
            let exit_code: Option<i32>;
            loop {
                tokio::select! {
                    _ = runtime_tick.tick() => {
                        let (st, active, base_rt, st_ms) = {
                            let g = mc_wait.inner.read().await;
                            (g.status.clone(), g.active_world.clone(), g.base_runtime, g.start_time)
                        };
                        if active.as_deref() == Some(wid_wait.as_str()) && st != "STOPPED" {
                            if let Some(ms) = st_ms {
                                let up = ((Self::now_ms() - ms) / 1000).max(0);
                                mc_wait.write_world_runtime(&wpath_wait, base_rt + up, ms);
                            }
                        }
                    }
                    status_res = child.wait() => {
                        exit_code = status_res.ok().and_then(|s| s.code());
                        break;
                    }
                }
            }

            let (was_stopping, was_starting, final_rt, st_ms) = {
                let mut g = mc_wait.inner.write().await;
                let ws = g.was_stopping;
                let wst = g.status == "STARTING";
                let elapsed = g
                    .start_time
                    .map(|ms| ((Self::now_ms() - ms) / 1000).max(0))
                    .unwrap_or(0);
                let computed = g.base_runtime + elapsed;
                let total = match g.final_client_runtime.take() {
                    Some(cr) => computed.max(cr),
                    None => computed,
                };
                let sms = g.start_time.unwrap_or_else(Self::now_ms);
                g.status = "STOPPED".to_string();
                g.active_world = None;
                g.start_time = None;
                g.base_runtime = 0;
                g.players.clear();
                g.active_child_pid = None;
                g.stdin_tx = None;
                g.was_stopping = false;
                (ws, wst, total, sms)
            };

            mc_wait.write_world_runtime(&wpath_wait, final_rt, st_ms);
            mc_wait.tunnel.stop().await;
            let _ = tokio::task::spawn_blocking(
                crate::services::minecraft_client::cleanup_temporary_launcher_profiles,
            )
            .await;
            mc_wait
                .append_log(
                    Some(&wid_wait),
                    &format!("Serveur arrêté (code {}).", exit_code.map(|c| c.to_string()).unwrap_or_else(|| "signal".into())),
                )
                .await;

            let abnormal = !was_stopping
                && (exit_code.map(|c| c != 0).unwrap_or(false)
                    || was_starting
                    || launched_at.elapsed() < Duration::from_secs(10));
            if abnormal {
                // Auto-isolation des mods client-only qui ont provoqué un crash DEDICATED_SERVER / LWJGL au démarrage
                let auto_isolated = if was_starting {
                    let wp_clone = wpath_wait.clone();
                    tokio::task::spawn_blocking(move || Self::isolate_crashing_client_mods(&wp_clone))
                        .await
                        .unwrap_or_default()
                } else {
                    Vec::new()
                };

                if !auto_isolated.is_empty() && Self::try_consume_auto_heal_budget(&wid_wait) {
                    mc_wait
                        .append_log(
                            Some(&wid_wait),
                            &format!(
                                "Mod(s) client incompatible(s) isolé(s) automatiquement ({}) — redémarrage du serveur...",
                                auto_isolated.join(", ")
                            ),
                        )
                        .await;
                    let mc_retry = Arc::clone(&mc_wait);
                    let wid_retry = wid_wait.clone();
                    tokio::spawn(Box::pin(async move {
                        tokio::time::sleep(Duration::from_millis(600)).await;
                        let _ = mc_retry.start_world(&wid_retry, false).await;
                    }));
                    return;
                }

                let reason = format!(
                    "Arrêt inattendu du serveur (code {}).",
                    exit_code.unwrap_or(-1)
                );
                let health = WorldHealth {
                    status: "needs_repair".to_string(),
                    reason: Some(reason.clone()),
                    last_crash_at: Some(Self::now_ms()),
                    code: exit_code,
                    diagnosis: Some(reason),
                };
                mc_wait
                    .inner
                    .write()
                    .await
                    .world_health
                    .insert(wid_wait.clone(), health.clone());
                mc_wait.broadcast(
                    "world_health_changed",
                    json!({ "worldId": wid_wait, "health": health }),
                );
            }

            let st = mc_wait.get_state().await;
            mc_wait.broadcast("status", serde_json::to_value(&st).unwrap_or_default());
            mc_wait.broadcast("players", json!([]));
            let worlds = mc_wait.list_worlds().await;
            mc_wait.broadcast("worlds", json!(worlds));
        });

        Ok(state_now)
        })
    }

    async fn handle_server_log_line(&self, world_id: &str, version: &str, raw_line: &str) {
        let clean = ANSI_RE.replace_all(raw_line, "").to_string();
        if READY_RE.is_match(&clean) {
            let became_running = {
                let mut g = self.inner.write().await;
                if g.status == "STARTING" {
                    g.status = "RUNNING".to_string();
                    true
                } else {
                    false
                }
            };
            if became_running {
                let fb_cmd = if version.starts_with("25.") || version.starts_with("26.") || version.starts_with("1.21.11") {
                    "gamerule send_command_feedback true"
                } else {
                    "gamerule sendCommandFeedback true"
                };
                let _ = self.send_command(fb_cmd, Some(world_id)).await;
                let st = self.get_state().await;
                self.broadcast("status", serde_json::to_value(&st).unwrap_or_default());
            }
        }

        if let Some(cap) = JOIN_RE.captures(&clean) {
            let name = cap[1].to_string();
            let players = {
                let mut g = self.inner.write().await;
                if !g.players.iter().any(|p| p.eq_ignore_ascii_case(&name)) {
                    g.players.push(name);
                }
                g.players.clone()
            };
            self.broadcast("players", json!(players));
            let st = self.get_state().await;
            self.broadcast("status", serde_json::to_value(&st).unwrap_or_default());
        } else if let Some(cap) = LEAVE_RE.captures(&clean) {
            let name = cap[1].to_string();
            let players = {
                let mut g = self.inner.write().await;
                g.players.retain(|p| !p.eq_ignore_ascii_case(&name));
                g.players.clone()
            };
            self.broadcast("players", json!(players));
            let st = self.get_state().await;
            self.broadcast("status", serde_json::to_value(&st).unwrap_or_default());
        } else if let Some(cap) = LIST_RE.captures(&clean) {
            let names: Vec<String> = cap[1]
                .split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect();
            let changed = {
                let mut g = self.inner.write().await;
                if g.players != names {
                    g.players = names.clone();
                    true
                } else {
                    false
                }
            };
            if changed {
                self.broadcast("players", json!(names));
            }
        }

        self.append_log(Some(world_id), &clean).await;
    }

    pub async fn append_log(&self, world_id: Option<&str>, text: &str) {
        let clean = ANSI_RE.replace_all(text, "").to_string();
        let status = self.inner.read().await.status.clone();

        // Filter internal noise (preserve game command feedback!)
        let is_save_spam = clean.contains("Saved the game")
            || clean.contains("Saved the world")
            || clean.contains("Saving the game")
            || clean.contains("Saving chunks for level");
        if is_save_spam && status != "STOPPING" {
            return;
        }
        if clean.contains("players online:")
            || (clean.contains("There are") && clean.contains("players online"))
            || clean.contains("sendCommandFeedback")
            || clean.contains("send_command_feedback")
            || clean.contains("logAdminCommands")
            || clean.contains("log_admin_commands")
        {
            return;
        }

        let max_lines = config::get_settings().max_log_lines.clamp(100, 10000);
        let key = world_id.unwrap_or("_global").to_string();
        {
            let mut g = self.inner.write().await;
            let buf = g.logs_by_world.entry(key).or_insert_with(VecDeque::new);
            while buf.len() >= max_lines {
                buf.pop_front();
            }
            buf.push_back(clean.clone());
        }
        self.broadcast("log", json!({ "worldId": world_id, "text": clean }));
    }

    pub async fn get_world_logs(&self, world_id: Option<&str>) -> Vec<String> {
        let key = world_id.unwrap_or("_global");
        let existing: Vec<String> = {
            let g = self.inner.read().await;
            g.logs_by_world
                .get(key)
                .map(|q| q.iter().cloned().collect())
                .unwrap_or_default()
        };
        if !existing.is_empty() {
            return existing;
        }
        if let Some(wid) = world_id {
            if let Ok(wp) = self.resolve_world_path(wid) {
                if let Ok(raw) = fs::read_to_string(wp.join("logs/latest.log")) {
                    let max_lines = config::get_settings().max_log_lines.clamp(100, 10000);
                    let lines: Vec<String> = raw
                        .lines()
                        .filter(|l| {
                            !l.contains("Saved the game")
                                && !l.contains("Saving the game")
                                && !l.contains("players online:")
                                && !(l.contains("There are") && l.contains("players online"))
                        })
                        .map(|s| s.to_string())
                        .collect();
                    let start = lines.len().saturating_sub(max_lines);
                    return lines[start..].to_vec();
                }
            }
        }
        Vec::new()
    }

    pub async fn clear_logs(&self, world_id: Option<&str>) {
        let key = world_id.unwrap_or("_global");
        self.inner.write().await.logs_by_world.remove(key);
    }

    pub async fn trigger_silent_save(&self, world_id: &str) {
        let _ = self.send_command("save-all flush", Some(world_id)).await;
    }

    pub async fn send_command(
        &self,
        command: &str,
        target_world_id: Option<&str>,
    ) -> Result<Value, String> {
        if command.contains('\r') || command.contains('\n') || command.contains('\0') {
            return Err("Caractères de contrôle interdits dans la commande.".to_string());
        }
        let clean_cmd = command.trim().trim_start_matches('/').to_string();
        if clean_cmd.is_empty() {
            return Err("Commande vide.".to_string());
        }
        let stdin = {
            let g = self.inner.read().await;
            if g.status == "STOPPED" {
                return Err("Le serveur n'est pas en cours d'exécution.".to_string());
            }
            if let Some(tw) = target_world_id {
                if g.active_world.as_deref() != Some(tw) {
                    return Err("Ce monde n'est pas le monde actif.".to_string());
                }
            }
            g.stdin_tx.clone()
        };
        let Some(stdin_arc) = stdin else {
            return Err("Entrée standard du serveur indisponible.".to_string());
        };
        let mut guard = stdin_arc.lock().await;
        guard
            .write_all(format!("{}\n", clean_cmd).as_bytes())
            .await
            .map_err(|e| format!("Échec envoi commande: {}", e))?;
        let _ = guard.flush().await;
        Ok(json!({ "success": true, "command": clean_cmd }))
    }

    pub async fn stop_world(&self, force: bool, client_runtime: Option<i64>) -> Result<MinecraftState, String> {
        let (is_dl, active_wid, pid, stdin) = {
            let mut g = self.inner.write().await;
            if g.is_downloading_java && !force {
                return Err("Téléchargement de Java en cours.".to_string());
            }
            if g.status == "STOPPED" {
                drop(g);
                return Ok(self.get_state().await);
            }
            g.status = "STOPPING".to_string();
            g.was_stopping = true;
            if let Some(cr) = client_runtime {
                if cr > 0 {
                    g.final_client_runtime = Some(
                        g.final_client_runtime.map(|prev| prev.max(cr)).unwrap_or(cr),
                    );
                }
            }
            (
                g.is_downloading_java,
                g.active_world.clone(),
                g.active_child_pid,
                g.stdin_tx.clone(),
            )
        };
        let _ = is_dl;
        self.broadcast("status", serde_json::to_value(self.get_state().await).unwrap_or_default());

        if !force {
            if let Some(stdin_arc) = stdin {
                let mut guard = stdin_arc.lock().await;
                let _ = guard.write_all(b"stop\n").await;
                let _ = guard.flush().await;
            }
            for _ in 0..30 {
                tokio::time::sleep(Duration::from_millis(500)).await;
                if self.inner.read().await.status == "STOPPED" {
                    break;
                }
            }
        }

        if self.inner.read().await.status != "STOPPED" {
            if let Some(p) = pid {
                Self::kill_pid(p);
            }
            for _ in 0..10 {
                tokio::time::sleep(Duration::from_millis(200)).await;
                if self.inner.read().await.status == "STOPPED" {
                    break;
                }
            }
        }

        let _ = active_wid;
        self.tunnel.stop().await;
        Ok(self.get_state().await)
    }

    fn kill_pid(pid: u32) {
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            let _ = std::process::Command::new("taskkill")
                .args(["/PID", &pid.to_string(), "/T", "/F"])
                .creation_flags(0x08000000)
                .output();
        }
        #[cfg(unix)]
        {
            let _ = std::process::Command::new("kill")
                .args(["-9", &pid.to_string()])
                .output();
        }
    }

    // ==================== PROPERTIES, RENAME, DELETE, DIMENSIONS ====================

    pub fn get_world_properties(&self, world_id: &str) -> Result<Value, String> {
        let wp = self.resolve_world_path(world_id)?;
        let p = wp.join("server.properties");
        if p.exists() {
            let content = fs::read_to_string(&p).map_err(|e| e.to_string())?;
            Ok(json!({ "exists": true, "content": content }))
        } else {
            Ok(json!({ "exists": false, "content": "" }))
        }
    }

    pub fn save_world_properties(&self, world_id: &str, content: &str) -> Result<Value, String> {
        let wp = self.resolve_world_path(world_id)?;
        fs::write(wp.join("server.properties"), content).map_err(|e| e.to_string())?;
        Ok(json!({ "success": true }))
    }

    pub async fn rename_world(&self, world_id: &str, new_name: &str) -> Result<Value, String> {
        let wp = self.resolve_world_path(world_id)?;
        if self.inner.read().await.active_world.as_deref() == Some(world_id) {
            return Err("Arrêtez le serveur avant de renommer le monde.".to_string());
        }
        let clean: String = new_name
            .trim()
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '-' })
            .collect::<String>()
            .trim_matches('-')
            .to_string();
        if clean.is_empty() {
            return Err("Nom de monde invalide.".to_string());
        }
        let dst = self.games_dir.join(&clean);
        if world_id.eq_ignore_ascii_case(&clean) && world_id != clean {
            let tmp = self.games_dir.join(format!("__temp_rename_{}_{}", Self::now_ms(), clean));
            fs::rename(&wp, &tmp).map_err(|e| e.to_string())?;
            fs::rename(&tmp, &dst).map_err(|e| e.to_string())?;
        } else {
            if dst.exists() {
                return Err(format!("Un monde nommé '{}' existe déjà.", clean));
            }
            fs::rename(&wp, &dst).map_err(|e| e.to_string())?;
        }
        Ok(json!({ "success": true, "oldId": world_id, "newId": clean }))
    }

    pub async fn delete_world(&self, world_id: &str) -> Result<Value, String> {
        let wp = self.resolve_world_path(world_id)?;
        if self.inner.read().await.active_world.as_deref() == Some(world_id) {
            return Err("Arrêtez le serveur avant de supprimer ce monde.".to_string());
        }
        fs::remove_dir_all(&wp).map_err(|e| e.to_string())?;
        Ok(json!({ "success": true, "deletedId": world_id }))
    }

    pub async fn reset_dimension(&self, world_id: &str, dimension_id: &str) -> Result<Value, String> {
        let wp = self.resolve_world_path(world_id)?;
        if self.inner.read().await.active_world.as_deref() == Some(world_id) {
            return Err("Arrêtez le serveur avant de réinitialiser une dimension.".to_string());
        }
        let props = self.read_world_properties_map(&wp);
        let raw_level_name = props.get("level-name").cloned().unwrap_or_else(|| "world".into());
        let level_name = if raw_level_name.is_empty()
            || raw_level_name == "."
            || raw_level_name == ".."
            || raw_level_name.contains('/')
            || raw_level_name.contains('\\')
            || raw_level_name.contains(':')
            || raw_level_name.contains("..")
            || raw_level_name.contains('\0')
        {
            return Err("Nom de niveau (level-name) invalide dans server.properties.".to_string());
        } else {
            raw_level_name
        };
        let data_dir = wp.join(&level_name);
        let modern_base = data_dir.join("dimensions").join("minecraft");

        match dimension_id {
            "overworld" => {
                // Format classique (≤ 1.21.x)
                for sub in ["region", "entities", "poi"] {
                    let _ = fs::remove_dir_all(data_dir.join(sub));
                }
                // Format moderne Minecraft 26.x
                let modern_ow = modern_base.join("overworld");
                for sub in ["region", "entities", "poi"] {
                    let _ = fs::remove_dir_all(modern_ow.join(sub));
                }
            }
            "nether" => {
                let _ = fs::remove_dir_all(data_dir.join("DIM-1"));
                let _ = fs::remove_dir_all(wp.join(format!("{}_nether", level_name)));
                let _ = fs::remove_dir_all(wp.join("world_nether"));
                let _ = fs::remove_dir_all(modern_base.join("the_nether"));
            }
            "the_end" => {
                let _ = fs::remove_dir_all(data_dir.join("DIM1"));
                let _ = fs::remove_dir_all(wp.join(format!("{}_the_end", level_name)));
                let _ = fs::remove_dir_all(wp.join("world_the_end"));
                let _ = fs::remove_dir_all(modern_base.join("the_end"));
            }
            _ => return Err(format!("Dimension inconnue: {}", dimension_id)),
        }

        Ok(json!({ "success": true, "message": format!("Dimension '{}' réinitialisée.", dimension_id) }))
    }

    // ==================== PLAYERS LISTS (OPS / WHITELIST / BANNED) ====================

    fn read_json_array(path: &Path) -> Vec<Value> {
        fs::read_to_string(path)
            .ok()
            .and_then(|s| serde_json::from_str::<Vec<Value>>(&s).ok())
            .unwrap_or_default()
    }

    pub async fn get_players_data(&self, world_id: &str) -> Result<Value, String> {
        let wp = self.resolve_world_path(world_id)?;
        let props = self.read_world_properties_map(&wp);
        let whitelist_enabled = props
            .get("white-list")
            .map(|v| v.eq_ignore_ascii_case("true"))
            .unwrap_or(false);

        let ops = Self::read_json_array(&wp.join("ops.json"));
        let whitelist = Self::read_json_array(&wp.join("whitelist.json"));
        let banned_players = Self::read_json_array(&wp.join("banned-players.json"));
        let banned_ips = Self::read_json_array(&wp.join("banned-ips.json"));
        let usercache = Self::read_json_array(&wp.join("usercache.json"));

        let online: Vec<String> = {
            let g = self.inner.read().await;
            if g.active_world.as_deref() == Some(world_id) {
                g.players.clone()
            } else {
                Vec::new()
            }
        };

        let mut by_name: HashMap<String, (String, String)> = HashMap::new();
        for arr in [&usercache, &ops, &whitelist, &banned_players] {
            for e in arr {
                if let Some(name) = e["name"].as_str() {
                    let uuid = e["uuid"].as_str().unwrap_or("").to_string();
                    let key = name.to_lowercase();
                    by_name
                        .entry(key)
                        .and_modify(|(_, u)| {
                            if u.is_empty() && !uuid.is_empty() {
                                *u = uuid.clone();
                            }
                        })
                        .or_insert_with(|| (name.to_string(), uuid));
                }
            }
        }
        for name in &online {
            by_name
                .entry(name.to_lowercase())
                .or_insert_with(|| (name.clone(), String::new()));
        }

        let is_in = |arr: &[Value], name: &str| -> bool {
            arr.iter()
                .any(|e| e["name"].as_str().map(|s| s.eq_ignore_ascii_case(name)).unwrap_or(false))
        };

        let mut players: Vec<Value> = by_name
            .into_values()
            .map(|(name, uuid)| {
                let is_online = online.iter().any(|p| p.eq_ignore_ascii_case(&name));
                json!({
                    "name": name,
                    "uuid": uuid,
                    "isOnline": is_online,
                    "isOp": is_in(&ops, &name),
                    "isWhitelisted": is_in(&whitelist, &name),
                    "isBanned": is_in(&banned_players, &name),
                })
            })
            .collect();

        players.sort_by(|a, b| {
            let oa = a["isOnline"].as_bool().unwrap_or(false);
            let ob = b["isOnline"].as_bool().unwrap_or(false);
            ob.cmp(&oa).then_with(|| {
                a["name"]
                    .as_str()
                    .unwrap_or("")
                    .to_lowercase()
                    .cmp(&b["name"].as_str().unwrap_or("").to_lowercase())
            })
        });

        Ok(json!({
            "worldId": world_id,
            "whitelistEnabled": whitelist_enabled,
            "players": players,
            "ops": ops,
            "whitelist": whitelist,
            "bannedPlayers": banned_players,
            "bannedIps": banned_ips,
            "online": online,
        }))
    }

    pub async fn add_player(
        &self,
        world_id: &str,
        list_type: &str,
        name_or_ip: &str,
        reason: Option<&str>,
        explicit_uuid: Option<&str>,
    ) -> Result<Value, String> {
        let wp = self.resolve_world_path(world_id)?;
        let target = name_or_ip.trim();
        if target.is_empty() {
            return Err("Identifiant joueur requis.".to_string());
        }

        let resolved_uuid = explicit_uuid
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.to_string())
            .or_else(|| crate::services::player_data::find_player_uuid(&wp, target))
            .unwrap_or_else(|| Uuid::new_v4().to_string());

        let (file_name, entry, live_cmd) = match list_type {
            "ops" => (
                "ops.json",
                json!({ "uuid": resolved_uuid, "name": target, "level": 4, "bypassesPlayerLimit": false }),
                format!("op {}", target),
            ),
            "whitelist" => (
                "whitelist.json",
                json!({ "uuid": resolved_uuid, "name": target }),
                format!("whitelist add {}", target),
            ),
            "bannedPlayers" => {
                let r = reason.filter(|s| !s.trim().is_empty()).unwrap_or("Banni par un administrateur");
                (
                    "banned-players.json",
                    json!({
                        "uuid": resolved_uuid,
                        "name": target,
                        "created": chrono::Utc::now().to_rfc3339(),
                        "source": "Server Manager",
                        "expires": "forever",
                        "reason": r,
                    }),
                    format!("ban {} {}", target, r),
                )
            }
            "bannedIps" => {
                let r = reason.filter(|s| !s.trim().is_empty()).unwrap_or("Banni par un administrateur");
                (
                    "banned-ips.json",
                    json!({
                        "ip": target,
                        "created": chrono::Utc::now().to_rfc3339(),
                        "source": "Server Manager",
                        "expires": "forever",
                        "reason": r,
                    }),
                    format!("ban-ip {} {}", target, r),
                )
            }
            _ => return Err(format!("Liste inconnue: {}", list_type)),
        };

        let p = wp.join(file_name);
        let mut arr = Self::read_json_array(&p);
        let key_field = if list_type == "bannedIps" { "ip" } else { "name" };
        arr.retain(|e| {
            !e[key_field]
                .as_str()
                .map(|s| s.eq_ignore_ascii_case(target))
                .unwrap_or(false)
        });
        arr.push(entry);
        fs::write(&p, serde_json::to_string_pretty(&arr).unwrap_or_default())
            .map_err(|e| e.to_string())?;

        let is_running = {
            let g = self.inner.read().await;
            g.status == "RUNNING" && g.active_world.as_deref() == Some(world_id)
        };
        if is_running {
            let _ = self.send_command(&live_cmd, Some(world_id)).await;
            if list_type == "whitelist" {
                let _ = self.send_command("whitelist reload", Some(world_id)).await;
            }
        }

        Ok(json!({ "success": true, "list": list_type, "item": target }))
    }

    pub async fn remove_player(
        &self,
        world_id: &str,
        list_type: &str,
        identifier: &str,
    ) -> Result<Value, String> {
        let wp = self.resolve_world_path(world_id)?;
        let target = identifier.trim();
        let (file_name, key_field, live_cmd) = match list_type {
            "ops" => ("ops.json", "name", format!("deop {}", target)),
            "whitelist" => ("whitelist.json", "name", format!("whitelist remove {}", target)),
            "bannedPlayers" => ("banned-players.json", "name", format!("pardon {}", target)),
            "bannedIps" => ("banned-ips.json", "ip", format!("pardon-ip {}", target)),
            _ => return Err(format!("Liste inconnue: {}", list_type)),
        };

        let p = wp.join(file_name);
        let mut arr = Self::read_json_array(&p);
        arr.retain(|e| {
            !e[key_field]
                .as_str()
                .map(|s| s.eq_ignore_ascii_case(target))
                .unwrap_or(false)
        });
        fs::write(&p, serde_json::to_string_pretty(&arr).unwrap_or_default())
            .map_err(|e| e.to_string())?;

        let is_running = {
            let g = self.inner.read().await;
            g.status == "RUNNING" && g.active_world.as_deref() == Some(world_id)
        };
        if is_running {
            let _ = self.send_command(&live_cmd, Some(world_id)).await;
            if list_type == "whitelist" {
                let _ = self.send_command("whitelist reload", Some(world_id)).await;
            }
        }

        Ok(json!({ "success": true, "list": list_type, "item": target }))
    }

    pub async fn kick_player(&self, world_id: &str, name: &str, reason: Option<&str>) -> Result<Value, String> {
        let r = reason
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("Expulsé par un opérateur");
        self.send_command(&format!("kick {} {}", name.trim(), r), Some(world_id))
            .await?;
        Ok(json!({ "success": true, "name": name.trim(), "reason": r }))
    }

    // ==================== EXPORT / IMPORT / INSPECT ZIP ====================

    pub async fn export_world_zip(&self, world_id: &str, dest_dir: Option<&str>) -> Result<Value, String> {
        let wp = self.resolve_world_path(world_id)?;
        if self.inner.read().await.active_world.as_deref() == Some(world_id) {
            self.trigger_silent_save(world_id).await;
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        let (rt, last) = self.read_world_runtime(&wp);
        let info = json!({
            "worldId": world_id,
            "totalRuntime": rt,
            "lastStartedAt": last,
            "exportedAt": Self::now_ms(),
        });
        let _ = fs::write(wp.join("world_info.json"), serde_json::to_string_pretty(&info).unwrap_or_default());

        let target_dir = dest_dir
            .filter(|s| !s.trim().is_empty())
            .map(config::expand_tilde)
            .unwrap_or_else(|| PathBuf::from(config::get_settings().download_path));
        let _ = fs::create_dir_all(&target_dir);

        let stamp = Local::now().format("%Y-%m-%d_%Hh%M");
        let file_name = format!("{}_sauvegarde_{}.zip", world_id, stamp);
        let zip_path = target_dir.join(&file_name);

        zip_directory(&wp, &zip_path, Some(world_id))?;
        let bytes = fs::metadata(&zip_path).map(|m| m.len()).unwrap_or(0);

        Ok(json!({
            "success": true,
            "filePath": zip_path.to_string_lossy(),
            "fileName": file_name,
            "destDir": target_dir.to_string_lossy(),
            "size": Self::format_bytes(bytes),
            "bytes": bytes,
            "needsBrowserDownload": false,
        }))
    }

    pub async fn export_all_worlds_zip(&self, dest_dir: Option<&str>) -> Result<Value, String> {
        let worlds = self.list_worlds().await;
        let target_dir = dest_dir
            .filter(|s| !s.trim().is_empty())
            .map(config::expand_tilde)
            .unwrap_or_else(|| PathBuf::from(config::get_settings().download_path));
        let _ = fs::create_dir_all(&target_dir);

        let stamp = Local::now().format("%Y-%m-%d_%Hh%M");
        let file_name = format!("Sauvegarde_Tous_Les_Mondes_{}.zip", stamp);
        let zip_path = target_dir.join(&file_name);

        zip_directory(&self.games_dir, &zip_path, None)?;
        let bytes = fs::metadata(&zip_path).map(|m| m.len()).unwrap_or(0);

        Ok(json!({
            "success": true,
            "count": worlds.len(),
            "filePath": zip_path.to_string_lossy(),
            "fileName": file_name,
            "destDir": target_dir.to_string_lossy(),
            "size": Self::format_bytes(bytes),
            "bytes": bytes,
            "needsBrowserDownload": false,
        }))
    }

    pub async fn take_pending_export(&self, token: &str) -> Option<(PathBuf, String)> {
        let mut g = self.inner.write().await;
        let (path, name, ts) = g.pending_exports.remove(token)?;
        if ts.elapsed() > Duration::from_secs(600) {
            return None;
        }
        Some((path, name))
    }

    pub fn inspect_world_zip(&self, source_path: &Path) -> Result<Value, String> {
        if !source_path.exists() {
            return Err("Chemin source introuvable.".to_string());
        }
        let stem = source_path
            .file_stem()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| "monde-importe".to_string());
        let mut mods_count = 0usize;
        let mut launcher = "Vanilla".to_string();
        let mut detected_version: Option<String> = None;
        let mut level_dat_version: Option<String> = None;

        if source_path.is_file() {
            let f = File::open(source_path).map_err(|e| e.to_string())?;
            let mut archive = ZipArchive::new(f).map_err(|e| format!("ZIP invalide: {}", e))?;
            for i in 0..archive.len() {
                if let Ok(mut entry) = archive.by_index(i) {
                    let n = entry.name().to_string();
                    let nl = n.to_lowercase();
                    if (nl.contains("/mods/") || nl.starts_with("mods/")) && nl.ends_with(".jar") {
                        mods_count += 1;
                    }
                    if nl == "version.txt" || nl.ends_with("/version.txt") {
                        let mut s = String::new();
                        if entry.read_to_string(&mut s).is_ok() && !s.trim().is_empty() {
                            detected_version = Some(s.trim().to_string());
                        }
                    } else if (nl == "level.dat" || nl.ends_with("/level.dat")) && level_dat_version.is_none() {
                        let mut buf = Vec::new();
                        if entry.read_to_end(&mut buf).is_ok() {
                            level_dat_version = Self::read_level_dat_version_bytes(&buf);
                        }
                    }
                    if nl.contains("neoforge") {
                        launcher = "NeoForge".into();
                    } else if nl.contains("fabric") && launcher == "Vanilla" {
                        launcher = "Fabric".into();
                    } else if nl.contains("forge") && launcher == "Vanilla" {
                        launcher = "Forge".into();
                    }
                }
            }
        } else {
            for e in WalkDir::new(source_path).max_depth(4).into_iter().flatten() {
                let n = e.file_name().to_string_lossy().to_lowercase();
                if n.ends_with(".jar") && e.path().to_string_lossy().contains("mods") {
                    mods_count += 1;
                }
                if n == "version.txt" {
                    if let Ok(s) = fs::read_to_string(e.path()) {
                        if !s.trim().is_empty() {
                            detected_version = Some(s.trim().to_string());
                        }
                    }
                } else if n == "level.dat" && level_dat_version.is_none() {
                    level_dat_version = Self::read_level_dat_version(e.path());
                }
                if n.contains("neoforge") {
                    launcher = "NeoForge".into();
                } else if n.contains("fabric") && launcher == "Vanilla" {
                    launcher = "Fabric".into();
                } else if n.contains("forge") && launcher == "Vanilla" {
                    launcher = "Forge".into();
                }
            }
        }

        if detected_version.is_none() {
            detected_version = level_dat_version;
        }
        if (detected_version.is_none() || launcher == "Vanilla") && mods_count > 0 {
            if let Ok(analysis) = crate::services::mod_filter::analyze_mods(source_path, None) {
                if detected_version.is_none() && analysis.mc_version_detected {
                    detected_version = Some(analysis.detected_mc_version);
                }
                if launcher == "Vanilla" {
                    launcher = match analysis.detected_loader.as_str() {
                        "neoforge" => "NeoForge".into(),
                        "fabric" => "Fabric".into(),
                        "forge" => "Forge".into(),
                        "quilt" => "Quilt".into(),
                        _ => launcher,
                    };
                }
            }
        }
        let version = detected_version.unwrap_or_else(|| "1.21.1".to_string());

        let wtype = if mods_count > 0 || launcher != "Vanilla" {
            "modded"
        } else {
            "vanilla"
        };

        Ok(json!({
            "success": true,
            "launcher": launcher,
            "version": version,
            "type": wtype,
            "suggestedName": stem,
            "modsCount": mods_count,
        }))
    }

    pub async fn import_world_zip(
        &self,
        source_path: &Path,
        world_name: Option<&str>,
        wtype: &str,
        version: &str,
    ) -> Result<Value, String> {
        if !source_path.exists() {
            return Err("Source d'import introuvable.".to_string());
        }
        let raw_name = world_name
            .filter(|s| !s.trim().is_empty())
            .map(|s| s.to_string())
            .or_else(|| {
                source_path
                    .file_stem()
                    .map(|s| s.to_string_lossy().to_string())
            })
            .unwrap_or_else(|| "monde-importe".to_string());
        let mut clean_id: String = raw_name
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { c } else { '-' })
            .collect::<String>()
            .trim_matches('-')
            .to_string();
        if clean_id.is_empty() {
            clean_id = format!("monde-{}", Self::now_ms() % 10000);
        }
        let mut final_id = clean_id.clone();
        let mut suffix = 2;
        while self.games_dir.join(&final_id).exists() {
            final_id = format!("{}-{}", clean_id, suffix);
            suffix += 1;
        }

        let staging = std::env::temp_dir().join(format!("cubirium_import_{}", Self::now_ms()));
        fs::create_dir_all(&staging).map_err(|e| e.to_string())?;
        if source_path.is_file() {
            extract_zip_to_dir(source_path, &staging)?;
        } else {
            copy_dir_recursive(source_path, &staging)?;
        }

        let _ = fs::remove_dir_all(staging.join("__MACOSX"));
        // Unwrap single root container
        let mut content_root = staging.clone();
        let top_entries: Vec<PathBuf> = fs::read_dir(&staging)
            .map(|rd| {
                rd.flatten()
                    .map(|e| e.path())
                    .filter(|p| {
                        let n = p.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
                        !n.starts_with('.') && n != "__MACOSX"
                    })
                    .collect()
            })
            .unwrap_or_default();
        if top_entries.len() == 1 && top_entries[0].is_dir() {
            content_root = top_entries[0].clone();
        }

        let target_dir = self.games_dir.join(&final_id);
        fs::create_dir_all(&target_dir).map_err(|e| e.to_string())?;

        // Solo Minecraft save (has level.dat directly at root, no server.properties)
        let is_solo_map = content_root.join("level.dat").exists()
            && !content_root.join("server.properties").exists();
        if is_solo_map {
            copy_dir_recursive(&content_root, &target_dir.join("world"))?;
        } else {
            copy_dir_recursive(&content_root, &target_dir)?;
        }
        let _ = fs::remove_dir_all(&staging);

        if !self.can_launch_world(&target_dir) {
            let opts = InstallOptions::default();
            if wtype == "crossplay" {
                let _ = self
                    .installers
                    .install_crossplay_server(&final_id, &target_dir, version, None, &opts, true)
                    .await;
            } else {
                let _ = self
                    .installers
                    .install_vanilla_server(&final_id, version, &target_dir, None, &opts, true)
                    .await;
            }
        } else {
            let _ = fs::write(target_dir.join("eula.txt"), "eula=true\n");
            if !target_dir.join("version.txt").exists() {
                let _ = fs::write(target_dir.join("version.txt"), format!("{}\n", version));
            }
        }

        let (existing_rt, existing_last) = self.read_world_runtime(&target_dir);
        if existing_rt > 0 {
            self.write_world_runtime(&target_dir, existing_rt, existing_last);
        } else {
            let props = self.read_world_properties_map(&target_dir);
            let lvl_name = props
                .get("level-name")
                .map(|s| s.as_str())
                .unwrap_or("world");
            let candidates = [
                target_dir.join(lvl_name).join("level.dat"),
                target_dir.join("world").join("level.dat"),
                target_dir.join("level.dat"),
            ];
            let recovered_secs = candidates
                .iter()
                .map(|p| Self::read_level_dat_runtime_secs(p))
                .find(|&s| s > 0)
                .unwrap_or(0);
            if recovered_secs > 0 {
                self.write_world_runtime(&target_dir, recovered_secs, 0);
            }
        }

        let worlds = self.list_worlds().await;
        self.broadcast("worlds", json!(worlds));
        Ok(json!({ "success": true, "worldId": final_id }))
    }

    // ==================== INTERNAL BACKUPS ====================

    pub fn create_internal_backup(&self, world_id: &str, reason: &str) -> Result<Value, String> {
        let wp = self.resolve_world_path(world_id)?;
        let safe_reason: String = reason
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
            .collect();
        let backup_id = format!("{}_{}", Local::now().format("%Y%m%dT%H%M%S"), safe_reason);
        let world_backup_root = self.internal_backups_dir.join(world_id);
        let dst = world_backup_root.join(&backup_id);
        fs::create_dir_all(&dst).map_err(|e| e.to_string())?;

        copy_dir_filtered(&wp, &dst, &["logs", "crash-reports", "session.lock", "cache"])?;
        let size_bytes = Self::dir_size_bytes(&dst);
        let meta = json!({
            "backupId": backup_id,
            "worldId": world_id,
            "reason": reason,
            "version": self.get_world_version(&wp),
            "createdAt": Self::now_ms(),
            "sizeBytes": size_bytes,
            "sizeFormatted": Self::format_bytes(size_bytes),
        });
        let _ = fs::write(
            dst.join("backup-meta.json"),
            serde_json::to_string_pretty(&meta).unwrap_or_default(),
        );

        // Keep only latest 5 backups per world
        if let Ok(rd) = fs::read_dir(&world_backup_root) {
            let mut dirs: Vec<PathBuf> = rd
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.is_dir())
                .collect();
            dirs.sort();
            while dirs.len() > 5 {
                let oldest = dirs.remove(0);
                let _ = fs::remove_dir_all(oldest);
            }
        }

        Ok(meta)
    }

    pub fn get_latest_internal_backup(&self, world_id: &str) -> Option<Value> {
        let root = self.internal_backups_dir.join(world_id);
        let mut dirs: Vec<PathBuf> = fs::read_dir(&root)
            .ok()?
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_dir())
            .collect();
        dirs.sort();
        let latest = dirs.last()?;
        let raw = fs::read_to_string(latest.join("backup-meta.json")).ok()?;
        serde_json::from_str(&raw).ok()
    }

    pub async fn restore_internal_backup(
        &self,
        world_id: &str,
        backup_id: Option<&str>,
    ) -> Result<Value, String> {
        let wp = self.resolve_world_path(world_id)?;
        if self.inner.read().await.active_world.as_deref() == Some(world_id) {
            let _ = self.stop_world(false, None).await;
        }
        let root = self.internal_backups_dir.join(world_id);
        let chosen_id = match backup_id.filter(|s| !s.trim().is_empty()) {
            Some(id) => id.trim().to_string(),
            None => self
                .get_latest_internal_backup(world_id)
                .and_then(|v| v["backupId"].as_str().map(|s| s.to_string()))
                .ok_or_else(|| "Aucune sauvegarde interne trouvée.".to_string())?,
        };
        if chosen_id == "."
            || chosen_id == ".."
            || chosen_id.contains('/')
            || chosen_id.contains('\\')
            || chosen_id.contains(':')
            || chosen_id.contains("..")
            || chosen_id.contains('\0')
        {
            return Err("Identifiant de sauvegarde invalide.".to_string());
        }
        let src = root.join(&chosen_id);
        if !src.exists() {
            return Err("Sauvegarde introuvable.".to_string());
        }

        if let Ok(rd) = fs::read_dir(&wp) {
            for e in rd.flatten() {
                let n = e.file_name().to_string_lossy().to_string();
                if n == "logs" {
                    continue;
                }
                let p = e.path();
                if p.is_dir() {
                    let _ = fs::remove_dir_all(&p);
                } else {
                    let _ = fs::remove_file(&p);
                }
            }
        }
        copy_dir_filtered(&src, &wp, &["backup-meta.json", "session.lock"])?;
        self.inner.write().await.world_health.remove(world_id);
        let worlds = self.list_worlds().await;
        self.broadcast("worlds", json!(worlds));
        Ok(json!({ "success": true, "worldId": world_id, "backupId": chosen_id }))
    }

    // ==================== REPAIR & MIGRATION ====================

    pub async fn repair_world(&self, world_id: &str) -> Result<Value, String> {
        let wp = self.resolve_world_path(world_id)?;
        if self.inner.read().await.active_world.as_deref() == Some(world_id) {
            let _ = self.stop_world(true, None).await;
        }

        let mut fixes: Vec<String> = Vec::new();
        let mut report: Vec<String> = Vec::new();

        // 1. Pre-repair safety backup
        if let Ok(meta) = self.create_internal_backup(world_id, "pre-repair") {
            let bid = meta["backupId"].as_str().unwrap_or("");
            fixes.push(format!("Sauvegarde de sécurité créée ({})", bid));
        }

        // 2. Remove session.lock & 0-byte corrupted files
        Self::remove_session_locks(&wp);
        Self::deduplicate_launch_scripts(&wp);
        fixes.push("Verrous session.lock nettoyés".to_string());

        let mut purged_zero = 0usize;
        for e in WalkDir::new(&wp).max_depth(5).into_iter().flatten() {
            if e.file_type().is_file() && e.metadata().map(|m| m.len() == 0).unwrap_or(false) {
                if let Some(ext) = e.path().extension().and_then(|s| s.to_str()) {
                    if matches!(ext, "mca" | "dat" | "tmp" | "lock") && fs::remove_file(e.path()).is_ok() {
                        purged_zero += 1;
                    }
                }
            }
        }
        if purged_zero > 0 {
            fixes.push(format!("{} fichier(s) vide(s) corrompu(s) supprimé(s)", purged_zero));
        }

        // 3. Recover level.dat from level.dat_old if broken
        let props = self.read_world_properties_map(&wp);
        let raw_level_name = props.get("level-name").cloned().unwrap_or_else(|| "world".into());
        let level_name = if raw_level_name.is_empty()
            || raw_level_name == "."
            || raw_level_name == ".."
            || raw_level_name.contains('/')
            || raw_level_name.contains('\\')
            || raw_level_name.contains(':')
            || raw_level_name.contains("..")
            || raw_level_name.contains('\0')
        {
            return Err("Nom de niveau (level-name) invalide dans server.properties.".to_string());
        } else {
            raw_level_name
        };
        let data_dir = wp.join(&level_name);
        let level_dat = data_dir.join("level.dat");
        let level_old = data_dir.join("level.dat_old");
        let level_broken = !level_dat.exists() || fs::metadata(&level_dat).map(|m| m.len() < 16).unwrap_or(true);
        if level_broken && level_old.exists() {
            let _ = fs::copy(&level_old, &level_dat);
            fixes.push("level.dat restauré depuis level.dat_old".to_string());
        }

        // 4. Patch server.properties & EULA & corrupt JSONs
        let _ = fs::write(wp.join("eula.txt"), "eula=true\n");
        Self::patch_property(&wp, "max-tick-time", "-1");
        Self::patch_property(&wp, "sync-chunk-writes", "false");
        Self::patch_property(&wp, "allow-flight", "true");
        fixes.push("eula.txt et server.properties normalisés".to_string());

        for jf in ["ops.json", "whitelist.json", "banned-players.json", "banned-ips.json", "usercache.json"] {
            let jp = wp.join(jf);
            if jp.exists() {
                let valid = fs::read_to_string(&jp)
                    .ok()
                    .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                    .is_some();
                if !valid {
                    let _ = fs::write(&jp, "[]\n");
                    fixes.push(format!("{} corrompu réinitialisé", jf));
                }
            }
        }

        // 4b. Isoler les mods client responsables d'un crash récent (crash-reports / latest.log)
        let mut suspected_mod: Option<String> = None;
        let crash_isolated = Self::isolate_crashing_client_mods(&wp);
        if !crash_isolated.is_empty() {
            suspected_mod = crash_isolated.first().cloned();
            fixes.push(format!(
                "Mod(s) client fautif(s) isolé(s) depuis le rapport de crash : {}",
                crash_isolated.join(", ")
            ));
        }

        // 4c. Isoler d'éventuels mods purement client/rendu restés dans mods/ (évite les crashs LWJGL au démarrage)
        let mods_dir = wp.join("mods");
        if mods_dir.is_dir() {
            let client_only_dir = wp.join(".cubirium-client-only-mods");
            let mut moved_client_mods = 0usize;
            if let Ok(rd) = fs::read_dir(&mods_dir) {
                for e in rd.flatten() {
                    let p = e.path();
                    if p.is_file()
                        && p.extension()
                            .map(|x| x.eq_ignore_ascii_case("jar"))
                            .unwrap_or(false)
                    {
                        let info = crate::services::mod_filter::inspect_jar(&p, false);
                        if info.is_client_only {
                            let _ = fs::create_dir_all(&client_only_dir);
                            let dst = client_only_dir.join(e.file_name());
                            if fs::rename(&p, &dst).is_ok() {
                                moved_client_mods += 1;
                            }
                        }
                    }
                }
            }
            if moved_client_mods > 0 {
                fixes.push(format!(
                    "{} mod(s) client incompatible(s) isolé(s) pour le jeu client",
                    moved_client_mods
                ));
            }
        }

        // 5. Ensure launch binary exists
        let version = self.get_world_version(&wp);
        if !self.can_launch_world(&wp) {
            let _ = self
                .installers
                .install_vanilla_server(world_id, &version, &wp, None, &InstallOptions::default(), true)
                .await;
            fixes.push(format!("server.jar Vanilla {} réinstallé", version));
        }

        // 6. Archive crash reports
        let crash_dir = wp.join("crash-reports");
        if let Ok(rd) = fs::read_dir(&crash_dir) {
            for e in rd.flatten() {
                let p = e.path();
                if p.extension().map(|x| x == "txt").unwrap_or(false) {
                    let renamed = p.with_extension("txt.repaired");
                    let _ = fs::rename(&p, &renamed);
                }
            }
        }

        self.inner.write().await.world_health.remove(world_id);
        self.broadcast(
            "world_health_changed",
            json!({ "worldId": world_id, "health": { "status": "healthy" } }),
        );
        report.extend(fixes.clone());

        Ok(json!({
            "success": true,
            "corrupted": false,
            "diagnosis": "Diagnostic et réparation terminés.",
            "suspectedMod": suspected_mod,
            "fixes": fixes,
            "message": "Le monde a été réparé et est prêt à redémarrer.",
            "report": report,
        }))
    }

    /// Limite les redémarrages d'auto-guérison à 5 tentatives par fenêtre de 3 minutes pour éviter toute boucle infinie.
    fn try_consume_auto_heal_budget(world_id: &str) -> bool {
        static BUDGET: once_cell::sync::Lazy<std::sync::Mutex<HashMap<String, (Instant, u8)>>> =
            once_cell::sync::Lazy::new(|| std::sync::Mutex::new(HashMap::new()));
        let Ok(mut map) = BUDGET.lock() else {
            return false;
        };
        let now = Instant::now();
        let entry = map.entry(world_id.to_string()).or_insert((now, 0));
        if now.duration_since(entry.0) > Duration::from_secs(180) {
            *entry = (now, 0);
        }
        if entry.1 >= 5 {
            return false;
        }
        entry.1 += 1;
        true
    }

    /// Analyse les rapports de crash FML/NeoForge/Forge/Fabric (`crash-reports/*.txt` et `logs/latest.log`)
    /// pour détecter les mods client-only ayant planté sur serveur dédié (`DEDICATED_SERVER`, `RuntimeDistCleaner`,
    /// `org/lwjgl`, `net/minecraft/client`) et les déplacer vers `.cubirium-client-only-mods/`.
    fn isolate_crashing_client_mods(world_path: &Path) -> Vec<String> {
        let mods_dir = world_path.join("mods");
        if !mods_dir.is_dir() {
            return Vec::new();
        }
        let client_only_dir = world_path.join(".cubirium-client-only-mods");
        let mut texts: Vec<(Option<PathBuf>, String)> = Vec::new();

        // 1. Rapports de crash récents (.txt non archivés)
        let crash_dir = world_path.join("crash-reports");
        if let Ok(rd) = fs::read_dir(&crash_dir) {
            let mut files: Vec<PathBuf> = rd
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.extension().map(|x| x == "txt").unwrap_or(false))
                .collect();
            files.sort_by_key(|p| {
                fs::metadata(p)
                    .and_then(|m| m.modified())
                    .ok()
            });
            if let Some(latest_crash) = files.into_iter().rev().next() {
                if let Ok(txt) = fs::read_to_string(&latest_crash) {
                    texts.push((Some(latest_crash), txt));
                }
            }
        }

        // 2. logs/latest.log en complément
        let latest_log = world_path.join("logs").join("latest.log");
        if let Ok(txt) = fs::read_to_string(&latest_log) {
            texts.push((None, txt));
        }

        static MOD_FILE_RE: once_cell::sync::Lazy<Regex> = once_cell::sync::Lazy::new(|| {
            Regex::new(r"(?i)Mod file:\s*[^\r\n]*?[/\\]mods[/\\]([^\r\n/\\]+\.jar)").unwrap()
        });

        let mut candidate_jars: Vec<String> = Vec::new();
        let mut crash_files_to_archive: Vec<PathBuf> = Vec::new();

        for (src_path, txt) in &texts {
            // Découper par bloc "-- Mod loading issue for:" (format officiel Forge / NeoForge)
            // afin de n'isoler QUE les mods dont la propre section de crash indique un crash client/dist.
            let mut matched_in_file = false;
            for section in txt.split("-- Mod loading issue for:").skip(1) {
                let end = section.find("\n-- ").unwrap_or(section.len());
                let block = &section[..end];
                let is_client_dist_crash = block.contains("DEDICATED_SERVER")
                    || block.contains("RuntimeDistCleaner")
                    || block.contains("org/lwjgl/")
                    || block.contains("org.lwjgl.")
                    || block.contains("net/minecraft/client/")
                    || block.contains("net.minecraft.client.");
                if !is_client_dist_crash {
                    continue;
                }
                if let Some(cap) = MOD_FILE_RE.captures(block) {
                    if let Some(m) = cap.get(1) {
                        let jar = m.as_str().trim().to_string();
                        if !candidate_jars.contains(&jar) {
                            candidate_jars.push(jar);
                        }
                        matched_in_file = true;
                    }
                }
            }
            if matched_in_file {
                if let Some(p) = src_path {
                    crash_files_to_archive.push(p.clone());
                }
            }
        }

        let mut moved = Vec::new();
        for jar in candidate_jars {
            let src = mods_dir.join(&jar);
            if src.is_file() {
                let _ = fs::create_dir_all(&client_only_dir);
                let dst = client_only_dir.join(&jar);
                if fs::rename(&src, &dst).is_ok() {
                    moved.push(jar);
                }
            }
        }

        if !moved.is_empty() {
            for p in crash_files_to_archive {
                let renamed = p.with_extension("txt.repaired");
                let _ = fs::rename(&p, &renamed);
            }
        }

        moved
    }

    pub async fn get_migration_status(&self, world_id: &str) -> Value {
        self.inner
            .read()
            .await
            .migration_status
            .get(world_id)
            .cloned()
            .unwrap_or_else(|| json!({ "status": "IDLE", "progress": 0, "message": "" }))
    }

    pub async fn migrate_world_version(
        self: &Arc<Self>,
        world_id: String,
        target_version: String,
        create_backup: bool,
    ) {
        // Réinitialiser immédiatement le statut de migration avant le spawn pour éviter tout poll d'un ancien statut DONE/ERROR
        {
            self.inner.write().await.migration_status.insert(
                world_id.clone(),
                json!({
                    "status": "RUNNING",
                    "progress": 2,
                    "message": "Préparation de la migration...",
                    "worldId": world_id,
                    "targetVersion": target_version,
                    "hasBackup": false,
                }),
            );
        }

        let mc = Arc::clone(self);
        tokio::spawn(async move {
            let set_status = |status: &str, progress: u32, msg: &str, has_backup: bool| {
                let inner = Arc::clone(&mc.inner);
                let wid = world_id.clone();
                let tv = target_version.clone();
                let s = status.to_string();
                let m = msg.to_string();
                async move {
                    inner.write().await.migration_status.insert(
                        wid.clone(),
                        json!({
                            "status": s,
                            "progress": progress,
                            "message": m,
                            "worldId": wid,
                            "targetVersion": tv,
                            "hasBackup": has_backup,
                        }),
                    );
                }
            };

            set_status("RUNNING", 5, "Arrêt du serveur...", false).await;
            if mc.inner.read().await.active_world.as_deref() == Some(world_id.as_str()) {
                let _ = mc.stop_world(false, None).await;
            }

            let wp = match mc.resolve_world_path(&world_id) {
                Ok(p) => p,
                Err(e) => {
                    set_status("ERROR", 0, &e, false).await;
                    return;
                }
            };

            let mut has_backup = false;
            if create_backup {
                set_status("RUNNING", 15, "Sauvegarde de sécurité avant migration...", false).await;
                if mc.create_internal_backup(&world_id, "upgrade").is_ok() {
                    has_backup = true;
                }
            }

            set_status("RUNNING", 30, &format!("Vérification Java pour {}...", target_version), has_backup).await;
            let wtype = mc.get_world_type(&wp);
            let req_java = compute_required_java(&target_version);
            let java_info = match mc.ensure_java_ready(req_java, wtype == "Moddé").await {
                Ok(j) => j,
                Err(e) => {
                    set_status("ERROR", 30, &e, has_backup).await;
                    return;
                }
            };

            set_status("RUNNING", 50, &format!("Installation de {}...", target_version), has_backup).await;
            let opts = InstallOptions::default();
            let mut detected_loader = String::new();
            let res = if wtype == "Crossplay" {
                mc.installers
                    .install_crossplay_server(&world_id, &wp, &target_version, None, &opts, true)
                    .await
            } else if wtype == "Moddé" {
                let loader = fs::read_to_string(wp.join("loader.txt"))
                    .ok()
                    .and_then(|s| s.split_whitespace().next().map(|l| l.to_lowercase()))
                    .or_else(|| {
                        Self::detect_loader_and_version_from_libraries(&wp)
                            .0
                            .and_then(|s| s.split_whitespace().next().map(|l| l.to_lowercase()))
                    })
                    .unwrap_or_else(|| "fabric".to_string());
                detected_loader = loader.clone();
                // Nettoyer les anciens args Forge/NeoForge pour éviter que le démarrage relance l'ancienne version
                if loader == "forge" {
                    let _ = fs::remove_dir_all(wp.join("libraries/net/minecraftforge/forge"));
                } else if loader == "neoforge" {
                    let _ = fs::remove_dir_all(wp.join("libraries/net/neoforged/neoforge"));
                }
                if let Ok(entries) = fs::read_dir(&wp) {
                    for e in entries.flatten() {
                        let name = e.file_name().to_string_lossy().to_string();
                        if name.starts_with("forge-") && name.ends_with("-shim.jar") {
                            let _ = fs::remove_file(e.path());
                        }
                    }
                }
                mc.installers
                    .install_modloader_server(&target_version, &loader, None, &java_info.exec_file, &wp, None)
                    .await
            } else {
                mc.installers
                    .install_vanilla_server(&world_id, &target_version, &wp, None, &opts, true)
                    .await
            };

            match res {
                Ok(install_val) => {
                    if let Err(e) = fs::write(wp.join("version.txt"), format!("{}\n", target_version)) {
                        set_status("ERROR", 0, &format!("Impossible d'écrire version.txt: {}", e), has_backup).await;
                        return;
                    }
                    if wtype == "Moddé" && !detected_loader.is_empty() {
                        if let Some(lv) = install_val["loaderVersion"].as_str().filter(|s| !s.trim().is_empty()) {
                            let _ = fs::write(wp.join("loader.txt"), format!("{} {}\n", detected_loader, lv.trim()));
                        } else {
                            let _ = fs::write(wp.join("loader.txt"), format!("{}\n", detected_loader));
                        }
                    }
                    let worlds = mc.list_worlds().await;
                    mc.broadcast("worlds", json!(worlds));
                    set_status("DONE", 100, &format!("Migration vers {} terminée.", target_version), has_backup).await;
                }
                Err(e) => {
                    set_status("ERROR", 0, &e, has_backup).await;
                }
            }
        });
    }

    pub fn get_command_suggestions(&self, query: &str) -> Vec<Value> {
        let q = query.trim().trim_start_matches('/').to_lowercase();
        let catalog = [
            ("list", "Afficher les joueurs connectés"),
            ("say <message>", "Envoyer un message global dans le chat"),
            ("tp <joueur> <cible>", "Téléporter un joueur"),
            ("gamemode <mode> <joueur>", "Changer le mode de jeu (survival, creative, adventure, spectator)"),
            ("time set <day|night|noon>", "Changer l'heure du monde"),
            ("weather <clear|rain|thunder>", "Changer la météo"),
            ("difficulty <peaceful|easy|normal|hard>", "Changer la difficulté"),
            ("give <joueur> <item> [qté]", "Donner un objet à un joueur"),
            ("op <joueur>", "Donner les droits d'opérateur"),
            ("deop <joueur>", "Retirer les droits d'opérateur"),
            ("whitelist add <joueur>", "Ajouter un joueur à la liste blanche"),
            ("ban <joueur> [raison]", "Bannir un joueur"),
            ("pardon <joueur>", "Débannir un joueur"),
            ("kick <joueur> [raison]", "Expulser un joueur"),
            ("save-all", "Sauvegarder immédiatement le monde"),
            ("seed", "Afficher la graine (seed) du monde"),
            ("gamerule <règle> <valeur>", "Modifier une règle du jeu"),
            ("locate structure <id>", "Localiser une structure"),
            ("stop", "Arrêter proprement le serveur"),
        ];
        catalog
            .iter()
            .filter(|(cmd, desc)| {
                q.is_empty()
                    || cmd.to_lowercase().contains(&q)
                    || desc.to_lowercase().contains(&q)
            })
            .take(5)
            .map(|(cmd, desc)| json!({ "cmd": cmd, "desc": desc }))
            .collect()
    }

    pub async fn compact_world(&self, world_id: &str) -> Result<Value, String> {
        let world_path = self.resolve_world_path(world_id)?;
        {
            let g = self.inner.read().await;
            if g.active_world.as_deref() == Some(world_id) && g.status != "STOPPED" {
                return Err("Arrêtez d'abord ce monde avant de le compacter.".to_string());
            }
        }
        if world_path.join(".cubirium-compacted.json").exists() {
            return Err("Ce monde est déjà compacté.".to_string());
        }

        let wtype = self.get_world_type(&world_path);
        let version = self.get_world_version(&world_path);
        let launcher_ver = fs::read_to_string(world_path.join("loader.txt"))
            .map(|s| s.trim().to_string())
            .unwrap_or_else(|_| wtype.clone());
        let mods_count = fs::read_dir(world_path.join("mods"))
            .map(|rd| {
                rd.flatten()
                    .filter(|e| {
                        e.path()
                            .extension()
                            .map(|x| x.eq_ignore_ascii_case("jar"))
                            .unwrap_or(false)
                    })
                    .count()
            })
            .unwrap_or(0);
        let (runtime, last_started_at) = self.read_world_runtime(&world_path);
        let original_bytes = Self::dir_size_bytes(&world_path);

        let wp = world_path.clone();
        let sse = self.sse_tx.clone();
        let wid = world_id.to_string();
        let total_bytes = original_bytes.max(1);
        let _ = sse.send(json!({
            "type": "compact_progress",
            "data": {
                "worldId": wid,
                "percent": 2,
                "etaSeconds": null,
                "status": "Préparation du compactage Zstandard...",
            }
        }));

        let compacted_bytes = tokio::task::spawn_blocking(move || -> Result<u64, String> {
            let tmp_archive = wp.join(".cubirium-archive.tar.zst.tmp");
            let final_archive = wp.join(".cubirium-archive.tar.zst");
            let _ = fs::remove_file(&tmp_archive);

            let out_file = File::create(&tmp_archive)
                .map_err(|e| format!("Impossible de créer l'archive compactée: {}", e))?;
            // Zstandard niveau 9 + long-distance matching + multithreading : excellent ratio sans blocage prolongé du tampon
            let mut encoder = zstd::stream::write::Encoder::new(out_file, 9)
                .map_err(|e| format!("Erreur initialisation Zstandard: {}", e))?;
            let threads = std::thread::available_parallelism()
                .map(|n| n.get().min(8) as u32)
                .unwrap_or(4);
            let _ = encoder.multithread(threads);
            let _ = encoder.long_distance_matching(true);

            let started = std::time::Instant::now();
            let mut last_emit = std::time::Instant::now();
            let mut processed_bytes: u64 = 0;

            {
                let mut tar = tar::Builder::new(&mut encoder);
                tar.follow_symlinks(false);
                for entry in WalkDir::new(&wp).into_iter().filter_map(|e| e.ok()) {
                    let p = entry.path();
                    if p == wp {
                        continue;
                    }
                    let Ok(rel) = p.strip_prefix(&wp) else {
                        continue;
                    };
                    let name_str = rel.to_string_lossy();
                    if name_str.starts_with(".cubirium-archive.tar.zst")
                        || name_str == ".cubirium-compacted.json"
                    {
                        continue;
                    }
                    if p.is_file() {
                        let fsz = fs::metadata(p).map(|m| m.len()).unwrap_or(0);
                        tar.append_path_with_name(p, rel)
                            .map_err(|e| format!("Erreur archivage {}: {}", name_str, e))?;
                        processed_bytes = processed_bytes.saturating_add(fsz);
                        if last_emit.elapsed().as_millis() >= 150 {
                            last_emit = std::time::Instant::now();
                            let ratio = (processed_bytes as f64 / total_bytes as f64).min(0.92);
                            let pct = ((ratio * 90.0).round() as u32).clamp(2, 92);
                            let elapsed = started.elapsed().as_secs_f64();
                            let eta_secs = if processed_bytes > 0 && elapsed > 0.3 {
                                let rem_bytes = total_bytes.saturating_sub(processed_bytes) as f64;
                                let speed = processed_bytes as f64 / elapsed;
                                Some(((rem_bytes / speed) + 0.8).ceil() as u64)
                            } else {
                                None
                            };
                            let _ = sse.send(json!({
                                "type": "compact_progress",
                                "data": {
                                    "worldId": wid,
                                    "percent": pct,
                                    "etaSeconds": eta_secs,
                                    "status": "Compression Zstandard en cours...",
                                }
                            }));
                        }
                    } else if p.is_dir() {
                        let _ = tar.append_dir(rel, p);
                    }
                }
                tar.finish()
                    .map_err(|e| format!("Erreur finalisation tar: {}", e))?;
            }
            let _ = sse.send(json!({
                "type": "compact_progress",
                "data": {
                    "worldId": wid,
                    "percent": 95,
                    "etaSeconds": 1,
                    "status": "Finalisation et nettoyage des fichiers...",
                }
            }));
            let out_f = encoder
                .finish()
                .map_err(|e| format!("Erreur finalisation Zstandard: {}", e))?;
            let _ = out_f.sync_all();
            drop(out_f);

            // Finaliser le renommage atomique de l'archive AVANT de supprimer les fichiers décompressés
            fs::rename(&tmp_archive, &final_archive)
                .map_err(|e| format!("Erreur renommage archive: {}", e))?;

            if let Ok(entries) = fs::read_dir(&wp) {
                for entry in entries.flatten() {
                    let p = entry.path();
                    let fname = entry.file_name().to_string_lossy().to_string();
                    if fname == ".cubirium-archive.tar.zst" {
                        continue;
                    }
                    if p.is_dir() {
                        let _ = fs::remove_dir_all(&p);
                    } else {
                        let _ = fs::remove_file(&p);
                    }
                }
            }
            let _ = sse.send(json!({
                "type": "compact_progress",
                "data": {
                    "worldId": wid,
                    "percent": 100,
                    "etaSeconds": 0,
                    "status": "Compactage terminé",
                }
            }));
            let sz = fs::metadata(&final_archive).map(|m| m.len()).unwrap_or(0);
            Ok(sz)
        })
        .await
        .map_err(|e| e.to_string())??;

        let meta = json!({
            "type": wtype,
            "version": version,
            "launcherVersion": launcher_ver,
            "modsCount": mods_count,
            "runtime": runtime,
            "lastStartedAt": last_started_at,
            "originalBytes": original_bytes,
            "compactedBytes": compacted_bytes,
            "compactedAt": Self::now_ms(),
        });
        fs::write(
            world_path.join(".cubirium-compacted.json"),
            serde_json::to_string_pretty(&meta).unwrap_or_else(|_| "{}".to_string()),
        )
        .map_err(|e| e.to_string())?;

        let saved_pct = if original_bytes > 0 && original_bytes > compacted_bytes {
            (((original_bytes - compacted_bytes) as f64 / original_bytes as f64) * 100.0).round() as u64
        } else {
            0
        };

        Ok(json!({
            "success": true,
            "worldId": world_id,
            "originalSize": Self::format_bytes(original_bytes),
            "compactedSize": Self::format_bytes(compacted_bytes),
            "savedPercent": saved_pct,
        }))
    }

    pub async fn uncompact_world(&self, world_id: &str) -> Result<Value, String> {
        let world_path = self.resolve_world_path(world_id)?;
        let archive_path = world_path.join(".cubirium-archive.tar.zst");
        if !archive_path.exists() {
            return Err("Archive compactée introuvable pour ce monde.".to_string());
        }

        let wp = world_path.clone();
        tokio::task::spawn_blocking(move || -> Result<(), String> {
            let archive_path = wp.join(".cubirium-archive.tar.zst");
            let file = File::open(&archive_path)
                .map_err(|e| format!("Impossible d'ouvrir l'archive compactée: {}", e))?;
            let decoder = zstd::stream::read::Decoder::new(file)
                .map_err(|e| format!("Archive Zstandard invalide: {}", e))?;
            let mut tar = tar::Archive::new(decoder);

            for entry_res in tar.entries().map_err(|e| e.to_string())? {
                let mut entry = entry_res.map_err(|e| e.to_string())?;
                let rel = entry
                    .path()
                    .map_err(|e| e.to_string())?
                    .into_owned();
                // Sécurité anti path-traversal
                if rel.is_absolute()
                    || rel
                        .components()
                        .any(|c| matches!(c, std::path::Component::ParentDir))
                {
                    continue;
                }
                let out_path = wp.join(&rel);
                if let Some(parent) = out_path.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                entry
                    .unpack(&out_path)
                    .map_err(|e| format!("Erreur extraction {}: {}", rel.display(), e))?;
            }

            let _ = fs::remove_file(&archive_path);
            let _ = fs::remove_file(wp.join(".cubirium-compacted.json"));
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())??;

        Ok(json!({
            "success": true,
            "worldId": world_id,
        }))
    }
}

// ==================== FILESYSTEM & ARCHIVE HELPERS ====================

pub fn copy_dir_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    copy_dir_filtered(src, dst, &[])
}

pub fn copy_dir_filtered(src: &Path, dst: &Path, skip_names: &[&str]) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    let entries = fs::read_dir(src).map_err(|e| e.to_string())?;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if skip_names.iter().any(|s| *s == name) {
            continue;
        }
        let sp = entry.path();
        let dp = dst.join(&name);
        if sp.is_dir() {
            copy_dir_filtered(&sp, &dp, skip_names)?;
        } else if sp.is_file() {
            let _ = fs::copy(&sp, &dp);
        }
    }
    Ok(())
}

pub fn zip_directory(src_dir: &Path, zip_path: &Path, root_prefix: Option<&str>) -> Result<(), String> {
    let file = File::create(zip_path).map_err(|e| e.to_string())?;
    let mut zip = ZipWriter::new(file);
    let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);

    for entry in WalkDir::new(src_dir).into_iter().flatten() {
        let path = entry.path();
        let Ok(rel) = path.strip_prefix(src_dir) else {
            continue;
        };
        if rel.as_os_str().is_empty() {
            continue;
        }
        let name = rel.to_string_lossy().replace('\\', "/");
        if name.ends_with("session.lock") {
            continue;
        }
        let zip_name = match root_prefix {
            Some(pref) => format!("{}/{}", pref, name),
            None => name,
        };
        if path.is_dir() {
            let _ = zip.add_directory(format!("{}/", zip_name), opts);
        } else if path.is_file() {
            if zip.start_file(zip_name, opts).is_ok() {
                if let Ok(mut f) = File::open(path) {
                    let _ = std::io::copy(&mut f, &mut zip);
                }
            }
        }
    }
    zip.finish().map_err(|e| e.to_string())?;
    Ok(())
}

pub fn extract_zip_to_dir(zip_path: &Path, dest: &Path) -> Result<(), String> {
    let file = File::open(zip_path).map_err(|e| e.to_string())?;
    let mut archive = ZipArchive::new(file).map_err(|e| format!("Archive ZIP invalide: {}", e))?;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
        let Some(enclosed) = entry.enclosed_name().map(|p| p.to_path_buf()) else {
            continue;
        };
        let out_path = dest.join(enclosed);
        if entry.is_dir() {
            let _ = fs::create_dir_all(&out_path);
        } else {
            if let Some(parent) = out_path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let mut out_f = File::create(&out_path).map_err(|e| e.to_string())?;
            std::io::copy(&mut entry, &mut out_f).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub fn extract_targz_to_dir(archive_path: &Path, dest: &Path) -> Result<(), String> {
    let file = File::open(archive_path).map_err(|e| e.to_string())?;
    let dec = flate2::read::GzDecoder::new(file);
    let mut archive = tar::Archive::new(dec);
    archive.unpack(dest).map_err(|e| e.to_string())?;
    Ok(())
}
