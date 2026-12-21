use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use walkdir::WalkDir;
use zip::ZipArchive;

static STRICT_CLIENT_PATTERNS: Lazy<Vec<Regex>> = Lazy::new(|| {
    let patterns = [
        r"(?i)optifine",
        r"(?i)(?:^|[^a-z])sodium(?:[_-]?(?:fabric|neoforge|forge|mc|\d))",
        r"(?i)rubidium",
        r"(?i)embeddium",
        r"(?i)(?:^|[^a-z])iris(?:[_-]?(?:mc|neoforge|fabric|forge|\d))",
        r"(?i)oculus",
        r"(?i)canvas",
        r"(?i)indium",
        r"(?i)nvidium",
        r"(?i)vulkanmod",
        r"(?i)entityculling",
        r"(?i)entity[_-]?(?:model|texture)[_-]?features",
        r"(?i)lambdynamiclights",
        r"(?i)fancymenu",
        r"(?i)modmenu-",
        r"(?i)betterf3",
        r"(?i)chat[_-]?heads",
        r"(?i)skinlayers3d",
        r"(?i)waveycapes",
        r"(?i)notenoughanimations",
        r"(?i)firstperson",
        r"(?i)visuality",
        r"(?i)replaymod",
        r"(?i)minihud",
        r"(?i)litematica",
        r"(?i)tweakeroo",
        r"(?i)itemscroller",
        r"(?i)freecam",
        r"(?i)zoomify",
        r"(?i)justzoom",
        r"(?i)ok[_-]?zoomer",
        r"(?i)gammautils",
        r"(?i)immediatelyfast",
        r"(?i)moreculling",
        r"(?i)distanthorizons",
        r"(?i)bobby-",
        r"(?i)sound[_-]?physics",
        r"(?i)ambientsounds",
        r"(?i)presencefootsteps",
        r"(?i)eatinganimation",
        r"(?i)shoulder[_-]?surfing",
        r"(?i)blur-",
        r"(?i)shulkerboxtooltip",
        r"(?i)legendarytooltips",
        r"(?i)advancementplaques",
        r"(?i)immersiveui",
        r"(?i)toastcontrol",
        r"(?i)mousetweaks",
        r"(?i)continuity",
        r"(?i)citresewn",
        r"(?i)animatica",
        r"(?i)fabricskyboxes",
        r"(?i)dynamicfps",
        r"(?i)reeses[_-]?sodium",
    ];
    patterns.iter().filter_map(|p| Regex::new(p).ok()).collect()
});

static HARD_CLIENT_OVERRIDES: Lazy<Vec<Regex>> = Lazy::new(|| {
    [
        r"(?i)optifine",
        r"(?i)embeddium",
        r"(?i)rubidium",
        r"(?i)oculus",
        r"(?i)(?:^|[^a-z])sodium(?:[_-]?(?:fabric|neoforge|forge|mc|\d))",
        r"(?i)reeses[_-]?sodium",
        r"(?i)(?:^|[^a-z])iris(?:[_-]?(?:mc|neoforge|fabric|forge|\d))",
        r"(?i)indium",
        r"(?i)nvidium",
        r"(?i)vulkanmod",
        r"(?i)entityculling",
        r"(?i)entity[_-]?(?:model|texture)[_-]?features",
        r"(?i)immediatelyfast",
        r"(?i)moreculling",
        r"(?i)distanthorizons",
        r"(?i)lambdynamiclights",
        r"(?i)dynamicfps",
        r"(?i)fancymenu",
        r"(?i)modmenu-",
        r"(?i)betterf3",
        r"(?i)notenoughanimations",
        r"(?i)skinlayers3d",
        r"(?i)waveycapes",
        r"(?i)firstperson",
        r"(?i)visuality",
        r"(?i)replaymod",
        r"(?i)litematica",
        r"(?i)minihud",
        r"(?i)tweakeroo",
        r"(?i)freecam",
        r"(?i)zoomify",
        r"(?i)justzoom",
        r"(?i)ok[_-]?zoomer",
        r"(?i)sound[_-]?physics",
        r"(?i)ambientsounds",
        r"(?i)presencefootsteps",
        r"(?i)eatinganimation",
        r"(?i)mousetweaks",
        r"(?i)advancementplaques",
        r"(?i)legendarytooltips",
        r"(?i)immersiveui",
        r"(?i)toastcontrol",
        r"(?i)chat[_-]?heads",
        r"(?i)continuity",
        r"(?i)citresewn",
        r"(?i)animatica",
        r"(?i)fabricskyboxes",
        r"(?i)bobby-",
        r"(?i)^cwb[_-]|cubes[_-]?without[_-]?borders",
    ]
    .iter()
    .filter_map(|p| Regex::new(p).ok())
    .collect()
});

