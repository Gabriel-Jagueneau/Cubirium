use crate::services::config::{self, resolve_base_data_dir};
use futures_util::StreamExt;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use tokio::sync::RwLock;

pub type ProgressFn = Arc<dyn Fn(u32, String) + Send + Sync>;

const OFFICIAL_FALLBACK_URLS: &[(&str, &str)] = &[
    ("26.3", "https://piston-data.mojang.com/v1/objects/33680f5f2ac32864d6d7cf5e56a705fdb3e05f4c/server.jar"),
    ("1.21.1", "https://piston-data.mojang.com/v1/objects/450698d1863ab5180c13350526025e1dd24cb3e0/server.jar"),
    ("1.21", "https://piston-data.mojang.com/v1/objects/e6252194605ec0793b5aeef0ef01a8b1be4b06b3/server.jar"),
    ("1.20.6", "https://piston-data.mojang.com/v1/objects/145ff0858209bcfc164859ba735d4199aafa1eea/server.jar"),
    ("1.20.4", "https://piston-data.mojang.com/v1/objects/8dd1a28015f51b1803213892b50b7b4fc76e594d/server.jar"),
    ("1.20.2", "https://piston-data.mojang.com/v1/objects/5b868151bd42b4045553d70ded784e92a14b0f8d/server.jar"),
    ("1.20.1", "https://piston-data.mojang.com/v1/objects/84194a5cce759e5d665deeab2421e10e85f1663b/server.jar"),
    ("1.19.4", "https://piston-data.mojang.com/v1/objects/8f3112a10497510d647223b7b9148d423b497a5b/server.jar"),
    ("1.18.2", "https://piston-data.mojang.com/v1/objects/c8f83c5655308435b3d30b96e1f92c0b83cc59cf/server.jar"),
    ("1.16.5", "https://piston-data.mojang.com/v1/objects/1b557e7b033b583cd9f66746b7a9ab1ec1673ced/server.jar"),
    ("1.12.2", "https://piston-data.mojang.com/v1/objects/886945bfb2b978778c3a0288fd7fab09d315b25f/server.jar"),
    ("1.8.9", "https://launcher.mojang.com/v1/objects/b58b2ceb36e01bcd8dbf49c8fb66c55a9f0676cd/server.jar"),
    ("1.7.10", "https://launcher.mojang.com/v1/objects/952438ac4e01b4d115c5fc38f891710c4941df29/server.jar"),
];

