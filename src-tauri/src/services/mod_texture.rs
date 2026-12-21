use image::{DynamicImage, GenericImageView, ImageFormat, Rgba, RgbaImage};
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::fs::{self, File};
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::RwLock;
use std::time::Duration;
use zip::ZipArchive;

const MAX_CACHE_ENTRIES: usize = 600;

pub struct ModTextureService {
    memory_cache: RwLock<(HashMap<String, Vec<u8>>, VecDeque<String>)>,
    skin_cache: RwLock<HashMap<String, Vec<u8>>>,
    public_dir: PathBuf,
    http: reqwest::Client,
}

impl ModTextureService {
    pub fn new(public_dir: PathBuf) -> Self {
        let http = reqwest::Client::builder()
            .user_agent(concat!("Cubirium/", env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(6))
            .build()
            .unwrap_or_default();
        Self {
            memory_cache: RwLock::new((HashMap::new(), VecDeque::new())),
            skin_cache: RwLock::new(HashMap::new()),
            public_dir,
            http,
        }
    }

    fn cache_get(&self, key: &str) -> Option<Vec<u8>> {
        self.memory_cache.read().ok()?.0.get(key).cloned()
    }

    fn cache_put(&self, key: String, val: Vec<u8>) {
        if let Ok(mut guard) = self.memory_cache.write() {
            if guard.0.len() >= MAX_CACHE_ENTRIES {
                if let Some(old) = guard.1.pop_front() {
                    guard.0.remove(&old);
                }
            }
            guard.1.push_back(key.clone());
            guard.0.insert(key, val);
        }
    }

    fn discover_vanilla_jars() -> Vec<PathBuf> {
        let mut bases = Vec::new();
        let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
        #[cfg(target_os = "macos")]
        {
            bases.push(home.join("Library/Application Support/minecraft/versions"));
            bases.push(home.join("Library/Application Support/ModrinthApp/meta/versions"));
            bases.push(home.join("Documents/curseforge/minecraft/Install/versions"));
        }
        #[cfg(target_os = "windows")]
        {
            if let Ok(appdata) = std::env::var("APPDATA") {
                bases.push(PathBuf::from(&appdata).join(".minecraft/versions"));
                bases.push(PathBuf::from(&appdata).join("ModrinthApp/meta/versions"));
            }
            bases.push(home.join("curseforge/minecraft/Install/versions"));
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            bases.push(home.join(".minecraft/versions"));
            bases.push(home.join(".local/share/ModrinthApp/meta/versions"));
        }

        let mut jars = Vec::new();
        for base in bases {
            if let Ok(entries) = fs::read_dir(&base) {
                for e in entries.flatten() {
                    let name = e.file_name().to_string_lossy().to_string();
                    let lower = name.to_lowercase();
                    if lower.contains("forge")
                        || lower.contains("fabric-loader")
                        || lower.contains("optifine")
                        || lower.contains("quilt")
                    {
                        continue;
                    }
                    let jar = e.path().join(format!("{}.jar", name));
                    if jar.exists() {
                        jars.push((name, jar));
                    }
                }
            }
        }
        jars.sort_by(|a, b| b.0.cmp(&a.0));
        jars.into_iter().map(|(_, p)| p).collect()
    }

    fn world_jars(world_path: Option<&Path>) -> Vec<PathBuf> {
        let mut out = Vec::new();
        let Some(wp) = world_path else { return out };
        for sub in ["mods", "resourcepacks"] {
            let dir = wp.join(sub);
            if let Ok(entries) = fs::read_dir(dir) {
                for e in entries.flatten() {
                    let p = e.path();
                    if let Some(ext) = p.extension().and_then(|s| s.to_str()) {
                        if ext.eq_ignore_ascii_case("jar") || ext.eq_ignore_ascii_case("zip") {
                            out.push(p);
                        }
                    }
                }
            }
        }
        out
    }

    fn find_in_jars(jars: &[PathBuf], candidates: &[String]) -> Option<Vec<u8>> {
        for jar in jars {
            let Ok(f) = File::open(jar) else { continue };
            let Ok(mut archive) = ZipArchive::new(f) else { continue };
            for c in candidates {
                if let Ok(mut entry) = archive.by_name(c) {
                    let mut buf = Vec::new();
                    if entry.read_to_end(&mut buf).is_ok() && !buf.is_empty() {
                        return Some(buf);
                    }
                }
            }
        }
        None
    }

    fn encode_png(img: &RgbaImage) -> Option<Vec<u8>> {
        let mut buf = Cursor::new(Vec::new());
        DynamicImage::ImageRgba8(img.clone())
            .write_to(&mut buf, ImageFormat::Png)
            .ok()?;
        Some(buf.into_inner())
    }

    /// Crops vertical animated Minecraft texture strips (h > w && h % w == 0) to frame 0 (w x w).
    fn normalize_item_icon_png(raw: Vec<u8>) -> Vec<u8> {
        let Ok(img) = image::load_from_memory(&raw) else {
            return raw;
        };
        let (w, h) = img.dimensions();
        if w > 0 && h > w && h % w == 0 {
            let cropped = img.crop_imm(0, 0, w, w).to_rgba8();
            return Self::encode_png(&cropped).unwrap_or(raw);
        }
        raw
    }

    fn tint_leather_armor(
        vanilla_jars: &[PathBuf],
        item_name: &str,
        color_opt: Option<u32>,
    ) -> Option<Vec<u8>> {
        let base_bytes = Self::find_in_jars(
            vanilla_jars,
            &[format!("assets/minecraft/textures/item/{}.png", item_name)],
        )?;
        let mut base = image::load_from_memory(&base_bytes).ok()?.to_rgba8();
        let (tr, tg, tb) = match color_opt {
            Some(c) => ((c >> 16) & 0xff, (c >> 8) & 0xff, c & 0xff),
            None => (160u32, 101u32, 64u32),
        };
        for p in base.pixels_mut() {
            if p[3] > 0 {
                p[0] = ((p[0] as u32 * tr + 127) / 255) as u8;
                p[1] = ((p[1] as u32 * tg + 127) / 255) as u8;
                p[2] = ((p[2] as u32 * tb + 127) / 255) as u8;
            }
        }
        if let Some(ov_bytes) = Self::find_in_jars(
            vanilla_jars,
            &[format!("assets/minecraft/textures/item/{}_overlay.png", item_name)],
        ) {
            if let Ok(ov) = image::load_from_memory(&ov_bytes) {
                let ov_rgba = ov.to_rgba8();
                if ov_rgba.dimensions() == base.dimensions() {
                    for (b, o) in base.pixels_mut().zip(ov_rgba.pixels()) {
                        let oa = o[3] as u32;
                        if oa == 255 {
                            *b = *o;
                        } else if oa > 0 {
                            let inv = 255 - oa;
                            b[0] = ((o[0] as u32 * oa + b[0] as u32 * inv + 127) / 255) as u8;
                            b[1] = ((o[1] as u32 * oa + b[1] as u32 * inv + 127) / 255) as u8;
                            b[2] = ((o[2] as u32 * oa + b[2] as u32 * inv + 127) / 255) as u8;
                            b[3] = (oa + (b[3] as u32 * inv + 127) / 255).min(255) as u8;
                        }
                    }
                }
            }
        }
        Self::encode_png(&base)
    }

    fn resolve_model_texture(jar_path: &Path, ns: &str, name: &str) -> Option<Vec<u8>> {
        let f = File::open(jar_path).ok()?;
        let mut archive = ZipArchive::new(f).ok()?;
        let model_candidates = [
            format!("assets/{}/models/item/{}.json", ns, name),
            format!("assets/{}/models/block/{}.json", ns, name),
        ];
        for mc in &model_candidates {
            let raw_opt = {
                if let Ok(mut entry) = archive.by_name(mc) {
                    let mut raw = String::new();
                    if entry.read_to_string(&mut raw).is_ok() {
                        Some(raw)
                    } else {
                        None
                    }
                } else {
                    None
                }
            };
            if let Some(raw) = raw_opt {
                if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                    if let Some(textures) = v["textures"].as_object() {
                        for key in [
                            "layer0", "layer1", "front", "north", "top", "texture", "all",
                            "side", "wall", "end", "particle",
                        ] {
                            if let Some(tex_ref) = textures.get(key).and_then(|x| x.as_str()) {
                                if tex_ref.starts_with('#') {
                                    continue;
                                }
                                let (tns, tpath) = match tex_ref.split_once(':') {
                                    Some((a, b)) => (a, b),
                                    None => (ns, tex_ref),
                                };
                                let full = format!("assets/{}/textures/{}.png", tns, tpath);
                                if let Ok(mut te) = archive.by_name(&full) {
                                    let mut out = Vec::new();
                                    if te.read_to_end(&mut out).is_ok() && !out.is_empty() {
                                        return Some(out);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        None
    }

    fn extract_item_from_jars(jars: &[PathBuf], ns: &str, name: &str) -> Option<Vec<u8>> {
        let variants = vec![
            name.to_string(),
            name.replace("_of_the_", "ofthe_"),
            name.replace("_of_", "of_"),
            name.replace("_the_", "the_"),
            name.replace('_', ""),
        ];
        let mut candidates = Vec::new();
        for v in &variants {
            candidates.push(format!("assets/{}/textures/item/{}.png", ns, v));
            candidates.push(format!("assets/{}/textures/items/{}.png", ns, v));
            candidates.push(format!("assets/{}/textures/block/{}.png", ns, v));
            candidates.push(format!("assets/{}/textures/blocks/{}.png", ns, v));
            candidates.push(format!("assets/{}/textures/block/{}_front.png", ns, v));
            candidates.push(format!("assets/{}/textures/block/{}_top.png", ns, v));
            candidates.push(format!("assets/{}/textures/block/{}_side.png", ns, v));
            candidates.push(format!("assets/{}/textures/{}.png", ns, v));
        }

        if let Some(raw) = Self::find_in_jars(jars, &candidates) {
            return Some(raw);
        }

        for jar in jars {
            for v in &variants {
                if let Some(raw) = Self::resolve_model_texture(jar, ns, v) {
                    return Some(raw);
                }
            }
        }
        None
    }

    pub fn get_item_texture(
        &self,
        world_id: &str,
        world_path: Option<&Path>,
        item_id: &str,
        color: Option<u32>,
    ) -> Option<Vec<u8>> {
        let clean = item_id.trim().to_lowercase();
        let (ns, name) = match clean.split_once(':') {
            Some((a, b)) => (a, b),
            None => ("minecraft", clean.as_str()),
        };

        let cache_key = format!(
            "item:{}:{}:{}:{}",
            if world_id.is_empty() { "default" } else { world_id },
            ns,
            name,
            color.map(|c| c.to_string()).unwrap_or_default()
        );
        if let Some(hit) = self.cache_get(&cache_key) {
            return Some(hit);
        }

        let w_jars = Self::world_jars(world_path);
        let result = if ns != "minecraft" {
            Self::extract_item_from_jars(&w_jars, ns, name)
        } else {
            let v_jars = Self::discover_vanilla_jars();
            if name.starts_with("leather_") {
                Self::tint_leather_armor(&v_jars, name, color)
            } else if name == "player_head" {
                let steve = self.public_dir.join("assets/minecraft/skin/steve.png");
                fs::read(&steve).ok().and_then(|bytes| {
                    let img = image::load_from_memory(&bytes).ok()?;
                    let head = img.crop_imm(8, 8, 8, 8).to_rgba8();
                    Self::encode_png(&head)
                })
            } else if name == "shield" {
                Self::find_in_jars(
                    &v_jars,
                    &[
                        "assets/minecraft/textures/entity/shield_base_nopattern.png".to_string(),
                        "assets/minecraft/textures/entity/shield_base.png".to_string(),
                    ],
                )
                .and_then(|bytes| {
                    let img = image::load_from_memory(&bytes).ok()?;
                    let face = img.crop_imm(1, 1, 12, 22).to_rgba8();
                    let mut canvas = RgbaImage::from_pixel(24, 24, Rgba([0, 0, 0, 0]));
                    image::imageops::overlay(&mut canvas, &face, 6, 1);
                    Self::encode_png(&canvas)
                })
            } else {
                Self::extract_item_from_jars(&w_jars, "minecraft", name)
                    .or_else(|| Self::extract_item_from_jars(&v_jars, "minecraft", name))
            }
        };

        let normalized = result.map(Self::normalize_item_icon_png)?;
        self.cache_put(cache_key, normalized.clone());
        Some(normalized)
    }

    pub fn get_block_face_texture(
        &self,
        world_id: &str,
        world_path: Option<&Path>,
        item_id: &str,
        face: &str,
    ) -> Option<Vec<u8>> {
        let clean = item_id.trim().to_lowercase();
        let (ns, name) = match clean.split_once(':') {
            Some((a, b)) => (a, b),
            None => ("minecraft", clean.as_str()),
        };
        let cache_key = format!("face:{}:{}:{}:{}", world_id, ns, name, face);
        if let Some(hit) = self.cache_get(&cache_key) {
            return Some(hit);
        }

        let suffixes: &[&str] = match face {
            "side" => &["_side", "", "_front"],
            "top" => &["_top", "_end", ""],
            "bottom" => &["_bottom", "_top", "_end", ""],
            _ => &["_front", "", "_side"],
        };
        let mut candidates = Vec::new();
        for suf in suffixes {
            candidates.push(format!("assets/{}/textures/block/{}{}.png", ns, name, suf));
            candidates.push(format!("assets/{}/textures/blocks/{}{}.png", ns, name, suf));
        }

        let w_jars = Self::world_jars(world_path);
        let mut found = Self::find_in_jars(&w_jars, &candidates);
        if found.is_none() && ns == "minecraft" {
            let v_jars = Self::discover_vanilla_jars();
            found = Self::find_in_jars(&v_jars, &candidates);
        }
        let res = found.or_else(|| self.get_item_texture(world_id, world_path, item_id, None))?;
        self.cache_put(cache_key, res.clone());
        Some(res)
    }

    pub fn get_armor_texture(
        &self,
        world_id: &str,
        world_path: Option<&Path>,
        item_id: &str,
        layer: u8,
        color: Option<u32>,
        equippable_asset_id: Option<&str>,
    ) -> Option<Vec<u8>> {
        let clean = item_id.trim().to_lowercase();
        let (ns, name) = match clean.split_once(':') {
            Some((a, b)) => (a, b),
            None => ("minecraft", clean.as_str()),
        };
        let cache_key = format!(
            "armor:{}:{}:{}:l{}:{}:{}",
            world_id,
            ns,
            name,
            layer,
            equippable_asset_id.unwrap_or(""),
            color.map(|c| c.to_string()).unwrap_or_default()
        );
        if let Some(hit) = self.cache_get(&cache_key) {
            return Some(hit);
        }

        let w_jars = Self::world_jars(world_path);
        let v_jars = Self::discover_vanilla_jars();
        let equip_folder = if layer == 2 { "humanoid_leggings" } else { "humanoid" };

        let mut found: Option<Vec<u8>> = None;

        // 0. Elytra / Wings
        if name.contains("elytra") || name.contains("wings") {
            let cands = vec![
                format!("assets/{}/textures/entity/equipment/wings/{}.png", ns, name),
                "assets/minecraft/textures/entity/equipment/wings/elytra.png".to_string(),
                "assets/minecraft/textures/entity/elytra.png".to_string(),
            ];
            found = Self::find_in_jars(&w_jars, &cands).or_else(|| Self::find_in_jars(&v_jars, &cands));
        }

        // 1. Equippable assetId (1.21.2+ / 26.x)
        if found.is_none() {
            if let Some(aid) = equippable_asset_id.filter(|s| !s.is_empty()) {
                let (ans, aname) = match aid.split_once(':') {
                    Some((a, b)) => (a, b),
                    None => ("minecraft", aid),
                };
                let cands = vec![
                    format!("assets/{}/textures/entity/equipment/{}/{}.png", ans, equip_folder, aname),
                    format!("assets/{}/textures/models/armor/{}_layer_{}.png", ans, aname, layer),
                ];
                found = Self::find_in_jars(&w_jars, &cands)
                    .or_else(|| Self::find_in_jars(&v_jars, &cands));
            }
        }

        // 2. Vanilla armor materials
        if found.is_none() && ns == "minecraft" {
            let mats = [
                ("netherite", "netherite", "netherite"),
                ("diamond", "diamond", "diamond"),
                ("golden", "gold", "gold"),
                ("gold", "gold", "gold"),
                ("iron", "iron", "iron"),
                ("chainmail", "chainmail", "chainmail"),
                ("leather", "leather", "leather"),
                ("turtle", "turtle_scute", "turtle"),
                ("copper", "copper", "copper"),
            ];
            for (prefix, modern, classic) in mats {
                if name.starts_with(prefix) {
                    let cands = vec![
                        format!("assets/minecraft/textures/entity/equipment/{}/{}.png", equip_folder, modern),
                        format!("assets/minecraft/textures/models/armor/{}_layer_{}.png", classic, layer),
                    ];
                    found = Self::find_in_jars(&v_jars, &cands);
                    if found.is_none() {
                        let bundled = self
                            .public_dir
                            .join(format!("assets/minecraft/armor/{}_layer_{}.png", classic, layer));
                        found = fs::read(bundled).ok();
                    }
                    break;
                }
            }
        }

        // 3. Mod armor heuristic
        if found.is_none() && ns != "minecraft" {
            let mat = name
                .strip_suffix("_helmet")
                .or_else(|| name.strip_suffix("_chestplate"))
                .or_else(|| name.strip_suffix("_leggings"))
                .or_else(|| name.strip_suffix("_boots"))
                .or_else(|| name.strip_suffix("_armor"))
                .unwrap_or(name);
            let cands = vec![
                format!("assets/{}/textures/entity/equipment/{}/{}.png", ns, equip_folder, mat),
                format!("assets/{}/textures/models/armor/{}_layer_{}.png", ns, mat, layer),
                format!("assets/{}/textures/armor/{}_layer_{}.png", ns, mat, layer),
            ];
            found = Self::find_in_jars(&w_jars, &cands);
        }

        let bytes = found?;
        self.cache_put(cache_key, bytes.clone());
        Some(bytes)
    }

    pub async fn get_player_skin(
        &self,
        name: &str,
        uuid: Option<&str>,
        games_dir: &Path,
    ) -> Vec<u8> {
        let safe_name: String = name
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
            .collect();
        let mut clean_uuid: String = uuid
            .unwrap_or("")
            .chars()
            .filter(|c| c.is_ascii_hexdigit() || *c == '-')
            .collect();

        // Try usercache.json across worlds if uuid missing
        if clean_uuid.is_empty() && !safe_name.is_empty() {
            if let Ok(worlds) = fs::read_dir(games_dir) {
                'outer: for w in worlds.flatten() {
                    let uc = w.path().join("usercache.json");
                    if let Ok(raw) = fs::read_to_string(&uc) {
                        if let Ok(arr) = serde_json::from_str::<Vec<Value>>(&raw) {
                            for entry in arr {
                                if entry["name"]
                                    .as_str()
                                    .map(|n| n.eq_ignore_ascii_case(&safe_name))
                                    .unwrap_or(false)
                                {
                                    if let Some(u) = entry["uuid"].as_str() {
                                        let sanitized: String = u
                                            .trim()
                                            .chars()
                                            .filter(|c| c.is_ascii_hexdigit() || *c == '-')
                                            .collect();
                                        if !sanitized.is_empty() {
                                            clean_uuid = sanitized;
                                            break 'outer;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        let cache_key = if !clean_uuid.is_empty() {
            clean_uuid.clone()
        } else if !safe_name.is_empty() {
            safe_name.to_lowercase()
        } else {
            "steve".to_string()
        };

        if let Ok(guard) = self.skin_cache.read() {
            if let Some(bytes) = guard.get(&cache_key) {
                return bytes.clone();
            }
        }

        let disk_dir = crate::services::config::app_support_dir().join("cache").join("skins");
        let disk_path = disk_dir.join(format!("{}.png", cache_key));
        if let Ok(bytes) = fs::read(&disk_path) {
            if bytes.len() > 500 {
                if let Ok(mut guard) = self.skin_cache.write() {
                    guard.insert(cache_key, bytes.clone());
                }
                return bytes;
            }
        }

        let mut urls = Vec::new();
        if !clean_uuid.is_empty() {
            urls.push(format!("https://crafatar.com/skins/{}", clean_uuid));
            urls.push(format!("https://mc-heads.net/skin/{}", clean_uuid));
            urls.push(format!("https://minotar.net/skin/{}", clean_uuid));
            urls.push(format!("https://visage.surgeplay.com/skin/{}", clean_uuid));
        }
        if !safe_name.is_empty() {
            urls.push(format!("https://minotar.net/skin/{}", safe_name));
            urls.push(format!("https://mc-heads.net/skin/{}", safe_name));
        }

        for url in urls {
            if let Ok(resp) = self.http.get(&url).send().await {
                if resp.status().is_success() {
                    if let Ok(bytes) = resp.bytes().await {
                        if bytes.len() > 500 && bytes.starts_with(&[0x89, 0x50, 0x4e, 0x47]) {
                            let vec = bytes.to_vec();
                            let _ = fs::create_dir_all(&disk_dir);
                            let _ = fs::write(&disk_path, &vec);
                            if let Ok(mut guard) = self.skin_cache.write() {
                                guard.insert(cache_key, vec.clone());
                            }
                            return vec;
                        }
                    }
                }
            }
        }

        let fallback = self.public_dir.join("assets/minecraft/skin/steve.png");
        fs::read(fallback).unwrap_or_default()
    }
}