static SERVER_PACK_RE: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?i)server[_\s-]*pack|server[_\s-]*files|serverpack|serverfiles").unwrap());

static MC_VER_IN_STR: Lazy<Regex> =
    Lazy::new(|| Regex::new(r"(?:^|[^\d])((?:1\.\d{1,2}(?:\.\d{1,2})?)|(?:2[5-7]\.\d{1,2}))(?:[^\d]|$)").unwrap());

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McVersionRange {
    pub min: Option<String>,
    pub min_inclusive: bool,
    pub max: Option<String>,
    pub max_inclusive: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalyzedMod {
    pub filename: String,
    pub filepath: String,
    pub size: u64,
    pub mod_id: String,
    pub mod_name: String,
    pub has_manifest: bool,
    pub is_client_only: bool,
    pub detected_loader: Option<String>,
    pub supported_loaders: Vec<String>,
    pub detected_mc_version: Option<String>,
    pub mc_version_range: Option<McVersionRange>,
    pub detected_loader_version: Option<String>,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModAnalysisResult {
    pub is_zip: bool,
    pub working_dir: String,
    pub temp_extract_dir: Option<String>,
    pub total_count: usize,
    pub detected_loader: String,
    pub supported_loaders: Vec<String>,
    pub detected_mc_version: String,
    pub mc_version_detected: bool,
    pub mc_version_range: Option<McVersionRange>,
    pub detected_loader_version: Option<String>,
    pub is_server_pack: bool,
    pub server_mods: Vec<AnalyzedMod>,
    pub client_only_mods: Vec<AnalyzedMod>,
}

fn read_zip_text(archive: &mut ZipArchive<File>, entry_name: &str) -> Option<String> {
    let mut file = archive.by_name(entry_name).ok()?;
    let mut buf = String::new();
    file.read_to_string(&mut buf).ok()?;
    Some(buf)
}

fn extract_mc_version(raw: &str) -> Option<String> {
    MC_VER_IN_STR
        .captures(raw)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string())
}

fn forge_major_to_mc(major: u32) -> Option<&'static str> {
    match major {
        28 => Some("1.14.4"),
        31 => Some("1.15.2"),
        36 => Some("1.16.5"),
        40 => Some("1.18.2"),
        43 => Some("1.19.2"),
        45 => Some("1.19.4"),
        47 => Some("1.20.1"),
        48 => Some("1.20.2"),
        49 => Some("1.20.4"),
        50 => Some("1.20.6"),
        51 => Some("1.21"),
        52 => Some("1.21.1"),
        53 => Some("1.21.3"),
        54 => Some("1.21.4"),
        55 => Some("1.21.5"),
        56 => Some("1.21.6"),
        58 => Some("1.21.8"),
        _ => None,
    }
}