pub fn compute_required_java(version_id: &str) -> u32 {
    let v = version_id.trim();
    if v.starts_with("25.") || v.starts_with("26.") || v.starts_with("27.")
        || v.starts_with("25w") || v.starts_with("26w") || v.starts_with("27w")
    {
        return 25;
    }
    if v.starts_with("24w") {
        return 21;
    }
    if v.starts_with("21w") || v.starts_with("22w") || v.starts_with("23w") {
        return 17;
    }
    if let Some(rest) = v.strip_prefix("1.") {
        let parts: Vec<u32> = rest
            .split(|c: char| !c.is_ascii_digit())
            .filter(|s| !s.is_empty())
            .filter_map(|s| s.parse().ok())
            .collect();
        let minor = parts.first().copied().unwrap_or(0);
        let patch = parts.get(1).copied().unwrap_or(0);
        if minor >= 21 || (minor == 20 && patch >= 5) {
            return 21;
        }
        if minor >= 17 {
            return 17;
        }
        if minor > 0 {
            return 8;
        }
    }
    21
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VanillaVersionItem {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub group: String,
    pub release_time: String,
    pub url: Option<String>,
    pub required_java: u32,
    pub is_latest: bool,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModloaderVersionItem {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub stable: bool,
    pub is_snapshot: bool,
    pub loader: String,
    pub loader_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recommended: Option<bool>,
    pub label: String,
}

#[derive(Debug, Clone)]
pub struct InstallOptions {
    pub seed: String,
    pub offline: bool,
    pub gamemode: Option<String>,
    pub difficulty: Option<String>,
    pub generate_structures: bool,
    pub bonus_chest: bool,
}

impl Default for InstallOptions {
    fn default() -> Self {
        Self {
            seed: String::new(),
            offline: false,
            gamemode: None,
            difficulty: None,
            generate_structures: true,
            bonus_chest: false,
        }
    }
}

pub struct InstallerService {
    http: reqwest::Client,
    modloader_cache: RwLock<HashMap<String, (Instant, Vec<ModloaderVersionItem>)>>,
    fabric_installer_cache: RwLock<Option<(Instant, String)>>,
    cache_root: PathBuf,
}

impl InstallerService {
    pub fn new() -> Self {
        let http = reqwest::Client::builder()
            .user_agent(concat!("Cubirium/", env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(60))
            .build()
            .unwrap_or_default();
        let cache_root = resolve_base_data_dir().join("cache");
        let _ = fs::create_dir_all(&cache_root);
        Self {
            http,
            modloader_cache: RwLock::new(HashMap::new()),
            fabric_installer_cache: RwLock::new(None),
            cache_root,
        }
    }

    pub fn cache_root(&self) -> &Path {
        &self.cache_root
    }

    pub async fn download_file(
        &self,
        url: &str,
        dest: &Path,
        on_pct: Option<Box<dyn Fn(u32) + Send + Sync>>,
    ) -> Result<u64, String> {
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        let resp = self
            .http
            .get(url)
            .send()
            .await
            .map_err(|e| format!("Erreur téléchargement {}: {}", url, e))?;
        if !resp.status().is_success() {
            return Err(format!("HTTP {} pour {}", resp.status(), url));
        }
        let total = resp.content_length().unwrap_or(0);
        let tmp_dest = dest.with_extension("part");
        let mut file = tokio::fs::File::create(&tmp_dest)
            .await
            .map_err(|e| format!("Erreur création {}: {}", tmp_dest.display(), e))?;
        let mut downloaded: u64 = 0;
        let mut stream = resp.bytes_stream();
        let mut last_pct = 999u32;

        while let Some(chunk) = stream.next().await {
            let data = match chunk {
                Ok(d) => d,
                Err(e) => {
                    let _ = tokio::fs::remove_file(&tmp_dest).await;
                    return Err(format!("Erreur flux réseau: {}", e));
                }
            };
            if let Err(e) = file.write_all(&data).await {
                let _ = tokio::fs::remove_file(&tmp_dest).await;
                return Err(format!("Erreur écriture disque: {}", e));
            }
            downloaded += data.len() as u64;
            if total > 0 {
                let pct = ((downloaded * 100) / total).min(100) as u32;
                if pct != last_pct {
                    last_pct = pct;
                    if let Some(cb) = &on_pct {
                        cb(pct);
                    }
                }
            }
        }
        file.flush().await.map_err(|e| {
            let _ = std::fs::remove_file(&tmp_dest);
            e.to_string()
        })?;
        drop(file);
        tokio::fs::rename(&tmp_dest, dest).await.map_err(|e| {
            let _ = std::fs::remove_file(&tmp_dest);
            format!("Erreur finalisation {}: {}", dest.display(), e)
        })?;
        Ok(downloaded)
    }

    fn version_group(id: &str, kind: &str) -> String {
        if kind != "release" {
            return "Snapshots & Pré-versions".to_string();
        }
        let parts: Vec<&str> = id.split('.').collect();
        if let Some(first) = parts.first() {
            if *first == "1" {
                if let Some(minor) = parts.get(1) {
                    return format!("Minecraft 1.{}.x", minor);
                }
            } else if first.chars().all(|c| c.is_ascii_digit()) {
                return format!("Minecraft {}.x", first);
            }
        }
        "Autres versions".to_string()
    }

    pub async fn get_vanilla_versions(&self) -> Vec<VanillaVersionItem> {
        if let Ok(resp) = self
            .http
            .get("https://piston-meta.mojang.com/mc/game/version_manifest_v2.json")
            .timeout(Duration::from_secs(12))
            .send()
            .await
        {
            if let Ok(manifest) = resp.json::<Value>().await {
                let latest_release = manifest["latest"]["release"].as_str().unwrap_or("");
                let latest_snapshot = manifest["latest"]["snapshot"].as_str().unwrap_or("");
                if let Some(arr) = manifest["versions"].as_array() {
                    let mut releases = Vec::new();
                    let mut snapshots = Vec::new();
                    for v in arr {
                        let id = v["id"].as_str().unwrap_or("").to_string();
                        let kind = v["type"].as_str().unwrap_or("").to_string();
                        let release_time = v["releaseTime"].as_str().unwrap_or("").to_string();
                        let url = v["url"].as_str().map(|s| s.to_string());
                        if id.is_empty() {
                            continue;
                        }
                        let req_java = compute_required_java(&id);
                        if kind == "release" {
                            let is_latest = id == latest_release;
                            let group = Self::version_group(&id, "release");
                            let label = if is_latest {
                                format!("{} (Dernière version — Java {})", id, req_java)
                            } else {
                                format!("{} (Java {})", id, req_java)
                            };
                            releases.push(VanillaVersionItem {
                                id: id.clone(),
                                kind,
                                group,
                                release_time,
                                url,
                                required_java: req_java,
                                is_latest,
                                label,
                            });
                            if id == "1.2.5" {
                                break;
                            }
                        } else if kind == "snapshot" && snapshots.len() < 30 {
                            let is_lat_snap = id == latest_snapshot;
                            let label = if is_lat_snap {
                                format!("{} (Dernier snapshot — Java {})", id, req_java)
                            } else {
                                format!("{} (Snapshot — Java {})", id, req_java)
                            };
                            snapshots.push(VanillaVersionItem {
                                id,
                                kind,
                                group: "Snapshots & Pré-versions".to_string(),
                                release_time,
                                url,
                                required_java: req_java,
                                is_latest: false,
                                label,
                            });
                        }
                    }

                    if !releases.is_empty() {
                        let top_group = releases[0].group.clone();
                        let mut out = Vec::with_capacity(releases.len() + snapshots.len());
                        let mut rest = Vec::new();
                        for r in releases {
                            if r.group == top_group {
                                out.push(r);
                            } else {
                                rest.push(r);
                            }
                        }
                        out.extend(snapshots);
                        out.extend(rest);
                        return out;
                    }
                }
            }
        }

        // Offline fallback
        OFFICIAL_FALLBACK_URLS
            .iter()
            .enumerate()
            .map(|(i, (id, _))| {
                let req = compute_required_java(id);
                VanillaVersionItem {
                    id: (*id).to_string(),
                    kind: "release".to_string(),
                    group: Self::version_group(id, "release"),
                    release_time: "Officiel".to_string(),
                    url: None,
                    required_java: req,
                    is_latest: i == 0,
                    label: if i == 0 {
                        format!("{} (Dernière version — Java {})", id, req)
                    } else {
                        format!("{} (Java {})", id, req)
                    },
                }
            })
            .collect()
    }

    pub fn write_standard_server_files(
        target_dir: &Path,
        version: &str,
        motd_prefix: &str,
        options: &InstallOptions,
        preserve_existing_props: bool,
    ) -> Result<(), String> {
        fs::create_dir_all(target_dir).map_err(|e| e.to_string())?;
        fs::write(target_dir.join("eula.txt"), "eula=true\n").map_err(|e| e.to_string())?;
        fs::write(target_dir.join("version.txt"), format!("{}\n", version))
            .map_err(|e| e.to_string())?;

        let props_path = target_dir.join("server.properties");
        if !preserve_existing_props || !props_path.exists() {
            let cfg = config::get_settings();
            let online_mode = if options.offline { "false" } else { "true" };
            let sanitize_prop = |s: &str| -> String {
                s.replace(['\r', '\n', '\0'], " ").trim().to_string()
            };
            let eff_difficulty = sanitize_prop(
                options
                    .difficulty
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| matches!(*s, "peaceful" | "easy" | "normal" | "hard"))
                    .unwrap_or(&cfg.default_difficulty),
            );
            let eff_gamemode = sanitize_prop(
                options
                    .gamemode
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| matches!(*s, "survival" | "creative" | "adventure" | "spectator"))
                    .unwrap_or(&cfg.default_gamemode),
            );
            let safe_seed = sanitize_prop(&options.seed);
            let gen_structures = if options.generate_structures { "true" } else { "false" };
            let motd_raw = if motd_prefix.contains(version) {
                motd_prefix.to_string()
            } else {
                format!("{} {}", motd_prefix, version)
            };
            let motd_line = sanitize_prop(&motd_raw);
            let props = format!(
                "server-port=25565\n\
                 motd={}\n\
                 max-players=20\n\
                 online-mode={}\n\
                 level-seed={}\n\
                 generate-structures={}\n\
                 enforce-secure-profile=false\n\
                 difficulty={}\n\
                 gamemode={}\n\
                 view-distance={}\n\
                 simulation-distance={}\n\
                 pvp=true\n\
                 sync-chunk-writes=false\n\
                 allow-flight=true\n\
                 network-compression-threshold=512\n\
                 white-list=false\n\
                 broadcast-console-to-ops=false\n",
                motd_line,
                online_mode,
                safe_seed,
                gen_structures,
                eff_difficulty,
                eff_gamemode,
                cfg.default_view_distance,
                cfg.default_simulation_distance
            );
            fs::write(&props_path, props).map_err(|e| e.to_string())?;
            if options.bonus_chest {
                let _ = fs::write(target_dir.join(".bonus-chest"), "1");
            }
        }

        let req_java = compute_required_java(version);
        let mem_flags = if req_java <= 8 {
            "-Xms2G -Xmx4G -XX:+UseG1GC"
        } else {
            "-Xms3G -Xmx6G -XX:+UseG1GC"
        };

        let run_sh = format!(
            "#!/usr/bin/env bash\n\
             set -e\n\
             cd \"$(dirname \"$0\")\"\n\
             JAVA_CMD=\"${{JAVA_EXEC:-${{JAVA_BIN:-java}}}}\"\n\
             exec \"$JAVA_CMD\" {} -jar server.jar nogui \"$@\"\n",
            mem_flags
        );
        let run_sh_path = target_dir.join("run.sh");
        fs::write(&run_sh_path, run_sh).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&run_sh_path, fs::Permissions::from_mode(0o755));
        }

        let run_bat = format!(
            "@echo off\r\n\
             cd /d \"%~dp0\"\r\n\
             if defined JAVA_EXEC (\r\n\
               \"%JAVA_EXEC%\" {} -jar server.jar nogui %*\r\n\
             ) else (\r\n\
               java {} -jar server.jar nogui %*\r\n\
             )\r\n",
            mem_flags, mem_flags
        );
        fs::write(target_dir.join("run.bat"), run_bat).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub async fn install_vanilla_server(
        &self,
        world_name: &str,
        version: &str,
        target_dir: &Path,
        on_progress: Option<ProgressFn>,
        options: &InstallOptions,
        preserve_props: bool,
    ) -> Result<Value, String> {
        let emit = |pct: u32, msg: &str| {
            if let Some(cb) = &on_progress {
                cb(pct, msg.to_string());
            }
        };

        fs::create_dir_all(target_dir).map_err(|e| e.to_string())?;
        let jar_cache_dir = self.cache_root.join("server-jars");
        let _ = fs::create_dir_all(&jar_cache_dir);
        let cached_jar = jar_cache_dir.join(format!("server-{}.jar", version));
        let dest_jar = target_dir.join("server.jar");

        let cache_ok = fs::metadata(&cached_jar)
            .map(|m| m.len() > 300_000)
            .unwrap_or(false);

        if cache_ok {
            emit(40, &format!("Copie du serveur Vanilla {} depuis le cache...", version));
            fs::copy(&cached_jar, &dest_jar).map_err(|e| e.to_string())?;
        } else {
            emit(10, &format!("Résolution du téléchargement Vanilla {}...", version));
            let mut download_url = OFFICIAL_FALLBACK_URLS
                .iter()
                .find(|(id, _)| *id == version)
                .map(|(_, u)| (*u).to_string());

            if download_url.is_none() {
                let versions = self.get_vanilla_versions().await;
                if let Some(found) = versions.into_iter().find(|v| v.id == version) {
                    if let Some(meta_url) = found.url {
                        if let Ok(resp) = self.http.get(&meta_url).send().await {
                            if let Ok(meta) = resp.json::<Value>().await {
                                download_url = meta["downloads"]["server"]["url"]
                                    .as_str()
                                    .map(|s| s.to_string());
                            }
                        }
                    }
                }
            }

            let url = download_url.ok_or_else(|| {
                format!("URL officielle introuvable pour Minecraft {}", version)
            })?;

            let cb_clone = on_progress.clone();
            let ver_s = version.to_string();
            let size = self
                .download_file(
                    &url,
                    &dest_jar,
                    Some(Box::new(move |pct| {
                        if let Some(cb) = &cb_clone {
                            let scaled = 10 + ((pct as f64) * 0.7).round() as u32;
                            cb(scaled, format!("Téléchargement Vanilla {} ({}%)...", ver_s, pct));
                        }
                    })),
                )
                .await?;

            if size > 300_000 {
                let _ = fs::copy(&dest_jar, &cached_jar);
            }
        }

        emit(85, "Configuration EULA & server.properties...");
        Self::write_standard_server_files(target_dir, version, "Cubirium Vanilla", options, preserve_props)?;
        let _ = fs::write(target_dir.join("type.txt"), "vanilla\n");
        emit(100, "Serveur Vanilla installé avec succès !");

        Ok(json!({
            "worldName": world_name,
            "version": version,
            "path": target_dir.to_string_lossy(),
            "jar": dest_jar.to_string_lossy(),
        }))
    }

    pub async fn install_crossplay_server(
        &self,
        clean_id: &str,
        target_dir: &Path,
        version: &str,
        on_progress: Option<ProgressFn>,
        options: &InstallOptions,
        preserve_props: bool,
    ) -> Result<Value, String> {
        let effective_ver = if version.trim().is_empty() { "1.21.1" } else { version.trim() };
        let emit = |pct: u32, msg: &str| {
            if let Some(cb) = &on_progress {
                cb(pct, msg.to_string());
            }
        };

        fs::create_dir_all(target_dir.join("plugins")).map_err(|e| e.to_string())?;
        let _ = fs::write(target_dir.join("type.txt"), "crossplay\n");
        emit(10, &format!("Préparation serveur Crossplay {}...", effective_ver));

        // 1. PaperMC server.jar
        let paper_cache_dir = self.cache_root.join("paper-jars");
        let _ = fs::create_dir_all(&paper_cache_dir);
        let paper_cache = paper_cache_dir.join(format!("paper-{}.jar", effective_ver));
        let dest_jar = target_dir.join("server.jar");

        let mut paper_ok = false;
        if fs::metadata(&paper_cache).map(|m| m.len() > 15_000_000).unwrap_or(false) {
            emit(30, &format!("Copie de Paper {} depuis le cache...", effective_ver));
            if fs::copy(&paper_cache, &dest_jar).is_ok() {
                paper_ok = true;
            }
        }

        if !paper_ok {
            let meta_url = format!("https://api.papermc.io/v2/projects/paper/versions/{}", effective_ver);
            if let Ok(resp) = self.http.get(&meta_url).send().await {
                if resp.status().is_success() {
                    if let Ok(meta) = resp.json::<Value>().await {
                        if let Some(latest_build) = meta["builds"]
                            .as_array()
                            .and_then(|arr| arr.last())
                            .and_then(|v| v.as_u64())
                        {
                            let jar_url = format!(
                                "https://api.papermc.io/v2/projects/paper/versions/{}/builds/{}/downloads/paper-{}-{}.jar",
                                effective_ver, latest_build, effective_ver, latest_build
                            );
                            let cb_c = on_progress.clone();
                            let ver_s = effective_ver.to_string();
                            if let Ok(sz) = self
                                .download_file(
                                    &jar_url,
                                    &dest_jar,
                                    Some(Box::new(move |pct| {
                                        if let Some(cb) = &cb_c {
                                            let scaled = 15 + ((pct as f64) * 0.35).round() as u32;
                                            cb(scaled, format!("Téléchargement Paper {} ({}%)...", ver_s, pct));
                                        }
                                    })),
                                )
                                .await
                            {
                                if sz > 1_000_000 {
                                    let _ = fs::copy(&dest_jar, &paper_cache);
                                    paper_ok = true;
                                }
                            }
                        }
                    }
                }
            }
        }

        if !paper_ok {
            emit(35, "Paper indisponible, repli sur Vanilla...");
            let cb_c = on_progress.clone();
            let sub_cb: Option<ProgressFn> = cb_c.map(|cb| {
                Arc::new(move |pct: u32, msg: String| {
                    cb(((pct as f64) * 0.5).round() as u32, msg);
                }) as ProgressFn
            });
            self.install_vanilla_server(clean_id, effective_ver, target_dir, sub_cb, options, preserve_props)
                .await?;
            let _ = fs::write(target_dir.join("type.txt"), "crossplay\n");
        }

        // 2. Geyser-Spigot & Floodgate plugins
        let plugin_cache = self.cache_root.join("plugins");
        let _ = fs::create_dir_all(&plugin_cache);

        let geyser_cache = plugin_cache.join("Geyser-Spigot.jar");
        let geyser_dest = target_dir.join("plugins").join("Geyser-Spigot.jar");
        if fs::metadata(&geyser_cache).map(|m| m.len() > 5_000_000).unwrap_or(false) {
            emit(55, "Installation de GeyserMC (cache)...");
            let _ = fs::copy(&geyser_cache, &geyser_dest);
        } else {
            emit(52, "Téléchargement de GeyserMC...");
            let cb_c = on_progress.clone();
            if let Ok(sz) = self
                .download_file(
                    "https://download.geysermc.org/v2/projects/geyser/versions/latest/builds/latest/downloads/spigot",
                    &geyser_dest,
                    Some(Box::new(move |pct| {
                        if let Some(cb) = &cb_c {
                            cb(50 + ((pct as f64) * 0.2).round() as u32, format!("Téléchargement GeyserMC ({}%)...", pct));
                        }
                    })),
                )
                .await
            {
                if sz > 1_000_000 {
                    let _ = fs::copy(&geyser_dest, &geyser_cache);
                }
            }
        }

        let fg_cache = plugin_cache.join("floodgate-spigot.jar");
        let fg_dest = target_dir.join("plugins").join("floodgate-spigot.jar");
        if fs::metadata(&fg_cache).map(|m| m.len() > 100_000).unwrap_or(false) {
            emit(75, "Installation de Floodgate (cache)...");
            let _ = fs::copy(&fg_cache, &fg_dest);
        } else {
            emit(72, "Téléchargement de Floodgate...");
            let cb_c = on_progress.clone();
            if let Ok(sz) = self
                .download_file(
                    "https://download.geysermc.org/v2/projects/floodgate/versions/latest/builds/latest/downloads/spigot",
                    &fg_dest,
                    Some(Box::new(move |pct| {
                        if let Some(cb) = &cb_c {
                            cb(72 + ((pct as f64) * 0.15).round() as u32, format!("Téléchargement Floodgate ({}%)...", pct));
                        }
                    })),
                )
                .await
            {
                if sz > 100_000 {
                    let _ = fs::copy(&fg_dest, &fg_cache);
                }
            }
        }

        emit(88, "Configuration Crossplay & scripts...");
        Self::write_standard_server_files(target_dir, effective_ver, "Cubirium Crossplay", options, preserve_props)?;
        emit(100, "Serveur Crossplay prêt !");

        Ok(json!({
            "worldName": clean_id,
            "version": effective_ver,
            "type": "Crossplay",
            "path": target_dir.to_string_lossy(),
            "jar": dest_jar.to_string_lossy(),
        }))
    }

    fn compare_mc_versions_desc(a: &str, b: &str) -> std::cmp::Ordering {
        let parse = |s: &str| -> Vec<u32> {
            s.split('.')
                .map(|p| {
                    p.chars()
                        .take_while(|c| c.is_ascii_digit())
                        .collect::<String>()
                        .parse::<u32>()
                        .unwrap_or(0)
                })
                .collect()
        };
        let va = parse(a);
        let vb = parse(b);
        let max_len = va.len().max(vb.len());
        for i in 0..max_len {
            let xa = va.get(i).copied().unwrap_or(0);
            let xb = vb.get(i).copied().unwrap_or(0);
            if xa != xb {
                return xb.cmp(&xa);
            }
        }
        b.cmp(a)
    }

    pub async fn get_modloader_versions(&self, loader: &str) -> Result<Vec<ModloaderVersionItem>, String> {
        let clean_loader = loader.trim().to_lowercase();
        let key = if clean_loader.is_empty() {
            "fabric".to_string()
        } else {
            clean_loader
        };

        {
            let cache = self.modloader_cache.read().await;
            if let Some((ts, list)) = cache.get(&key) {
                if ts.elapsed() < Duration::from_secs(600) {
                    return Ok(list.clone());
                }
            }
        }

        let items = match key.as_str() {
            "forge" => self.fetch_forge_versions().await?,
            "neoforge" => self.fetch_neoforge_versions().await?,
            "quilt" => self.fetch_quilt_versions().await?,
            _ => self.fetch_fabric_versions().await?,
        };

        self.modloader_cache
            .write()
            .await
            .insert(key, (Instant::now(), items.clone()));
        Ok(items)
    }

    async fn fetch_forge_versions(&self) -> Result<Vec<ModloaderVersionItem>, String> {
        let data: Value = self
            .http
            .get("https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json")
            .send()
            .await
            .map_err(|e| format!("Forge API indisponible: {}", e))?
            .json()
            .await
            .map_err(|e| format!("JSON Forge invalide: {}", e))?;

        let promos = data["promos"]
            .as_object()
            .ok_or_else(|| "Manifest Forge vide".to_string())?;
        let valid_re = Regex::new(r"^(?:1\.\d+|2[5-9]\.\d+)").unwrap();
        let mut by_mc: HashMap<String, (String, bool)> = HashMap::new();

        for (k, v) in promos {
            let Some(ver_str) = v.as_str() else { continue };
            let (mc, is_rec) = if let Some(m) = k.strip_suffix("-recommended") {
                (m, true)
            } else if let Some(m) = k.strip_suffix("-latest") {
                (m, false)
            } else {
                continue;
            };
            if mc.contains("_pre") || !valid_re.is_match(mc) {
                continue;
            }
            let entry = by_mc.entry(mc.to_string()).or_insert_with(|| (ver_str.to_string(), is_rec));
            if is_rec && !entry.1 {
                *entry = (ver_str.to_string(), true);
            }
        }

        let mut list: Vec<ModloaderVersionItem> = by_mc
            .into_iter()
            .map(|(mc, (fv, rec))| ModloaderVersionItem {
                label: format!("Minecraft {} — Forge {}", mc, fv),
                id: mc,
                kind: "release".to_string(),
                stable: true,
                is_snapshot: false,
                loader: "forge".to_string(),
                loader_version: fv,
                recommended: Some(rec),
            })
            .collect();
        list.sort_by(|a, b| Self::compare_mc_versions_desc(&a.id, &b.id));
        Ok(list)
    }

    async fn fetch_neoforge_versions(&self) -> Result<Vec<ModloaderVersionItem>, String> {
        let xml = self
            .http
            .get("https://maven.neoforged.net/releases/net/neoforged/neoforge/maven-metadata.xml")
            .send()
            .await
            .map_err(|e| format!("NeoForge Maven indisponible: {}", e))?
            .text()
            .await
            .map_err(|e| e.to_string())?;

        let ver_re = Regex::new(r"<version>([^<]+)</version>").unwrap();
        let mut by_mc: HashMap<String, (String, u8, u64)> = HashMap::new();

        for cap in ver_re.captures_iter(&xml) {
            let neo = cap[1].trim();
            let parts: Vec<&str> = neo.split('.').collect();
            if parts.len() < 3 {
                continue;
            }
            let Ok(maj) = parts[0].parse::<u32>() else { continue };
            let Ok(min) = parts[1].parse::<u32>() else { continue };
            let mc = if maj >= 25 {
                format!("{}.{}", maj, min)
            } else if min == 0 {
                format!("1.{}", maj)
            } else {
                format!("1.{}.{}", maj, min)
            };
            let build_num: u64 = parts[2]
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect::<String>()
                .parse()
                .unwrap_or(0);
            let stability: u8 = if neo.contains("alpha") {
                1
            } else if neo.contains("beta") {
                2
            } else if neo.contains("rc") {
                3
            } else {
                4
            };
            let entry = by_mc.entry(mc).or_insert_with(|| (neo.to_string(), stability, build_num));
            if (stability, build_num) > (entry.1, entry.2) {
                *entry = (neo.to_string(), stability, build_num);
            }
        }

        let mut list: Vec<ModloaderVersionItem> = by_mc
            .into_iter()
            .map(|(mc, (neo, _, _))| ModloaderVersionItem {
                label: format!("Minecraft {} — NeoForge {}", mc, neo),
                id: mc,
                kind: "release".to_string(),
                stable: true,
                is_snapshot: false,
                loader: "neoforge".to_string(),
                loader_version: neo,
                recommended: None,
            })
            .collect();
        list.sort_by(|a, b| Self::compare_mc_versions_desc(&a.id, &b.id));
        Ok(list)
    }

    async fn fetch_fabric_versions(&self) -> Result<Vec<ModloaderVersionItem>, String> {
        let games: Value = self
            .http
            .get("https://meta.fabricmc.net/v2/versions/game")
            .send()
            .await
            .map_err(|e| format!("Fabric API indisponible: {}", e))?
            .json()
            .await
            .map_err(|e| e.to_string())?;
        let latest_loader = match self
            .http
            .get("https://meta.fabricmc.net/v2/versions/loader")
            .send()
            .await
        {
            Ok(r) => r
                .json::<Value>()
                .await
                .ok()
                .and_then(|v| {
                    v.as_array().and_then(|arr| {
                        arr.iter()
                            .find(|x| x["stable"].as_bool() == Some(true))
                            .or_else(|| arr.first())
                            .and_then(|x| x["version"].as_str().map(|s| s.to_string()))
                    })
                })
                .unwrap_or_else(|| "0.16.10".to_string()),
            Err(_) => "0.16.10".to_string(),
        };

        let mut out = Vec::new();
        let mut snaps = 0usize;
        if let Some(arr) = games.as_array() {
            for g in arr {
                let id = g["version"].as_str().unwrap_or("").to_string();
                let stable = g["stable"].as_bool().unwrap_or(false);
                if id.is_empty() {
                    continue;
                }
                if !stable {
                    if snaps >= 20 {
                        continue;
                    }
                    snaps += 1;
                }
                out.push(ModloaderVersionItem {
                    label: format!("Minecraft {} — Fabric {}", id, latest_loader),
                    id,
                    kind: if stable { "release" } else { "snapshot" }.to_string(),
                    stable,
                    is_snapshot: !stable,
                    loader: "fabric".to_string(),
                    loader_version: latest_loader.clone(),
                    recommended: None,
                });
            }
        }
        Ok(out)
    }

    async fn fetch_quilt_versions(&self) -> Result<Vec<ModloaderVersionItem>, String> {
        let games: Value = self
            .http
            .get("https://meta.quiltmc.org/v3/versions/game")
            .send()
            .await
            .map_err(|e| format!("Quilt API indisponible: {}", e))?
            .json()
            .await
            .map_err(|e| e.to_string())?;
        let latest_loader = match self
            .http
            .get("https://meta.quiltmc.org/v3/versions/loader")
            .send()
            .await
        {
            Ok(r) => r
                .json::<Value>()
                .await
                .ok()
                .and_then(|v| {
                    v.as_array()
                        .and_then(|arr| arr.first())
                        .and_then(|x| x["version"].as_str().map(|s| s.to_string()))
                })
                .unwrap_or_else(|| "0.28.1".to_string()),
            Err(_) => "0.28.1".to_string(),
        };

        let mut out = Vec::new();
        let mut snaps = 0usize;
        if let Some(arr) = games.as_array() {
            for g in arr {
                let id = g["version"].as_str().unwrap_or("").to_string();
                let stable = g["stable"].as_bool().unwrap_or(false);
                if id.is_empty() {
                    continue;
                }
                if !stable {
                    if snaps >= 15 {
                        continue;
                    }
                    snaps += 1;
                }
                out.push(ModloaderVersionItem {
                    label: format!("Minecraft {} — Quilt {}", id, latest_loader),
                    id,
                    kind: if stable { "release" } else { "snapshot" }.to_string(),
                    stable,
                    is_snapshot: !stable,
                    loader: "quilt".to_string(),
                    loader_version: latest_loader.clone(),
                    recommended: None,
                });
            }
        }
        Ok(out)
    }

    async fn get_fabric_installer_version(&self) -> String {
        {
            let guard = self.fabric_installer_cache.read().await;
            if let Some((ts, v)) = &*guard {
                if ts.elapsed() < Duration::from_secs(3600) {
                    return v.clone();
                }
            }
        }
        let ver = match self
            .http
            .get("https://meta.fabricmc.net/v2/versions/installer")
            .send()
            .await
        {
            Ok(r) => r
                .json::<Value>()
                .await
                .ok()
                .and_then(|v| {
                    v.as_array().and_then(|arr| {
                        arr.iter()
                            .find(|x| x["stable"].as_bool() == Some(true))
                            .or_else(|| arr.first())
                            .and_then(|x| x["version"].as_str().map(|s| s.to_string()))
                    })
                })
                .unwrap_or_else(|| "1.1.2".to_string()),
            Err(_) => "1.1.2".to_string(),
        };
        *self.fabric_installer_cache.write().await = Some((Instant::now(), ver.clone()));
        ver
    }

    async fn run_java_installer(
        java_exec: &str,
        args: &[&str],
        cwd: &Path,
        timeout_secs: u64,
    ) -> Result<(), String> {
        let mut cmd = tokio::process::Command::new(java_exec);
        cmd.args(args).current_dir(cwd).kill_on_drop(true);
        #[cfg(target_os = "windows")]
        {
            cmd.creation_flags(0x08000000);
        }
        let output = tokio::time::timeout(Duration::from_secs(timeout_secs), cmd.output())
            .await
            .map_err(|_| format!("Timeout installateur Java ({}s)", timeout_secs))?
            .map_err(|e| format!("Impossible d'exécuter Java ({}): {}", java_exec, e))?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let stdout = String::from_utf8_lossy(&output.stdout);
            return Err(format!(
                "Échec installateur ({}): {} {}",
                output.status,
                stderr.chars().take(400).collect::<String>(),
                stdout.chars().take(200).collect::<String>()
            ));
        }
        Ok(())
    }

    pub async fn install_modloader_server(
        &self,
        mc_version: &str,
        loader: &str,
        loader_version: Option<&str>,
        java_exec: &str,
        target_dir: &Path,
        on_progress: Option<ProgressFn>,
    ) -> Result<Value, String> {
        let emit = |pct: u32, msg: &str| {
            if let Some(cb) = &on_progress {
                cb(pct, msg.to_string());
            }
        };
        fs::create_dir_all(target_dir).map_err(|e| e.to_string())?;
        let clean_loader = loader.trim().to_lowercase();

        match clean_loader.as_str() {
            "neoforge" => {
                emit(35, "Résolution version NeoForge...");
                let neo_ver = match loader_version.filter(|s| !s.trim().is_empty()) {
                    Some(v) => v.trim().to_string(),
                    None => {
                        let list = self.get_modloader_versions("neoforge").await?;
                        list.into_iter()
                            .find(|x| x.id == mc_version)
                            .map(|x| x.loader_version)
                            .ok_or_else(|| format!("Aucune version NeoForge pour {}", mc_version))?
                    }
                };
                let url = format!(
                    "https://maven.neoforged.net/releases/net/neoforged/neoforge/{}/neoforge-{}-installer.jar",
                    neo_ver, neo_ver
                );
                let inst_path = target_dir.join("neoforge-installer.jar");
                emit(40, &format!("Téléchargement NeoForge {}...", neo_ver));
                let cb_c = on_progress.clone();
                self.download_file(
                    &url,
                    &inst_path,
                    Some(Box::new(move |pct| {
                        if let Some(cb) = &cb_c {
                            cb(40 + ((pct as f64) * 0.25).round() as u32, format!("Téléchargement NeoForge ({}%)...", pct));
                        }
                    })),
                )
                .await?;
                emit(68, "Exécution de l'installateur NeoForge...");
                Self::run_java_installer(
                    java_exec,
                    &["-jar", "neoforge-installer.jar", "--installServer", "."],
                    target_dir,
                    300,
                )
                .await?;
                let _ = fs::remove_file(&inst_path);
                let _ = fs::remove_file(target_dir.join("neoforge-installer.jar.log"));
                emit(90, "NeoForge installé !");
                Ok(json!({
                    "loader": "neoforge",
                    "mcVersion": mc_version,
                    "loaderVersion": neo_ver,
                    "neoVersion": neo_ver,
                    "serverJarPath": target_dir.join("server.jar").to_string_lossy(),
                    "launchJar": Value::Null,
                    "hasNeoRunSh": target_dir.join("run.sh").exists(),
                }))
            }
            "forge" => {
                emit(35, "Résolution version Forge...");
                let forge_ver = match loader_version.filter(|s| !s.trim().is_empty()) {
                    Some(v) => v.trim().to_string(),
                    None => {
                        let list = self.get_modloader_versions("forge").await?;
                        list.into_iter()
                            .find(|x| x.id == mc_version)
                            .map(|x| x.loader_version)
                            .ok_or_else(|| format!("Aucune version Forge pour {}", mc_version))?
                    }
                };
                let full_ver = if forge_ver.starts_with(&format!("{}-", mc_version)) {
                    forge_ver.clone()
                } else {
                    format!("{}-{}", mc_version, forge_ver)
                };
                let url = format!(
                    "https://maven.minecraftforge.net/net/minecraftforge/forge/{}/forge-{}-installer.jar",
                    full_ver, full_ver
                );
                let inst_path = target_dir.join("forge-installer.jar");
                emit(40, &format!("Téléchargement Forge {}...", full_ver));
                let cb_c = on_progress.clone();
                self.download_file(
                    &url,
                    &inst_path,
                    Some(Box::new(move |pct| {
                        if let Some(cb) = &cb_c {
                            cb(40 + ((pct as f64) * 0.25).round() as u32, format!("Téléchargement Forge ({}%)...", pct));
                        }
                    })),
                )
                .await?;
                emit(68, "Exécution de l'installateur Forge...");
                Self::run_java_installer(
                    java_exec,
                    &["-jar", "forge-installer.jar", "--installServer", "."],
                    target_dir,
                    300,
                )
                .await?;
                let _ = fs::remove_file(&inst_path);
                let _ = fs::remove_file(target_dir.join("forge-installer.jar.log"));

                // Find shim or legacy forge jar
                let mut launch_jar: Option<String> = None;
                if let Ok(entries) = fs::read_dir(target_dir) {
                    for entry in entries.flatten() {
                        let name = entry.file_name().to_string_lossy().to_string();
                        if name.starts_with("forge-") && name.ends_with("-shim.jar") {
                            launch_jar = Some(name);
                            break;
                        }
                        if name.starts_with("forge-")
                            && name.ends_with(".jar")
                            && !name.contains("installer")
                            && launch_jar.is_none()
                        {
                            launch_jar = Some(name);
                        }
                    }
                }
                if let Some(ref lj) = launch_jar {
                    if !lj.ends_with("-shim.jar") && !target_dir.join("server.jar").exists() {
                        let _ = fs::copy(target_dir.join(lj), target_dir.join("server.jar"));
                    }
                }
                emit(90, "Forge installé !");
                Ok(json!({
                    "loader": "forge",
                    "mcVersion": mc_version,
                    "loaderVersion": forge_ver,
                    "forgeVersion": forge_ver,
                    "fullVersion": full_ver,
                    "serverJarPath": target_dir.join("server.jar").to_string_lossy(),
                    "launchJar": launch_jar,
                    "hasRunSh": target_dir.join("run.sh").exists(),
                }))
            }
            "quilt" => {
                emit(30, "Résolution version Quilt...");
                let resolved_loader = match loader_version.filter(|s| !s.trim().is_empty()) {
                    Some(v) => v.trim().to_string(),
                    None => {
                        let list = self.get_modloader_versions("quilt").await?;
                        list.first()
                            .map(|x| x.loader_version.clone())
                            .unwrap_or_else(|| "0.28.1".to_string())
                    }
                };
                let inst_path = target_dir.join("quilt-installer.jar");
                emit(40, "Téléchargement installateur Quilt...");
                self.download_file(
                    "https://quiltmc.org/api/v1/download-latest-installer/java-universal",
                    &inst_path,
                    None,
                )
                .await?;
                emit(68, "Installation serveur Quilt...");
                Self::run_java_installer(
                    java_exec,
                    &[
                        "-jar",
                        "quilt-installer.jar",
                        "install",
                        "server",
                        mc_version,
                        &resolved_loader,
                        "--download-server",
                        "--install-dir=.",
                    ],
                    target_dir,
                    240,
                )
                .await?;
                let _ = fs::remove_file(&inst_path);
                let launch_jar = if target_dir.join("quilt-server-launch.jar").exists() {
                    "quilt-server-launch.jar"
                } else {
                    "server.jar"
                };
                emit(90, "Quilt installé !");
                Ok(json!({
                    "loader": "quilt",
                    "mcVersion": mc_version,
                    "loaderVersion": resolved_loader,
                    "serverJarPath": target_dir.join(launch_jar).to_string_lossy(),
                    "launchJar": launch_jar,
                }))
            }
            _ => {
                // Fabric
                emit(30, "Résolution version Fabric...");
                let resolved_loader = match loader_version.filter(|s| !s.trim().is_empty()) {
                    Some(v) => v.trim().to_string(),
                    None => {
                        let url = format!(
                            "https://meta.fabricmc.net/v2/versions/loader/{}",
                            percent_encoding::utf8_percent_encode(mc_version, percent_encoding::NON_ALPHANUMERIC)
                        );
                        match self.http.get(&url).send().await {
                            Ok(r) => r
                                .json::<Value>()
                                .await
                                .ok()
                                .and_then(|v| {
                                    v.as_array()
                                        .and_then(|arr| arr.first())
                                        .and_then(|x| x["loader"]["version"].as_str().map(|s| s.to_string()))
                                })
                                .unwrap_or_else(|| "0.16.10".to_string()),
                            Err(_) => "0.16.10".to_string(),
                        }
                    }
                };
                let inst_ver = self.get_fabric_installer_version().await;
                let jar_url = format!(
                    "https://meta.fabricmc.net/v2/versions/loader/{}/{}/{}/server/jar",
                    percent_encoding::utf8_percent_encode(mc_version, percent_encoding::NON_ALPHANUMERIC),
                    percent_encoding::utf8_percent_encode(&resolved_loader, percent_encoding::NON_ALPHANUMERIC),
                    percent_encoding::utf8_percent_encode(&inst_ver, percent_encoding::NON_ALPHANUMERIC),
                );
                let dest_jar = target_dir.join("server.jar");
                emit(42, &format!("Téléchargement Fabric {}...", resolved_loader));
                let cb_c = on_progress.clone();
                self.download_file(
                    &jar_url,
                    &dest_jar,
                    Some(Box::new(move |pct| {
                        if let Some(cb) = &cb_c {
                            cb(42 + ((pct as f64) * 0.48).round() as u32, format!("Téléchargement Fabric ({}%)...", pct));
                        }
                    })),
                )
                .await?;
                Ok(json!({
                    "loader": "fabric",
                    "mcVersion": mc_version,
                    "loaderVersion": resolved_loader,
                    "serverJarPath": dest_jar.to_string_lossy(),
                    "launchJar": "server.jar",
                }))
            }
        }
    }
}
