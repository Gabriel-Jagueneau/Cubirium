use crate::services::minecraft::MinecraftService;
use flate2::read::GzDecoder;
use regex::Regex;
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::Path;

fn roman_numeral(n: i64) -> String {
    match n {
        1 => "I".into(),
        2 => "II".into(),
        3 => "III".into(),
        4 => "IV".into(),
        5 => "V".into(),
        6 => "VI".into(),
        7 => "VII".into(),
        8 => "VIII".into(),
        9 => "IX".into(),
        10 => "X".into(),
        other => other.to_string(),
    }
}

fn translate_enchant_fr(id: &str) -> String {
    let clean = id.strip_prefix("minecraft:").unwrap_or(id);
    match clean {
        "sharpness" => "Tranchant",
        "smite" => "Châtiment",
        "bane_of_arthropods" => "Fléau des arthropodes",
        "knockback" => "Recul",
        "fire_aspect" => "Aura de feu",
        "looting" => "Butin",
        "sweeping_edge" | "sweeping" => "Affilage",
        "efficiency" => "Efficacité",
        "silk_touch" => "Toucher de soie",
        "unbreaking" => "Solidité",
        "fortune" => "Fortune",
        "power" => "Puissance",
        "punch" => "Frappe",
        "flame" => "Flamme",
        "infinity" => "Infinité",
        "protection" => "Protection",
        "fire_protection" => "Protection contre le feu",
        "feather_falling" => "Chute amortie",
        "blast_protection" => "Protection contre les explosions",
        "projectile_protection" => "Protection contre les projectiles",
        "respiration" => "Apnée",
        "aqua_affinity" => "Affinité aquatique",
        "thorns" => "Épines",
        "depth_strider" => "Agilité aquatique",
        "frost_walker" => "Semelles givrantes",
        "soul_speed" => "Agilité des âmes",
        "swift_sneak" => "Furtivité rapide",
        "mending" => "Raccommodage",
        "vanishing_curse" => "Malédiction de disparition",
        "binding_curse" => "Malédiction du lien éternel",
        "luck_of_the_sea" => "Chance de la mer",
        "lure" => "Appât",
        "loyalty" => "Loyauté",
        "impaling" => "Empalement",
        "riptide" => "Impulsion",
        "channeling" => "Canalisation",
        "multishot" => "Tir multiple",
        "quick_charge" => "Charge rapide",
        "piercing" => "Perforation",
        "density" => "Densité",
        "breach" => "Brèche",
        "wind_burst" => "Rafale de vent",
        other => {
            return other
                .replace('_', " ")
                .split_whitespace()
                .map(|w| {
                    let mut c = w.chars();
                    match c.next() {
                        Some(first) => first.to_uppercase().collect::<String>() + c.as_str(),
                        None => String::new(),
                    }
                })
                .collect::<Vec<_>>()
                .join(" ");
        }
    }
    .to_string()
}

fn vanilla_max_durability(id: &str) -> Option<i64> {
    let clean = id.strip_prefix("minecraft:").unwrap_or(id);
    Some(match clean {
        "netherite_sword" | "netherite_pickaxe" | "netherite_axe" | "netherite_shovel" | "netherite_hoe" => 2031,
        "diamond_sword" | "diamond_pickaxe" | "diamond_axe" | "diamond_shovel" | "diamond_hoe" => 1561,
        "iron_sword" | "iron_pickaxe" | "iron_axe" | "iron_shovel" | "iron_hoe" => 250,
        "stone_sword" | "stone_pickaxe" | "stone_axe" | "stone_shovel" | "stone_hoe" => 131,
        "wooden_sword" | "wooden_pickaxe" | "wooden_axe" | "wooden_shovel" | "wooden_hoe" => 59,
        "golden_sword" | "golden_pickaxe" | "golden_axe" | "golden_shovel" | "golden_hoe" => 32,
        "netherite_helmet" => 407,
        "netherite_chestplate" => 592,
        "netherite_leggings" => 555,
        "netherite_boots" => 481,
        "diamond_helmet" => 363,
        "diamond_chestplate" => 528,
        "diamond_leggings" => 495,
        "diamond_boots" => 429,
        "iron_helmet" => 165,
        "iron_chestplate" => 240,
        "iron_leggings" => 225,
        "iron_boots" => 195,
        "chainmail_helmet" => 165,
        "chainmail_chestplate" => 240,
        "chainmail_leggings" => 225,
        "chainmail_boots" => 195,
        "golden_helmet" => 77,
        "golden_chestplate" => 112,
        "golden_leggings" => 105,
        "golden_boots" => 91,
        "leather_helmet" => 55,
        "leather_chestplate" => 80,
        "leather_leggings" => 75,
        "leather_boots" => 65,
        "turtle_helmet" => 275,
        "bow" => 384,
        "crossbow" => 465,
        "trident" => 250,
        "mace" => 500,
        "shield" => 336,
        "elytra" => 432,
        "fishing_rod" => 64,
        "flint_and_steel" => 64,
        "shears" => 238,
        "brush" => 64,
        _ => return None,
    })
}