pub fn inspect_jar(jar_path: &Path, is_server_pack: bool) -> AnalyzedMod {
    let filename = jar_path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "unknown.jar".to_string());
    let size = fs::metadata(jar_path).map(|m| m.len()).unwrap_or(0);

    let mut mod_id = filename.strip_suffix(".jar").unwrap_or(&filename).to_string();
    let mut mod_name = mod_id.clone();
    let mut has_manifest = false;
    let mut supported_loaders: Vec<String> = Vec::new();
    let mut manifest_client_flags: Vec<bool> = Vec::new();
    let mut detected_mc_version: Option<String> = None;
    let mut reason = "Compatible serveur".to_string();

    if let Ok(file) = File::open(jar_path) {
        if let Ok(mut archive) = ZipArchive::new(file) {
            // 1. Fabric
            if let Some(raw) = read_zip_text(&mut archive, "fabric.mod.json") {
                if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                    has_manifest = true;
                    if !supported_loaders.contains(&"fabric".to_string()) {
                        supported_loaders.push("fabric".to_string());
                    }
                    if let Some(id) = v["id"].as_str() {
                        mod_id = id.to_string();
                    }
                    if let Some(name) = v["name"].as_str() {
                        mod_name = name.to_string();
                    }
                    if let Some(mc) = v["depends"]["minecraft"].as_str() {
                        if detected_mc_version.is_none() {
                            detected_mc_version = extract_mc_version(mc);
                        }
                    }
                    let env = v["environment"].as_str().unwrap_or("*");
                    let ep = v["entrypoints"].as_object();
                    let only_client_ep = ep
                        .map(|o| o.contains_key("client") && !o.contains_key("server") && !o.contains_key("main"))
                        .unwrap_or(false);
                    let client_only = env == "client" || only_client_ep;
                    manifest_client_flags.push(client_only);
                    reason = if client_only {
                        "Client uniquement (Fabric)".to_string()
                    } else {
                        "Compatible serveur (Fabric)".to_string()
                    };
                }
            }

            // 2. NeoForge
            if let Some(raw) = read_zip_text(&mut archive, "META-INF/neoforge.mods.toml") {
                if let Ok(doc) = raw.parse::<toml::Value>() {
                    has_manifest = true;
                    if !supported_loaders.contains(&"neoforge".to_string()) {
                        supported_loaders.push("neoforge".to_string());
                    }
                    let mut client_only = false;
                    if let Some(mods) = doc.get("mods").and_then(|v| v.as_array()) {
                        if let Some(first) = mods.first() {
                            if let Some(id) = first.get("modId").and_then(|v| v.as_str()) {
                                mod_id = id.to_string();
                            }
                            if let Some(n) = first.get("displayName").and_then(|v| v.as_str()) {
                                mod_name = n.to_string();
                            }
                        }
                        for m in mods {
                            let side = m.get("side").and_then(|v| v.as_str()).unwrap_or("");
                            let cso = m.get("clientSideOnly").and_then(|v| v.as_bool()).unwrap_or(false);
                            if side.eq_ignore_ascii_case("CLIENT") || cso {
                                client_only = true;
                            }
                        }
                    }
                    if let Some(deps_tbl) = doc.get("dependencies").and_then(|v| v.as_table()) {
                        for (_, arr_val) in deps_tbl {
                            if let Some(arr) = arr_val.as_array() {
                                for dep in arr {
                                    let dep_id = dep.get("modId").and_then(|v| v.as_str()).unwrap_or("");
                                    let vr = dep.get("versionRange").and_then(|v| v.as_str()).unwrap_or("");
                                    if dep_id == "minecraft" && detected_mc_version.is_none() {
                                        detected_mc_version = extract_mc_version(vr);
                                    }
                                }
                            }
                        }
                    }
                    manifest_client_flags.push(client_only);
                    reason = if client_only {
                        "Client uniquement (NeoForge)".to_string()
                    } else {
                        "Compatible serveur (NeoForge)".to_string()
                    };
                }
            }

            // 3. Forge (META-INF/mods.toml)
            if let Some(raw) = read_zip_text(&mut archive, "META-INF/mods.toml") {
                if let Ok(doc) = raw.parse::<toml::Value>() {
                    has_manifest = true;
                    let mut has_neo_dep = false;
                    let mut has_forge_dep = false;
                    let mut client_only = false;
                    if let Some(mods) = doc.get("mods").and_then(|v| v.as_array()) {
                        if let Some(first) = mods.first() {
                            if let Some(id) = first.get("modId").and_then(|v| v.as_str()) {
                                mod_id = id.to_string();
                            }
                            if let Some(n) = first.get("displayName").and_then(|v| v.as_str()) {
                                mod_name = n.to_string();
                            }
                        }
                        for m in mods {
                            let side = m.get("side").and_then(|v| v.as_str()).unwrap_or("");
                            let cso = m.get("clientSideOnly").and_then(|v| v.as_bool()).unwrap_or(false);
                            if side.eq_ignore_ascii_case("CLIENT") || cso {
                                client_only = true;
                            }
                        }
                    }
                    if let Some(deps_tbl) = doc.get("dependencies").and_then(|v| v.as_table()) {
                        for (_, arr_val) in deps_tbl {
                            if let Some(arr) = arr_val.as_array() {
                                for dep in arr {
                                    let dep_id = dep.get("modId").and_then(|v| v.as_str()).unwrap_or("");
                                    let vr = dep.get("versionRange").and_then(|v| v.as_str()).unwrap_or("");
                                    if dep_id == "neoforge" {
                                        has_neo_dep = true;
                                    } else if dep_id == "forge" {
                                        has_forge_dep = true;
                                        if detected_mc_version.is_none() {
                                            if let Some(maj) = vr
                                                .chars()
                                                .skip_while(|c| !c.is_ascii_digit())
                                                .take_while(|c| c.is_ascii_digit())
                                                .collect::<String>()
                                                .parse::<u32>()
                                                .ok()
                                            {
                                                if let Some(mc) = forge_major_to_mc(maj) {
                                                    detected_mc_version = Some(mc.to_string());
                                                }
                                            }
                                        }
                                    } else if dep_id == "minecraft" && detected_mc_version.is_none() {
                                        detected_mc_version = extract_mc_version(vr);
                                    }
                                }
                            }
                        }
                    }
                    let ldr = if has_neo_dep && !has_forge_dep {
                        "neoforge"
                    } else {
                        "forge"
                    };
                    if !supported_loaders.contains(&ldr.to_string()) {
                        supported_loaders.push(ldr.to_string());
                    }
                    manifest_client_flags.push(client_only);
                    reason = if client_only {
                        format!("Client uniquement ({})", ldr)
                    } else {
                        format!("Compatible serveur ({})", ldr)
                    };
                }
            }

            // 4. Quilt
            if let Some(raw) = read_zip_text(&mut archive, "quilt.mod.json") {
                if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                    has_manifest = true;
                    if !supported_loaders.contains(&"quilt".to_string()) {
                        supported_loaders.push("quilt".to_string());
                    }
                    if let Some(id) = v["quilt_loader"]["id"].as_str() {
                        mod_id = id.to_string();
                    }
                    if let Some(n) = v["quilt_loader"]["metadata"]["name"].as_str() {
                        mod_name = n.to_string();
                    }
                    let client_only = v["quilt_loader"]["environment"].as_str() == Some("client");
                    manifest_client_flags.push(client_only);
                }
            }

            // 5. Legacy mcmod.info
            if !has_manifest {
                if let Some(raw) = read_zip_text(&mut archive, "mcmod.info") {
                    if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                        has_manifest = true;
                        supported_loaders.push("forge".to_string());
                        manifest_client_flags.push(false);
                        let first = v.as_array().and_then(|a| a.first()).or_else(|| {
                            v["modList"].as_array().and_then(|a| a.first())
                        });
                        if let Some(m) = first {
                            if let Some(id) = m["modid"].as_str() {
                                mod_id = id.to_string();
                            }
                            if let Some(n) = m["name"].as_str() {
                                mod_name = n.to_string();
                            }
                            if let Some(mc) = m["mcversion"].as_str() {
                                detected_mc_version = extract_mc_version(mc);
                            }
                        }
                    }
                }
            }
        }
    }

    if detected_mc_version.is_none() {
        detected_mc_version = extract_mc_version(&filename);
    }

    let mut is_client_only = if !manifest_client_flags.is_empty() {
        manifest_client_flags.iter().all(|&b| b)
    } else {
        false
    };

    if is_server_pack {
        is_client_only = false;
        reason = "Inclus d'office (Pack de serveur)".to_string();
    } else if !has_manifest || is_client_only {
        if STRICT_CLIENT_PATTERNS.iter().any(|r| r.is_match(&filename)) {
            is_client_only = true;
            reason = "Mod graphique/client détecté par nom".to_string();
        }
    } else if HARD_CLIENT_OVERRIDES
        .iter()
        .any(|r| r.is_match(&filename) || r.is_match(&mod_id))
    {
        is_client_only = true;
        reason = "Mod de rendu client incompatible serveur".to_string();
    }

    let detected_loader = supported_loaders.first().cloned().or_else(|| {
        let lower = filename.to_lowercase();
        if lower.contains("neoforge") {
            Some("neoforge".to_string())
        } else if lower.contains("fabric") {
            Some("fabric".to_string())
        } else if lower.contains("forge") {
            Some("forge".to_string())
        } else if lower.contains("quilt") {
            Some("quilt".to_string())
        } else {
            None
        }
    });

    AnalyzedMod {
        filename,
        filepath: jar_path.to_string_lossy().to_string(),
        size,
        mod_id,
        mod_name,
        has_manifest,
        is_client_only,
        detected_loader,
        supported_loaders,
        detected_mc_version: detected_mc_version.clone(),
        mc_version_range: detected_mc_version.map(|v| McVersionRange {
            min: Some(v.clone()),
            min_inclusive: true,
            max: Some(v),
            max_inclusive: true,
        }),
        detected_loader_version: None,
        reason,
    }
}