fn prettify_item_name(id: &str) -> String {
    let clean = id.split(':').nth(1).unwrap_or(id);
    clean
        .replace('_', " ")
        .split_whitespace()
        .map(|w| {
            let mut c = w.chars();
            match c.next() {
                Some(first) => first.to_uppercase().collect::<String>() + c.as_str(),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn parse_nbt_file(path: &Path) -> Option<Value> {
    let raw = fs::read(path).ok()?;
    let bytes = if raw.len() >= 2 && raw[0] == 0x1f && raw[1] == 0x8b {
        let mut dec = GzDecoder::new(&raw[..]);
        let mut out = Vec::new();
        dec.read_to_end(&mut out).ok()?;
        out
    } else {
        raw
    };
    let nbt_val: fastnbt::Value = fastnbt::from_bytes(&bytes).ok()?;
    Some(nbt_to_json(&nbt_val))
}

fn nbt_to_json(v: &fastnbt::Value) -> Value {
    match v {
        fastnbt::Value::Byte(b) => json!(*b),
        fastnbt::Value::Short(s) => json!(*s),
        fastnbt::Value::Int(i) => json!(*i),
        fastnbt::Value::Long(l) => json!(*l),
        fastnbt::Value::Float(f) => json!(*f),
        fastnbt::Value::Double(d) => json!(*d),
        fastnbt::Value::String(s) => Value::String(s.clone()),
        fastnbt::Value::ByteArray(arr) => Value::Array(arr.iter().map(|b| json!(*b)).collect()),
        fastnbt::Value::IntArray(arr) => Value::Array(arr.iter().map(|i| json!(*i)).collect()),
        fastnbt::Value::LongArray(arr) => Value::Array(arr.iter().map(|l| json!(*l)).collect()),
        fastnbt::Value::List(list) => Value::Array(list.iter().map(nbt_to_json).collect()),
        fastnbt::Value::Compound(map) => {
            let mut out = Map::new();
            for (k, val) in map {
                out.insert(k.clone(), nbt_to_json(val));
            }
            Value::Object(out)
        }
    }
}

pub fn find_player_uuid(world_path: &Path, player_name: &str) -> Option<String> {
    let target = player_name.trim().to_lowercase();
    if target.is_empty() {
        return None;
    }

    // 1. usercache.json & world/usercache.json
    for rel in ["usercache.json", "world/usercache.json"] {
        if let Ok(raw) = fs::read_to_string(world_path.join(rel)) {
            if let Ok(arr) = serde_json::from_str::<Vec<Value>>(&raw) {
                for entry in arr {
                    if entry["name"]
                        .as_str()
                        .map(|n| n.to_lowercase() == target)
                        .unwrap_or(false)
                    {
                        if let Some(u) = entry["uuid"].as_str() {
                            return Some(u.to_string());
                        }
                    }
                }
            }
        }
    }

    // 2. usernamecache.json (Forge/NeoForge: { uuid: name })
    for rel in ["usernamecache.json", "world/usernamecache.json"] {
        if let Ok(raw) = fs::read_to_string(world_path.join(rel)) {
            if let Ok(obj) = serde_json::from_str::<Map<String, Value>>(&raw) {
                for (u, n) in obj {
                    if n.as_str().map(|s| s.to_lowercase() == target).unwrap_or(false) {
                        return Some(u);
                    }
                }
            }
        }
    }

    // 3. ops.json, whitelist.json, banned-players.json
    for rel in ["ops.json", "whitelist.json", "banned-players.json"] {
        if let Ok(raw) = fs::read_to_string(world_path.join(rel)) {
            if let Ok(arr) = serde_json::from_str::<Vec<Value>>(&raw) {
                for entry in arr {
                    if entry["name"]
                        .as_str()
                        .map(|n| n.to_lowercase() == target)
                        .unwrap_or(false)
                    {
                        if let Some(u) = entry["uuid"].as_str() {
                            return Some(u.to_string());
                        }
                    }
                }
            }
        }
    }

    // 4. Single-file fallback
    for rel in [
        "world/players/stats",
        "players/stats",
        "world/stats",
        "stats",
        "world/players/data",
        "players/data",
        "world/playerdata",
        "playerdata",
    ] {
        let dir = world_path.join(rel);
        if let Ok(rd) = fs::read_dir(&dir) {
            let files: Vec<String> = rd
                .flatten()
                .filter_map(|e| {
                    let n = e.file_name().to_string_lossy().to_string();
                    if n.ends_with(".dat_old") {
                        return None;
                    }
                    if let Some(stem) = n.strip_suffix(".dat").or_else(|| n.strip_suffix(".json")) {
                        if stem.len() >= 32 {
                            return Some(stem.to_string());
                        }
                    }
                    None
                })
                .collect();
            if files.len() == 1 {
                return Some(files[0].clone());
            }
        }
    }

    // 5. logs/latest.log
    if let Ok(log) = fs::read_to_string(world_path.join("logs/latest.log")) {
        let pat = format!(
            r"(?i)UUID of player {} is ([0-9a-fA-F-]+)",
            regex::escape(player_name.trim())
        );
        if let Ok(re) = Regex::new(&pat) {
            if let Some(cap) = re.captures_iter(&log).last() {
                return Some(cap[1].to_string());
            }
        }
    }

    None
}

fn parse_item_entry(item: &Value, override_slot: Option<i64>) -> Option<Value> {
    let id = item["id"].as_str()?.to_string();
    let slot = override_slot
        .or_else(|| item["Slot"].as_i64())
        .unwrap_or(0);
    let count = item["count"]
        .as_i64()
        .or_else(|| item["Count"].as_i64())
        .unwrap_or(1);

    let mut enchants: Vec<Value> = Vec::new();
    let mut is_enchanted = false;
    let mut damage: Option<i64> = None;
    let mut max_damage: Option<i64> = vanilla_max_durability(&id);
    let mut custom_name: Option<String> = None;
    let mut dyed_color: Option<i64> = None;
    let mut skull_owner: Option<String> = None;
    let mut equippable: Option<Value> = None;

    // Modern Data Components (1.20.5+ / 26.x)
    if let Some(comps) = item["components"].as_object() {
        for key in ["minecraft:enchantments", "minecraft:stored_enchantments"] {
            if let Some(ec) = comps.get(key) {
                let levels = ec
                    .get("levels")
                    .and_then(|v| v.as_object())
                    .or_else(|| ec.as_object());
                if let Some(lv_map) = levels {
                    for (eid, lvl_v) in lv_map {
                        if let Some(lvl) = lvl_v.as_i64() {
                            let clean_id = eid.strip_prefix("minecraft:").unwrap_or(eid);
                            enchants.push(json!({
                                "id": clean_id,
                                "name": translate_enchant_fr(eid),
                                "level": lvl,
                                "romanLevel": roman_numeral(lvl),
                            }));
                        }
                    }
                }
            }
        }
        if comps
            .get("minecraft:enchantment_glint_override")
            .and_then(|v| v.as_bool())
            == Some(true)
        {
            is_enchanted = true;
        }
        if let Some(d) = comps.get("minecraft:damage").and_then(|v| v.as_i64()) {
            damage = Some(d);
        }
        if let Some(md) = comps.get("minecraft:max_damage").and_then(|v| v.as_i64()) {
            max_damage = Some(md);
        }
        if let Some(cn) = comps
            .get("minecraft:custom_name")
            .or_else(|| comps.get("minecraft:item_name"))
        {
            custom_name = extract_text_component(cn);
        }
        if let Some(dc) = comps.get("minecraft:dyed_color") {
            dyed_color = dc
                .as_i64()
                .or_else(|| dc.get("rgb").and_then(|v| v.as_i64()));
        }
        if let Some(prof) = comps.get("minecraft:profile") {
            skull_owner = prof
                .as_str()
                .map(|s| s.to_string())
                .or_else(|| prof.get("name").and_then(|v| v.as_str()).map(|s| s.to_string()));
        }
        if let Some(eq) = comps.get("minecraft:equippable").and_then(|v| v.as_object()) {
            let slot_str = eq.get("slot").and_then(|v| v.as_str()).unwrap_or("");
            let asset_id = eq
                .get("asset_id")
                .or_else(|| eq.get("model"))
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            equippable = Some(json!({ "slot": slot_str, "assetId": asset_id }));
        }
    }

    // Legacy NBT tag (< 1.20.5)
    if let Some(tag) = item["tag"].as_object() {
        for key in ["Enchantments", "StoredEnchantments"] {
            if let Some(arr) = tag.get(key).and_then(|v| v.as_array()) {
                for e in arr {
                    if let Some(eid) = e["id"].as_str() {
                        let lvl = e["lvl"].as_i64().unwrap_or(1);
                        let clean_id = eid.strip_prefix("minecraft:").unwrap_or(eid);
                        enchants.push(json!({
                            "id": clean_id,
                            "name": translate_enchant_fr(eid),
                            "level": lvl,
                            "romanLevel": roman_numeral(lvl),
                        }));
                    }
                }
            }
        }
        if let Some(d) = tag.get("Damage").and_then(|v| v.as_i64()) {
            damage = Some(d);
        }
        if let Some(disp) = tag.get("display").and_then(|v| v.as_object()) {
            if custom_name.is_none() {
                if let Some(n) = disp.get("Name") {
                    custom_name = extract_text_component(n);
                }
            }
            if dyed_color.is_none() {
                dyed_color = disp.get("color").and_then(|v| v.as_i64());
            }
        }
        if skull_owner.is_none() {
            if let Some(so) = tag.get("SkullOwner") {
                skull_owner = so
                    .as_str()
                    .map(|s| s.to_string())
                    .or_else(|| so.get("Name").and_then(|v| v.as_str()).map(|s| s.to_string()));
            }
        }
    }

    if !enchants.is_empty() {
        is_enchanted = true;
    }

    let (durability, durability_percent) = match (damage, max_damage) {
        (Some(d), Some(md)) if md > 0 => {
            let rem = (md - d).max(0);
            let pct = ((rem as f64 / md as f64) * 100.0).round() as i64;
            (Some(rem), Some(pct.clamp(0, 100)))
        }
        (None, Some(md)) if md > 0 => (Some(md), Some(100)),
        _ => (None, None),
    };

    Some(json!({
        "slot": slot,
        "id": id,
        "name": prettify_item_name(&id),
        "count": count,
        "enchants": enchants,
        "isEnchanted": is_enchanted,
        "damage": damage,
        "maxDamage": max_damage,
        "durability": durability,
        "durabilityPercent": durability_percent,
        "customName": custom_name,
        "dyedColor": dyed_color,
        "skullOwner": skull_owner,
        "equippable": equippable,
    }))
}

fn extract_text_component(val: &Value) -> Option<String> {
    if let Some(s) = val.as_str() {
        if s.trim().starts_with('{') {
            if let Ok(parsed) = serde_json::from_str::<Value>(s) {
                return extract_text_component(&parsed);
            }
        }
        return Some(s.trim_matches('"').to_string());
    }
    if let Some(obj) = val.as_object() {
        if let Some(t) = obj.get("text").and_then(|v| v.as_str()) {
            if !t.is_empty() {
                return Some(t.to_string());
            }
        }
        if let Some(extra) = obj.get("extra").and_then(|v| v.as_array()) {
            let joined: String = extra
                .iter()
                .filter_map(extract_text_component)
                .collect::<Vec<_>>()
                .join("");
            if !joined.is_empty() {
                return Some(joined);
            }
        }
    }
    None
}

pub async fn get_player_details(
    world_id: &str,
    player_name_or_uuid: &str,
    mc: &MinecraftService,
) -> Result<Value, String> {
    let world_path = mc.resolve_world_path(world_id)?;
    let state = mc.get_state().await;
    let is_online = state.active_world.as_deref() == Some(world_id)
        && state
            .players
            .iter()
            .any(|p| p.eq_ignore_ascii_case(player_name_or_uuid));

    if is_online && state.status == "RUNNING" {
        mc.trigger_silent_save(world_id).await;
        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
    }

    let props = mc.read_world_properties_map(&world_path);
    let level_name = props
        .get("level-name")
        .cloned()
        .unwrap_or_else(|| "world".to_string());
    let whitelist_enabled = props
        .get("white-list")
        .map(|v| v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);

    let players_data = mc.get_players_data(world_id).await?;
    let target_lower = player_name_or_uuid.trim().to_lowercase();

    let is_op = players_data["ops"]
        .as_array()
        .map(|a| {
            a.iter()
                .any(|x| x["name"].as_str().map(|s| s.to_lowercase()) == Some(target_lower.clone()))
        })
        .unwrap_or(false);
    let is_whitelisted = players_data["whitelist"]
        .as_array()
        .map(|a| {
            a.iter()
                .any(|x| x["name"].as_str().map(|s| s.to_lowercase()) == Some(target_lower.clone()))
        })
        .unwrap_or(false);
    let is_banned = players_data["bannedPlayers"]
        .as_array()
        .map(|a| {
            a.iter()
                .any(|x| x["name"].as_str().map(|s| s.to_lowercase()) == Some(target_lower.clone()))
        })
        .unwrap_or(false);

    let uuid = find_player_uuid(&world_path, player_name_or_uuid);
    let uuid_display = uuid.clone().unwrap_or_else(|| "Non généré".to_string());

    // Locate .dat NBT file
    let mut nbt: Option<Value> = None;
    if let Some(ref u) = uuid {
        let dat_candidates = [
            world_path.join(&level_name).join("players/data").join(format!("{}.dat", u)),
            world_path.join(&level_name).join("playerdata").join(format!("{}.dat", u)),
            world_path.join("world/players/data").join(format!("{}.dat", u)),
            world_path.join("world/playerdata").join(format!("{}.dat", u)),
            world_path.join("players/data").join(format!("{}.dat", u)),
            world_path.join("playerdata").join(format!("{}.dat", u)),
        ];
        for cand in dat_candidates {
            if cand.exists() {
                if let Some(parsed) = parse_nbt_file(&cand) {
                    nbt = Some(parsed);
                    break;
                }
            }
        }
    }

    let mut health = 20i64;
    let mut max_health = 20i64;
    let mut food_level = 20i64;
    let mut food_saturation = 5.0f64;
    let mut xp_level = 0i64;
    let mut xp_progress = 0.0f64;
    let mut selected_slot = 0i64;
    let mut game_mode = "survival".to_string();
    let mut pos = json!({ "x": 0, "y": 64, "z": 0, "dimension": "minecraft:overworld" });
    let mut spawn_pos = Value::Null;
    let mut last_death_pos = Value::Null;
    let mut inv_by_slot: HashMap<i64, Value> = HashMap::new();

    if let Some(ref root) = nbt {
        if let Some(h) = root["Health"].as_f64() {
            health = h.round() as i64;
        }
        if let Some(attrs) = root["attributes"]
            .as_array()
            .or_else(|| root["Attributes"].as_array())
        {
            for attr in attrs {
                let id = attr["id"]
                    .as_str()
                    .or_else(|| attr["Name"].as_str())
                    .unwrap_or("");
                if matches!(
                    id,
                    "minecraft:max_health" | "minecraft:generic.max_health" | "generic.maxHealth"
                ) {
                    let base = attr["base"]
                        .as_f64()
                        .or_else(|| attr["Base"].as_f64())
                        .unwrap_or(20.0);
                    max_health = (base.round() as i64).max(health).max(1);
                }
            }
        }
        max_health = max_health.max(health);

        if let Some(fl) = root["foodLevel"].as_f64() {
            food_level = fl.round() as i64;
        }
        if let Some(fsat) = root["foodSaturationLevel"].as_f64() {
            food_saturation = (fsat * 100.0).round() / 100.0;
        }
        if let Some(xl) = root["XpLevel"].as_i64() {
            xp_level = xl;
        }
        if let Some(xp) = root["XpP"].as_f64() {
            xp_progress = xp;
        }
        if let Some(ss) = root["SelectedItemSlot"].as_i64() {
            selected_slot = ss.clamp(0, 8);
        }
        if let Some(gm) = root["playerGameType"].as_i64() {
            game_mode = match gm {
                1 => "creative",
                2 => "adventure",
                3 => "spectator",
                _ => "survival",
            }
            .to_string();
        }

        let dim = root["Dimension"]
            .as_str()
            .unwrap_or("minecraft:overworld")
            .to_string();
        if let Some(p_arr) = root["Pos"].as_array() {
            if p_arr.len() >= 3 {
                let round2 = |v: &Value| (v.as_f64().unwrap_or(0.0) * 100.0).round() / 100.0;
                pos = json!({
                    "x": round2(&p_arr[0]),
                    "y": round2(&p_arr[1]),
                    "z": round2(&p_arr[2]),
                    "dimension": dim,
                });
            }
        }

        if let (Some(sx), Some(sy), Some(sz)) = (
            root["SpawnX"].as_i64(),
            root["SpawnY"].as_i64(),
            root["SpawnZ"].as_i64(),
        ) {
            let sdim = root["SpawnDimension"]
                .as_str()
                .unwrap_or("minecraft:overworld");
            spawn_pos = json!({ "x": sx, "y": sy, "z": sz, "dimension": sdim });
        }

        if let Some(ldl) = root["LastDeathLocation"].as_object() {
            if let Some(lp) = ldl.get("pos").and_then(|v| v.as_array()) {
                if lp.len() >= 3 {
                    last_death_pos = json!({
                        "x": lp[0].as_i64().unwrap_or(0),
                        "y": lp[1].as_i64().unwrap_or(0),
                        "z": lp[2].as_i64().unwrap_or(0),
                        "dimension": ldl.get("dimension").and_then(|v| v.as_str()).unwrap_or("minecraft:overworld"),
                    });
                }
            }
        }

        if let Some(inv_arr) = root["Inventory"].as_array() {
            for item in inv_arr {
                if let Some(parsed) = parse_item_entry(item, None) {
                    let s = parsed["slot"].as_i64().unwrap_or(0);
                    inv_by_slot.insert(s, parsed);
                }
            }
        }

        // MC 26.3+ equipment object
        if let Some(eq_obj) = root["equipment"].as_object() {
            let slot_map = [
                ("head", 103i64),
                ("chest", 102),
                ("legs", 101),
                ("feet", 100),
                ("offhand", -106),
                ("body", 102),
            ];
            for (k, slot_num) in slot_map {
                if let Some(item) = eq_obj.get(k) {
                    if let Some(parsed) = parse_item_entry(item, Some(slot_num)) {
                        inv_by_slot.insert(slot_num, parsed);
                    }
                }
            }
        }
    }

    if let Some(cached_gm) = mc.get_recent_player_gamemode(world_id, player_name_or_uuid).await {
        game_mode = cached_gm;
    }

    let mut inventory: Vec<Value> = inv_by_slot.into_values().collect();
    inventory.sort_by_key(|v| v["slot"].as_i64().unwrap_or(0));

    // Stats JSON
    let mut play_time_ticks = 0i64;
    let mut player_kills = 0i64;
    let mut deaths = 0i64;
    let mut mob_kills = 0i64;

    if let Some(ref u) = uuid {
        let stats_candidates = [
            world_path.join(&level_name).join("players/stats").join(format!("{}.json", u)),
            world_path.join(&level_name).join("stats").join(format!("{}.json", u)),
            world_path.join("world/players/stats").join(format!("{}.json", u)),
            world_path.join("world/stats").join(format!("{}.json", u)),
            world_path.join("players/stats").join(format!("{}.json", u)),
            world_path.join("stats").join(format!("{}.json", u)),
        ];
        for cand in stats_candidates {
            if let Ok(raw) = fs::read_to_string(&cand) {
                if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                    let custom = &v["stats"]["minecraft:custom"];
                    play_time_ticks = custom["minecraft:play_time"]
                        .as_i64()
                        .or_else(|| custom["minecraft:total_world_time"].as_i64())
                        .unwrap_or(0);
                    player_kills = custom["minecraft:player_kills"].as_i64().unwrap_or(0);
                    deaths = custom["minecraft:deaths"].as_i64().unwrap_or(0);
                    mob_kills = custom["minecraft:mob_kills"].as_i64().unwrap_or(0);
                    break;
                }
            }
        }
    }

    let total_secs = play_time_ticks / 20;
    let hours = total_secs / 3600;
    let mins = (total_secs % 3600) / 60;
    let play_time_formatted = if hours > 0 {
        format!("{} heure{}, {} min", hours, if hours > 1 { "s" } else { "" }, mins)
    } else {
        format!("{} min", mins)
    };
    let kdr = if deaths > 0 {
        format!("{:.2}", player_kills as f64 / deaths as f64)
    } else {
        format!("{:.1}", player_kills as f64)
    };

    Ok(json!({
        "worldId": world_id,
        "name": player_name_or_uuid,
        "uuid": uuid_display,
        "isOnline": is_online,
        "isOp": is_op,
        "isWhitelisted": is_whitelisted,
        "whitelistEnabled": whitelist_enabled,
        "isBanned": is_banned,
        "gameMode": game_mode,
        "health": health,
        "maxHealth": max_health,
        "foodLevel": food_level,
        "foodSaturation": food_saturation,
        "xpLevel": xp_level,
        "xpProgress": xp_progress,
        "selectedSlot": selected_slot,
        "position": pos,
        "spawnPosition": spawn_pos,
        "lastDeathPosition": last_death_pos,
        "inventory": inventory,
        "stats": {
            "playTimeFormatted": play_time_formatted,
            "playerKills": player_kills,
            "deaths": deaths,
            "mobKills": mob_kills,
            "kdr": kdr,
        }
    }))
}

pub async fn execute_player_action(
    world_id: &str,
    player_name: &str,
    action: &str,
    value: Option<Value>,
    mc: &MinecraftService,
) -> Result<Value, String> {
    let target = player_name.trim();
    if target.is_empty() {
        return Err("Nom du joueur requis.".to_string());
    }

    match action {
        "deleteData" | "deletePlayerData" => delete_player_data(world_id, target, mc).await,
        "ban" => {
            let reason = value
                .as_ref()
                .and_then(|v| v.as_str())
                .unwrap_or("Banni par un administrateur");
            mc.add_player(world_id, "bannedPlayers", target, Some(reason), None)
                .await?;
            Ok(json!({ "success": true, "control": "bannedPlayers", "state": true, "message": format!("{} a été banni.", target) }))
        }
        "unban" | "pardon" => {
            mc.remove_player(world_id, "bannedPlayers", target).await?;
            Ok(json!({ "success": true, "control": "bannedPlayers", "state": false, "message": format!("{} a été débanni.", target) }))
        }
        "toggleControl" => {
            let ctrl_raw = value
                .as_ref()
                .and_then(|v| v.get("control").and_then(|c| c.as_str()).or_else(|| v.as_str()))
                .unwrap_or("");
            let normalized = match ctrl_raw {
                "ban" | "banned" | "bannedPlayers" => "bannedPlayers",
                "op" | "ops" => "ops",
                "whitelist" => "whitelist",
                other => other,
            };
            let details = get_player_details(world_id, target, mc).await?;
            if normalized == "whitelist" && details["whitelistEnabled"].as_bool() != Some(true) {
                return Err("La liste blanche n'est pas activée sur ce monde.".to_string());
            }
            let current = match normalized {
                "ops" => details["isOp"].as_bool().unwrap_or(false),
                "whitelist" => details["isWhitelisted"].as_bool().unwrap_or(false),
                "bannedPlayers" => details["isBanned"].as_bool().unwrap_or(false),
                _ => false,
            };
            let desired = value
                .as_ref()
                .and_then(|v| v.get("state").and_then(|s| s.as_bool()))
                .unwrap_or(!current);
            if desired {
                mc.add_player(world_id, normalized, target, None, None).await?;
            } else {
                mc.remove_player(world_id, normalized, target).await?;
            }
            Ok(json!({
                "success": true,
                "control": normalized,
                "state": desired,
                "message": "Statut du joueur mis à jour.",
            }))
        }
        _ => {
            let details = get_player_details(world_id, target, mc).await?;
            let max_hp = details["maxHealth"].as_i64().unwrap_or(20);
            let cur_hp = details["health"].as_i64().unwrap_or(20);
            let cur_food = details["foodLevel"].as_i64().unwrap_or(20);
            let gm = details["gameMode"].as_str().unwrap_or("survival");

            match action {
                "health_full" | "heal" => {
                    mc.send_command(&format!("effect give {} instant_health 1 10 true", target), Some(world_id)).await?;
                    Ok(json!({ "success": true, "message": "Santé restaurée.", "health": max_hp }))
                }
                "health_add" => {
                    let diff = (max_hp - cur_hp).max(0);
                    if diff <= 2 {
                        mc.send_command(&format!("effect give {} instant_health 1 0 true", target), Some(world_id)).await?;
                    } else {
                        mc.send_command(&format!("effect give {} regeneration 3 1 true", target), Some(world_id)).await?;
                    }
                    let next = (cur_hp + 2).min(max_hp);
                    Ok(json!({ "success": true, "message": "Santé augmentée.", "health": next }))
                }
                "health_sub" => {
                    if gm == "creative" || gm == "spectator" {
                        return Err("Impossible d'infliger des dégâts en mode Créatif ou Spectateur.".to_string());
                    }
                    mc.send_command(&format!("damage {} 2 minecraft:starve", target), Some(world_id)).await?;
                    let next = (cur_hp - 2).max(1);
                    Ok(json!({ "success": true, "message": "Santé réduite.", "health": next }))
                }
                "health_empty" | "damage" | "drain_health" | "poison" | "kill" => {
                    if gm == "creative" || gm == "spectator" {
                        return Err("Impossible en mode Créatif ou Spectateur.".to_string());
                    }
                    let dmg = (cur_hp - 1).max(1);
                    mc.send_command(&format!("damage {} {} minecraft:starve", target, dmg), Some(world_id)).await?;
                    Ok(json!({ "success": true, "message": "Santé abaissée à 1 PV.", "health": 1 }))
                }
                "food_full" | "feed" => {
                    mc.send_command(&format!("effect give {} saturation 1 255 true", target), Some(world_id)).await?;
                    Ok(json!({ "success": true, "message": "Faim restaurée.", "foodLevel": 20 }))
                }
                "food_add" => {
                    mc.send_command(&format!("effect give {} saturation 1 0 true", target), Some(world_id)).await?;
                    Ok(json!({ "success": true, "message": "Nourriture ajoutée.", "foodLevel": (cur_food + 2).min(20) }))
                }
                "food_sub" => {
                    mc.send_command(&format!("effect give {} hunger 4 20 true", target), Some(world_id)).await?;
                    Ok(json!({ "success": true, "message": "Faim réduite.", "foodLevel": (cur_food - 2).max(0) }))
                }
                "food_empty" | "starve" => {
                    mc.send_command(&format!("effect give {} hunger 6 255 true", target), Some(world_id)).await?;
                    Ok(json!({ "success": true, "message": "Faim vidée.", "foodLevel": 0 }))
                }
                "xp" => {
                    let levels = value
                        .as_ref()
                        .and_then(|v| v.as_i64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
                        .unwrap_or(5);
                    mc.send_command(&format!("experience add {} {} levels", target, levels), Some(world_id)).await?;
                    Ok(json!({ "success": true, "message": format!("{} niveau(x) d'XP appliqué(s).", levels) }))
                }
                "gamemode" => {
                    let mode = value
                        .as_ref()
                        .and_then(|v| v.as_str())
                        .unwrap_or("survival")
                        .to_lowercase();
                    if !matches!(mode.as_str(), "survival" | "creative" | "adventure" | "spectator") {
                        return Err("Mode de jeu invalide.".to_string());
                    }
                    mc.send_command(&format!("gamemode {} {}", mode, target), Some(world_id)).await?;
                    mc.set_recent_player_gamemode(world_id, target, &mode).await;
                    Ok(json!({ "success": true, "message": format!("Mode de jeu changé en {}.", mode), "gameMode": mode }))
                }
                "teleport" => {
                    let dest = value
                        .as_ref()
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .trim();
                    if dest.is_empty() {
                        return Err("Destination de téléportation requise.".to_string());
                    }
                    mc.send_command(&format!("tp {} {}", target, dest), Some(world_id)).await?;
                    Ok(json!({ "success": true, "message": format!("{} téléporté vers {}.", target, dest) }))
                }
                _ => Err(format!("Action inconnue: {}", action)),
            }
        }
    }
}

pub async fn delete_player_data(
    world_id: &str,
    target_name: &str,
    mc: &MinecraftService,
) -> Result<Value, String> {
    let world_path = mc.resolve_world_path(world_id)?;
    let is_safe_stem = |s: &str| -> bool {
        !s.is_empty()
            && s != "."
            && s != ".."
            && !s.contains('/')
            && !s.contains('\\')
            && !s.contains(':')
            && !s.contains('\0')
            && !s.contains("..")
    };
    if !is_safe_stem(target_name) {
        return Err("Nom de joueur invalide.".to_string());
    }
    let state = mc.get_state().await;
    if state.status == "RUNNING" && state.active_world.as_deref() == Some(world_id) {
        let _ = mc
            .send_command(
                &format!("kick {} \"Vos donnees ont ete reinitialisees.\"", target_name),
                Some(world_id),
            )
            .await;
    }

    let uuid = find_player_uuid(&world_path, target_name).filter(|u| is_safe_stem(u));
    let mut stems: Vec<String> = vec![target_name.to_string()];
    if let Some(ref u) = uuid {
        stems.push(u.clone());
    }

    let props = mc.read_world_properties_map(&world_path);
    let level_name = props
        .get("level-name")
        .map(|s| s.trim().to_string())
        .filter(|s| is_safe_stem(s))
        .unwrap_or_else(|| "world".to_string());
    let subdirs = [
        "playerdata".to_string(),
        format!("{}/playerdata", level_name),
        "world/playerdata".to_string(),
        "players/data".to_string(),
        "stats".to_string(),
        format!("{}/stats", level_name),
        "world/stats".to_string(),
        "players/stats".to_string(),
        "advancements".to_string(),
        format!("{}/advancements", level_name),
        "world/advancements".to_string(),
        "players/advancements".to_string(),
    ];

    let mut deleted_files: Vec<String> = Vec::new();
    for sub in &subdirs {
        let dir = world_path.join(sub);
        for stem in &stems {
            for ext in ["dat", "dat_old", "json"] {
                let p = dir.join(format!("{}.{}", stem, ext));
                if p.exists() && fs::remove_file(&p).is_ok() {
                    deleted_files.push(p.to_string_lossy().to_string());
                }
            }
        }
    }

    let lower_name = target_name.to_lowercase();
    let lower_uuid = uuid.as_deref().map(|u| u.to_lowercase());
    let level_uc = format!("{}/usercache.json", level_name);
    for rel in [
        "usercache.json",
        level_uc.as_str(),
        "world/usercache.json",
        "ops.json",
        "whitelist.json",
        "banned-players.json",
    ] {
        let p = world_path.join(rel);
        if let Ok(raw) = fs::read_to_string(&p) {
            if let Ok(arr) = serde_json::from_str::<Vec<Value>>(&raw) {
                let before = arr.len();
                let filtered: Vec<Value> = arr
                    .into_iter()
                    .filter(|e| {
                        let name_match = e["name"]
                            .as_str()
                            .map(|s| s.to_lowercase() == lower_name)
                            .unwrap_or(false);
                        let uuid_match = lower_uuid
                            .as_ref()
                            .and_then(|lu| {
                                e["uuid"].as_str().map(|s| s.to_lowercase() == *lu)
                            })
                            .unwrap_or(false);
                        !(name_match || uuid_match)
                    })
                    .collect();
                if filtered.len() != before {
                    if let Ok(text) = serde_json::to_string_pretty(&filtered) {
                        let _ = fs::write(&p, text);
                    }
                }
            }
        }
    }

    mc.remove_online_player_from_state(target_name).await;

    Ok(json!({
        "success": true,
        "playerName": target_name,
        "uuid": uuid,
        "deletedFilesCount": deleted_files.len(),
        "deletedFiles": deleted_files,
        "message": format!("Données de {} supprimées ({} fichier(s)).", target_name, deleted_files.len()),
    }))
}