pub fn analyze_mods(
    source_path: &Path,
    on_progress: Option<Box<dyn Fn(u32, String, usize, usize) + Send + Sync>>,
) -> Result<ModAnalysisResult, String> {
    if !source_path.exists() {
        return Err(format!("Chemin introuvable: {}", source_path.display()));
    }
    let emit = |pct: u32, msg: &str, cur: usize, tot: usize| {
        if let Some(cb) = &on_progress {
            cb(pct, msg.to_string(), cur, tot);
        }
    };

    emit(5, "Préparation de l'analyse des mods...", 0, 0);

    let lower_name = source_path
        .file_name()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let is_zip = source_path.is_file() && (lower_name.ends_with(".zip") || lower_name.ends_with(".mrpack"));

    let mut temp_extract_dir: Option<PathBuf> = None;
    let working_dir: PathBuf;
    let mut jar_paths: Vec<PathBuf> = Vec::new();

    if is_zip {
        emit(10, "Extraction de l'archive modpack...", 0, 0);
        let ts = chrono::Utc::now().timestamp_millis();
        let extract_dir = std::env::temp_dir().join(format!("modpack_extract_{}", ts));
        fs::create_dir_all(&extract_dir).map_err(|e| e.to_string())?;
        let file = File::open(source_path).map_err(|e| e.to_string())?;
        let mut archive = ZipArchive::new(file).map_err(|e| format!("Archive ZIP invalide: {}", e))?;
        for i in 0..archive.len() {
            if let Ok(mut entry) = archive.by_index(i) {
                let Some(enclosed) = entry.enclosed_name().map(|p| p.to_path_buf()) else {
                    continue;
                };
                let out_path = extract_dir.join(enclosed);
                if entry.is_dir() {
                    let _ = fs::create_dir_all(&out_path);
                } else {
                    if let Some(parent) = out_path.parent() {
                        let _ = fs::create_dir_all(parent);
                    }
                    if let Ok(mut out_f) = File::create(&out_path) {
                        let _ = std::io::copy(&mut entry, &mut out_f);
                    }
                }
            }
        }
        working_dir = extract_dir.clone();
        temp_extract_dir = Some(extract_dir);
    } else if source_path.is_file() && lower_name.ends_with(".jar") {
        working_dir = source_path.parent().unwrap_or(source_path).to_path_buf();
        jar_paths.push(source_path.to_path_buf());
    } else {
        working_dir = source_path.to_path_buf();
    }

    if jar_paths.is_empty() {
        for entry in WalkDir::new(&working_dir)
            .into_iter()
            .filter_entry(|e| {
                let name = e.file_name().to_string_lossy();
                e.depth() == 0 || (!name.starts_with('.') && name != "__MACOSX")
            })
            .flatten()
        {
            if entry.file_type().is_file() {
                if let Some(ext) = entry.path().extension() {
                    if ext.eq_ignore_ascii_case("jar") {
                        jar_paths.push(entry.path().to_path_buf());
                    }
                }
            }
        }
    }

    // Check modpack manifests (Modrinth / CurseForge)
    let mut pack_loader: Option<String> = None;
    let mut pack_loader_ver: Option<String> = None;
    let mut pack_mc_ver: Option<String> = None;
    let mut modrinth_unsupported: HashSet<String> = HashSet::new();
    let mut modrinth_supported: HashSet<String> = HashSet::new();

    let mr_path = working_dir.join("modrinth.index.json");
    if mr_path.exists() {
        if let Ok(raw) = fs::read_to_string(&mr_path) {
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                if let Some(deps) = v["dependencies"].as_object() {
                    if let Some(mc) = deps.get("minecraft").and_then(|x| x.as_str()) {
                        pack_mc_ver = Some(mc.to_string());
                    }
                    for (k, ldr) in [
                        ("neoforge", "neoforge"),
                        ("forge", "forge"),
                        ("fabric-loader", "fabric"),
                        ("quilt-loader", "quilt"),
                    ] {
                        if let Some(lv) = deps.get(k).and_then(|x| x.as_str()) {
                            pack_loader = Some(ldr.to_string());
                            pack_loader_ver = Some(lv.to_string());
                        }
                    }
                }
                if let Some(files) = v["files"].as_array() {
                    for f in files {
                        if let Some(p) = f["path"].as_str() {
                            let fname = Path::new(p)
                                .file_name()
                                .map(|s| s.to_string_lossy().to_lowercase())
                                .unwrap_or_default();
                            match f["env"]["server"].as_str() {
                                Some("unsupported") => {
                                    modrinth_unsupported.insert(fname);
                                }
                                Some("required") | Some("optional") => {
                                    modrinth_supported.insert(fname);
                                }
                                _ => {}
                            }
                        }
                    }
                }
            }
        }
    }

    let cf_path = working_dir.join("manifest.json");
    if cf_path.exists() {
        if let Ok(raw) = fs::read_to_string(&cf_path) {
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                if let Some(mc) = v["minecraft"]["version"].as_str() {
                    pack_mc_ver = Some(mc.to_string());
                }
                if let Some(loaders) = v["minecraft"]["modLoaders"].as_array() {
                    let primary = loaders
                        .iter()
                        .find(|x| x["primary"].as_bool() == Some(true))
                        .or_else(|| loaders.first());
                    if let Some(id) = primary.and_then(|x| x["id"].as_str()) {
                        for prefix in ["neoforge", "forge", "fabric", "quilt"] {
                            if let Some(rest) = id
                                .to_lowercase()
                                .strip_prefix(prefix)
                                .map(|r| r.trim_start_matches(['-', '_']).to_string())
                            {
                                pack_loader = Some(prefix.to_string());
                                if !rest.is_empty() {
                                    pack_loader_ver = Some(rest);
                                }
                                break;
                            }
                        }
                    }
                }
            }
        }
    }

    if pack_mc_ver.is_none() {
        if let Ok(raw) = fs::read_to_string(working_dir.join("version.txt")) {
            let trimmed = raw.trim();
            if !trimmed.is_empty() {
                pack_mc_ver = Some(trimmed.to_string());
            }
        }
    }
    if pack_loader.is_none() {
        if let Ok(raw) = fs::read_to_string(working_dir.join("loader.txt")) {
            let lower = raw.trim().to_lowercase();
            for prefix in ["neoforge", "forge", "fabric", "quilt"] {
                if lower.contains(prefix) {
                    pack_loader = Some(prefix.to_string());
                    break;
                }
            }
        }
    }

    let src_name = source_path
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let parent_name = source_path
        .parent()
        .and_then(|p| p.file_name())
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_default();
    let is_server_pack = SERVER_PACK_RE.is_match(&src_name)
        || SERVER_PACK_RE.is_match(&parent_name)
        || working_dir.join("server.properties").exists()
        || working_dir.join("run.sh").exists()
        || working_dir.join("run.bat").exists()
        || working_dir.join("server.jar").exists();

    let total = jar_paths.len();
    emit(15, &format!("Analyse de {} mod(s)...", total), 0, total);

    let mut server_mods = Vec::new();
    let mut client_only_mods = Vec::new();
    let mut loader_votes: HashMap<String, usize> = HashMap::new();
    let mut version_votes: HashMap<String, usize> = HashMap::new();
    let mut all_loaders: HashSet<String> = HashSet::new();

    for (idx, jp) in jar_paths.iter().enumerate() {
        let mut info = inspect_jar(jp, is_server_pack);
        let lower_fn = info.filename.to_lowercase();
        if modrinth_unsupported.contains(&lower_fn) {
            info.is_client_only = true;
            info.reason = "Client uniquement (Modrinth)".to_string();
        } else if modrinth_supported.contains(&lower_fn) {
            info.is_client_only = false;
            info.reason = "Compatible serveur (Modrinth)".to_string();
        }

        for l in &info.supported_loaders {
            all_loaders.insert(l.clone());
        }
        if let Some(ref l) = info.detected_loader {
            *loader_votes.entry(l.clone()).or_insert(0) += if info.has_manifest { 3 } else { 1 };
        }
        if let Some(ref v) = info.detected_mc_version {
            *version_votes.entry(v.clone()).or_insert(0) += 1;
        }

        if info.is_client_only {
            client_only_mods.push(info);
        } else {
            server_mods.push(info);
        }

        if total > 0 && (idx % 5 == 0 || idx + 1 == total) {
            let pct = 15 + (((idx + 1) * 80) / total) as u32;
            emit(pct, &format!("Analyse des mods ({}/{})...", idx + 1, total), idx + 1, total);
        }
    }

    let detected_loader = pack_loader.unwrap_or_else(|| {
        loader_votes
            .into_iter()
            .max_by_key(|(_, c)| *c)
            .map(|(l, _)| l)
            .unwrap_or_else(|| "fabric".to_string())
    });

    let (detected_mc_version, mc_version_detected) = if let Some(v) = pack_mc_ver {
        (v, true)
    } else if let Some((v, _)) = version_votes
        .into_iter()
        .max_by_key(|(v, c)| {
            let parts: Vec<u32> = v.split('.').filter_map(|p| p.parse::<u32>().ok()).collect();
            (*c, parts.len(), parts.first().copied().unwrap_or(0), parts.get(1).copied().unwrap_or(0), parts.get(2).copied().unwrap_or(0))
        })
    {
        (v, true)
    } else {
        ("1.21.1".to_string(), false)
    };

    let mut supported_loaders: Vec<String> = all_loaders.into_iter().collect();
    if supported_loaders.is_empty() {
        supported_loaders.push(detected_loader.clone());
    }

    emit(100, "Analyse terminée.", total, total);

    Ok(ModAnalysisResult {
        is_zip,
        working_dir: working_dir.to_string_lossy().to_string(),
        temp_extract_dir: temp_extract_dir.map(|p| p.to_string_lossy().to_string()),
        total_count: total,
        detected_loader,
        supported_loaders,
        detected_mc_version: detected_mc_version.clone(),
        mc_version_detected,
        mc_version_range: Some(McVersionRange {
            min: Some(detected_mc_version.clone()),
            min_inclusive: true,
            max: Some(detected_mc_version),
            max_inclusive: true,
        }),
        detected_loader_version: pack_loader_ver,
        is_server_pack,
        server_mods,
        client_only_mods,
    })
}

pub fn deploy_server_mods(
    analysis: &ModAnalysisResult,
    target_mods_dir: &Path,
    override_selection: Option<&[String]>,
    keep_all_mods: bool,
) -> Result<Value, String> {
    fs::create_dir_all(target_mods_dir).map_err(|e| e.to_string())?;
    let mut all_mods: Vec<&AnalyzedMod> = analysis.server_mods.iter().collect();
    all_mods.extend(analysis.client_only_mods.iter());

    let selected: Vec<&AnalyzedMod> = if keep_all_mods {
        all_mods
    } else if let Some(sel) = override_selection.filter(|s| !s.is_empty()) {
        let wanted: HashSet<String> = sel.iter().map(|s| s.to_lowercase()).collect();
        all_mods
            .into_iter()
            .filter(|m| wanted.contains(&m.filename.to_lowercase()))
            .collect()
    } else {
        analysis.server_mods.iter().collect()
    };

    let mut installed_list = Vec::new();
    let mut installed_names = HashSet::new();
    for m in &selected {
        let src = Path::new(&m.filepath);
        let dst = target_mods_dir.join(&m.filename);
        if src.exists() {
            fs::copy(src, &dst).map_err(|e| format!("Copie mod {} échouée: {}", m.filename, e))?;
            installed_list.push(m.filename.clone());
            installed_names.insert(m.filename.to_lowercase());
        }
    }

    // Conserver les mods client exclus dans .cubirium-client-only-mods pour le lancement CurseForge-style du client
    if let Some(world_dir) = target_mods_dir.parent() {
        let client_only_dir = world_dir.join(".cubirium-client-only-mods");
        let mut all_source_mods: Vec<&AnalyzedMod> = analysis.server_mods.iter().collect();
        all_source_mods.extend(analysis.client_only_mods.iter());
        let excluded: Vec<&AnalyzedMod> = all_source_mods
            .into_iter()
            .filter(|m| !installed_names.contains(&m.filename.to_lowercase()))
            .collect();
        if !excluded.is_empty() {
            let _ = fs::create_dir_all(&client_only_dir);
            for m in excluded {
                let src = Path::new(&m.filepath);
                let dst = client_only_dir.join(&m.filename);
                if src.exists() {
                    let _ = fs::copy(src, &dst);
                }
            }
        }
    }

    if let Some(ref tmp) = analysis.temp_extract_dir {
        let _ = fs::remove_dir_all(tmp);
    }

    Ok(json!({
        "installedCount": installed_list.len(),
        "installedList": installed_list,
        "targetModsDir": target_mods_dir.to_string_lossy(),
    }))
}
