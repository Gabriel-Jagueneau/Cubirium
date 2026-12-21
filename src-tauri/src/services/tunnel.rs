use crate::services::config::{
    self, resolve_base_data_dir, CUBIRIUM_DOMAIN, DEFAULT_CUBIRIUM_HOST, DEFAULT_CUBIRIUM_PORT,
};
use base64::Engine as _;
use chrono::Local;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::Write as _;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::{TcpStream, UdpSocket};
use tokio::sync::{broadcast, mpsc, Mutex, RwLock};
use tokio::task::JoinHandle;

enum RelayStream {
    Plain(TcpStream),
    Tls(tokio_rustls::client::TlsStream<TcpStream>),
}

impl AsyncRead for RelayStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        match &mut *self {
            RelayStream::Plain(s) => Pin::new(s).poll_read(cx, buf),
            RelayStream::Tls(s) => Pin::new(s).poll_read(cx, buf),
        }
    }
}

impl AsyncWrite for RelayStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        match &mut *self {
            RelayStream::Plain(s) => Pin::new(s).poll_write(cx, buf),
            RelayStream::Tls(s) => Pin::new(s).poll_write(cx, buf),
        }
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match &mut *self {
            RelayStream::Plain(s) => Pin::new(s).poll_flush(cx),
            RelayStream::Tls(s) => Pin::new(s).poll_flush(cx),
        }
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        match &mut *self {
            RelayStream::Plain(s) => Pin::new(s).poll_shutdown(cx),
            RelayStream::Tls(s) => Pin::new(s).poll_shutdown(cx),
        }
    }
}

fn tls_connector() -> Result<tokio_rustls::TlsConnector, String> {
    static CONFIG: once_cell::sync::OnceCell<Arc<rustls::ClientConfig>> =
        once_cell::sync::OnceCell::new();
    let cfg = CONFIG.get_or_try_init(|| {
        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let mut root_store = rustls::RootCertStore::empty();
        root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        let client_cfg = rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .map_err(|e| format!("Config TLS invalide: {}", e))?
            .with_root_certificates(root_store)
            .with_no_client_auth();
        Ok::<Arc<rustls::ClientConfig>, String>(Arc::new(client_cfg))
    })?;
    Ok(tokio_rustls::TlsConnector::from(cfg.clone()))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicWorldInfo {
    pub world_name: String,
    pub mc_version: String,
    pub loader: String,
    pub game_mode: String,
    pub max_players: u32,
}

impl PublicWorldInfo {
    pub fn sanitized(&self) -> Value {
        let clean = |s: &str, max_len: usize| -> String {
            s.chars()
                .filter(|&c| c >= ' ' && c != '\x7f' && c != '<' && c != '>')
                .take(max_len)
                .collect()
        };
        json!({
            "worldName": clean(&self.world_name, 48),
            "mcVersion": clean(&self.mc_version, 24),
            "loader": clean(&self.loader, 20),
            "gameMode": clean(&self.game_mode, 16),
            "maxPlayers": self.max_players.clamp(1, 100),
        })
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TunnelState {
    pub status: String,
    pub public_address: Option<String>,
    pub active_port: Option<u16>,
    pub relay: String,
    pub provider: String,
    pub subdomain: Option<String>,
    pub domain_claimed: bool,
    pub bedrock_active: bool,
    pub bedrock_port: Option<u16>,
    pub connections_count: usize,
    pub retry_attempts: u32,
    pub last_logs: Vec<String>,
}

struct TunnelInner {
    status: String,
    public_address: Option<String>,
    active_port: Option<u16>,
    preferred_port: Option<u16>,
    provider: String,
    relay_host: String,
    relay_port: u16,
    auth_token: String,
    subdomain: String,
    domain_claimed: bool,
    client_id: String,
    owner_token: String,
    public_world_info: Option<PublicWorldInfo>,
    bedrock_active: bool,
    bedrock_port: Option<u16>,
    local_port: u16,
    local_bedrock_port: u16,
    connections_count: usize,
    retry_attempts: u32,
    should_run: bool,
    logs: VecDeque<String>,
    runner_task: Option<JoinHandle<()>>,
    stop_tx: Option<mpsc::Sender<()>>,
}

pub struct TunnelService {
    inner: Arc<RwLock<TunnelInner>>,
    sse_tx: broadcast::Sender<Value>,
    http_client: reqwest::Client,
}

impl TunnelService {
    pub fn new(sse_tx: broadcast::Sender<Value>) -> Self {
        let cfg = config::get_settings();
        let cached_addr = Self::load_cached_address();
        let initial_pub = if cfg.tunnel_provider == "cubirium" && !cfg.custom_domain_prefix.is_empty()
        {
            Some(format!("{}.{}", cfg.custom_domain_prefix, CUBIRIUM_DOMAIN))
        } else {
            cached_addr
        };

        let inner = TunnelInner {
            status: "STOPPED".to_string(),
            public_address: initial_pub,
            active_port: None,
            preferred_port: None,
            provider: cfg.tunnel_provider,
            relay_host: if cfg.tunnel_relay_host.is_empty() {
                DEFAULT_CUBIRIUM_HOST.to_string()
            } else {
                cfg.tunnel_relay_host
            },
            relay_port: if cfg.tunnel_relay_port == 0 {
                DEFAULT_CUBIRIUM_PORT
            } else {
                cfg.tunnel_relay_port
            },
            auth_token: cfg.tunnel_auth_token,
            subdomain: cfg.custom_domain_prefix,
            domain_claimed: cfg.domain_claimed,
            client_id: cfg.tunnel_client_id,
            owner_token: cfg.tunnel_owner_token,
            public_world_info: None,
            bedrock_active: false,
            bedrock_port: None,
            local_port: 25565,
            local_bedrock_port: 19132,
            connections_count: 0,
            retry_attempts: 0,
            should_run: false,
            logs: VecDeque::with_capacity(60),
            runner_task: None,
            stop_tx: None,
        };

        let http_client = reqwest::Client::builder()
            .timeout(Duration::from_secs(8))
            .build()
            .unwrap_or_default();

        Self {
            inner: Arc::new(RwLock::new(inner)),
            sse_tx,
            http_client,
        }
    }

    fn load_cached_address() -> Option<String> {
        let path = resolve_base_data_dir()
            .join("logs")
            .join("tunnel-address.json");
        let raw = fs::read_to_string(path).ok()?;
        let v: Value = serde_json::from_str(&raw).ok()?;
        v.get("address").and_then(|a| a.as_str()).map(|s| s.to_string())
    }

    fn save_cached_address(addr: &str) {
        let dir = resolve_base_data_dir().join("logs");
        let _ = fs::create_dir_all(&dir);
        let payload = json!({
            "address": addr,
            "updatedAt": Local::now().to_rfc3339(),
        });
        let _ = fs::write(
            dir.join("tunnel-address.json"),
            serde_json::to_string_pretty(&payload).unwrap_or_default(),
        );
    }

    fn append_log_inner(inner: &mut TunnelInner, msg: &str) {
        let line = format!("[{}] [Tunnel] {}", Local::now().format("%Y-%m-%d %H:%M:%S"), msg);
        if inner.logs.len() >= 50 {
            inner.logs.pop_front();
        }
        inner.logs.push_back(line.clone());

        let log_dir = resolve_base_data_dir().join("logs");
        let _ = fs::create_dir_all(&log_dir);
        if let Ok(mut f) = OpenOptions::new()
            .create(true)
            .append(true)
            .open(log_dir.join("tunnel.log"))
        {
            let _ = writeln!(f, "{}", line);
        }
    }

    pub async fn reload_config(&self) {
        let cfg = config::get_settings();
        let mut inner = self.inner.write().await;
        inner.provider = cfg.tunnel_provider;
        inner.relay_host = if cfg.tunnel_relay_host.is_empty() {
            DEFAULT_CUBIRIUM_HOST.to_string()
        } else {
            cfg.tunnel_relay_host
        };
        inner.relay_port = if cfg.tunnel_relay_port == 0 {
            DEFAULT_CUBIRIUM_PORT
        } else {
            cfg.tunnel_relay_port
        };
        inner.auth_token = cfg.tunnel_auth_token;
        inner.subdomain = cfg.custom_domain_prefix;
        inner.domain_claimed = cfg.domain_claimed;
        inner.client_id = cfg.tunnel_client_id;
        inner.owner_token = cfg.tunnel_owner_token;
        if inner.provider == "cubirium" && !inner.subdomain.is_empty() {
            inner.public_address = Some(format!("{}.{}", inner.subdomain, CUBIRIUM_DOMAIN));
        }
        let state = Self::snapshot(&inner);
        drop(inner);
        let _ = self.sse_tx.send(json!({ "type": "tunnel", "data": state }));
    }

    pub async fn set_public_world_info(&self, info: Option<PublicWorldInfo>) {
        let mut inner = self.inner.write().await;
        inner.public_world_info = info;
    }

    fn snapshot(inner: &TunnelInner) -> TunnelState {
        let last_logs: Vec<String> = inner
            .logs
            .iter()
            .rev()
            .take(20)
            .cloned()
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        TunnelState {
            status: inner.status.clone(),
            public_address: inner.public_address.clone(),
            active_port: inner.active_port,
            relay: inner.relay_host.clone(),
            provider: inner.provider.clone(),
            subdomain: if inner.subdomain.is_empty() {
                None
            } else {
                Some(inner.subdomain.clone())
            },
            domain_claimed: inner.domain_claimed,
            bedrock_active: inner.bedrock_active,
            bedrock_port: inner.bedrock_port,
            connections_count: inner.connections_count,
            retry_attempts: inner.retry_attempts,
            last_logs,
        }
    }

    pub async fn get_state(&self) -> TunnelState {
        let inner = self.inner.read().await;
        Self::snapshot(&inner)
    }

    pub fn saved_domain_path() -> std::path::PathBuf {
        config::app_support_dir().join(".saved-domain.json")
    }

    pub fn read_saved_domain() -> Option<Value> {
        let raw = fs::read_to_string(Self::saved_domain_path()).ok()?;
        let val: Value = serde_json::from_str(&raw).ok()?;
        let sub = val.get("subdomain").and_then(|v| v.as_str())?.trim().to_lowercase();
        if sub.is_empty() {
            return None;
        }
        Some(val)
    }

    pub fn write_saved_domain(val: &Value) {
        let p = Self::saved_domain_path();
        if let Some(parent) = p.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(s) = serde_json::to_string_pretty(val) {
            let _ = fs::write(p, s);
        }
    }

    pub fn clear_saved_domain() {
        let _ = fs::remove_file(Self::saved_domain_path());
    }

    pub async fn get_domain_status(&self) -> Value {
        let (subdomain, domain_claimed, bedrock_active, bedrock_port, client_id) = {
            let inner = self.inner.read().await;
            (
                inner.subdomain.clone(),
                inner.domain_claimed,
                inner.bedrock_active,
                inner.bedrock_port,
                inner.client_id.clone(),
            )
        };
        let full_domain = if subdomain.is_empty() {
            String::new()
        } else {
            format!("{}.{}", subdomain, CUBIRIUM_DOMAIN)
        };

        let mut saved_domain_info = Value::Null;
        if !domain_claimed || subdomain.is_empty() {
            if let Some(saved) = Self::read_saved_domain() {
                let s_sub = saved["subdomain"].as_str().unwrap_or("").to_string();
                let s_kept = saved["kept"].as_bool().unwrap_or(false);
                let s_expires = saved["expiresAt"].as_str().unwrap_or("").to_string();
                let s_cid = saved["clientId"].as_str().unwrap_or(&client_id).to_string();
                if !s_sub.is_empty() {
                    let check_res = self.check_subdomain_with_client(&s_sub, &s_cid).await;
                    if let Ok(chk) = check_res {
                        let available = chk["available"].as_bool().unwrap_or(false);
                        let owned_by_self = chk["ownedBySelf"].as_bool().unwrap_or(false);
                        let parked = chk["parked"].as_bool().unwrap_or(false);
                        let banned = chk["banned"].as_bool().unwrap_or(false);
                        if !banned && (owned_by_self || available) {
                            saved_domain_info = json!({
                                "subdomain": s_sub,
                                "fullDomain": format!("{}.{}", s_sub, CUBIRIUM_DOMAIN),
                                "kept": s_kept && owned_by_self,
                                "parked": parked,
                                "expiresAt": if !s_expires.is_empty() { Value::String(s_expires) } else { chk["parkedUntil"].clone() },
                                "available": true,
                                "ownedBySelf": owned_by_self,
                            });
                        } else {
                            // Domaine expiré/libéré et repris par un autre joueur : nettoyer le fichier local
                            Self::clear_saved_domain();
                        }
                    }
                }
            }
        }

        json!({
            "subdomain": subdomain,
            "fullDomain": full_domain,
            "claimed": domain_claimed,
            "bedrockActive": bedrock_active,
            "bedrockPort": bedrock_port,
            "savedDomain": saved_domain_info,
        })
    }

    async fn relay_base_url(&self) -> String {
        let inner = self.inner.read().await;
        if inner.relay_port == 443 {
            format!("https://{}", inner.relay_host)
        } else {
            format!("http://{}:{}", inner.relay_host, inner.relay_port)
        }
    }

    pub async fn check_subdomain(&self, subdomain: &str) -> Result<Value, (u16, String)> {
        let client_id = self.inner.read().await.client_id.clone();
        self.check_subdomain_with_client(subdomain, &client_id).await
    }

    pub async fn check_subdomain_with_client(
        &self,
        subdomain: &str,
        client_id: &str,
    ) -> Result<Value, (u16, String)> {
        let base = self.relay_base_url().await;
        let url = format!(
            "{}/api/cubirium/check?subdomain={}&clientId={}",
            base,
            percent_encoding::utf8_percent_encode(subdomain.trim(), percent_encoding::NON_ALPHANUMERIC),
            percent_encoding::utf8_percent_encode(client_id, percent_encoding::NON_ALPHANUMERIC),
        );
        let resp = self
            .http_client
            .get(&url)
            .header("Accept", "application/json")
            .send()
            .await
            .map_err(|e| (502, format!("Relais injoignable: {}", e)))?;
        let status = resp.status().as_u16();
        let body: Value = resp
            .json()
            .await
            .map_err(|e| (502, format!("Réponse relais invalide: {}", e)))?;
        if status >= 400 {
            let msg = body
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("Erreur vérification sous-domaine")
                .to_string();
            return Err((status, msg));
        }
        Ok(body)
    }

    pub async fn generate_subdomain(&self) -> Result<Value, (u16, String)> {
        let base = self.relay_base_url().await;
        let url = format!("{}/api/cubirium/generate", base);
        let resp = self
            .http_client
            .get(&url)
            .header("Accept", "application/json")
            .send()
            .await
            .map_err(|e| (502, format!("Relais injoignable: {}", e)))?;
        let status = resp.status().as_u16();
        let body: Value = resp
            .json()
            .await
            .map_err(|e| (502, format!("Réponse relais invalide: {}", e)))?;
        if status >= 400 {
            let msg = body
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("Erreur génération sous-domaine")
                .to_string();
            return Err((status, msg));
        }
        Ok(body)
    }

    pub async fn release_subdomain(&self, keep_days: u32) -> Option<Value> {
        let base = self.relay_base_url().await;
        let (sub, claimed, client_id, owner_token) = {
            let inner = self.inner.read().await;
            (
                inner.subdomain.clone(),
                inner.domain_claimed,
                inner.client_id.clone(),
                inner.owner_token.clone(),
            )
        };
        if !claimed || sub.trim().is_empty() || client_id.is_empty() || owner_token.is_empty() {
            return None;
        }
        let url = format!("{}/api/cubirium/release", base);
        let payload = json!({
            "clientId": client_id,
            "ownerToken": owner_token,
            "keepDays": keep_days,
        });
        let resp = self
            .http_client
            .post(&url)
            .header("Accept", "application/json")
            .json(&payload)
            .send()
            .await
            .ok();
        let body = if let Some(r) = resp {
            r.json::<Value>().await.ok()
        } else {
            None
        };
        if keep_days > 0 {
            let expires_at = body
                .as_ref()
                .and_then(|b| b["parkedUntil"].as_str())
                .map(|s| s.to_string())
                .unwrap_or_else(|| (chrono::Utc::now() + chrono::Duration::days(keep_days as i64)).to_rfc3339());
            let saved = json!({
                "subdomain": sub,
                "clientId": client_id,
                "ownerToken": owner_token,
                "kept": true,
                "savedAt": chrono::Utc::now().to_rfc3339(),
                "expiresAt": expires_at,
            });
            Self::write_saved_domain(&saved);
            return Some(saved);
        }
        // Libéré immédiatement : conserver uniquement le nom (sans jeton) pour pouvoir le reproposer s'il reste libre
        let saved = json!({
            "subdomain": sub,
            "kept": false,
            "savedAt": chrono::Utc::now().to_rfc3339(),
        });
        Self::write_saved_domain(&saved);
        Some(saved)
    }

    pub async fn claim_subdomain(
        &self,
        subdomain: Option<String>,
        auto_generate: bool,
    ) -> Result<Value, (u16, String)> {
        let base = self.relay_base_url().await;
        let (mut client_id, mut owner_token, old_sub, was_running, relay_host, relay_port) = {
            let inner = self.inner.read().await;
            (
                inner.client_id.clone(),
                inner.owner_token.clone(),
                inner.subdomain.clone(),
                inner.status == "RUNNING",
                inner.relay_host.clone(),
                inner.relay_port,
            )
        };

        let raw_sub = subdomain.unwrap_or_default().trim().to_lowercase();
        let clean_sub = raw_sub
            .strip_suffix(".cubirium.fr")
            .unwrap_or(&raw_sub)
            .to_string();

        // Si l'utilisateur reprend un domaine conservé 30 jours, restaurer l'identité propriétaire
        let mut restored_identity = false;
        if let Some(saved) = Self::read_saved_domain() {
            let s_sub = saved["subdomain"].as_str().unwrap_or("");
            let s_kept = saved["kept"].as_bool().unwrap_or(false);
            if s_kept && !clean_sub.is_empty() && s_sub.eq_ignore_ascii_case(&clean_sub) {
                if let (Some(cid), Some(tok)) = (
                    saved["clientId"].as_str().filter(|s| !s.is_empty()),
                    saved["ownerToken"].as_str().filter(|s| !s.is_empty()),
                ) {
                    client_id = cid.to_string();
                    owner_token = tok.to_string();
                    restored_identity = true;
                }
            }
        }

        let payload = json!({
            "subdomain": clean_sub,
            "clientId": client_id,
            "ownerToken": owner_token,
            "autoGenerate": auto_generate,
        });

        let url = format!("{}/api/cubirium/claim", base);
        let resp = self
            .http_client
            .post(&url)
            .header("Accept", "application/json")
            .json(&payload)
            .send()
            .await
            .map_err(|e| (502, format!("Relais injoignable: {}", e)))?;

        let status = resp.status().as_u16();
        let body: Value = resp
            .json()
            .await
            .map_err(|e| (502, format!("Réponse relais invalide: {}", e)))?;

        if status >= 400 || body.get("success").and_then(|v| v.as_bool()) != Some(true) {
            let msg = body
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("Impossible de réserver ce sous-domaine.")
                .to_string();
            return Err((if status >= 400 { status } else { 400 }, msg));
        }

        let claimed_sub = body
            .get("subdomain")
            .and_then(|v| v.as_str())
            .unwrap_or(&clean_sub)
            .to_string();
        let full_domain = body
            .get("fullDomain")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| format!("{}.{}", claimed_sub, CUBIRIUM_DOMAIN));
        let unchanged = body
            .get("unchanged")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let mut patch = json!({
            "customDomainPrefix": claimed_sub,
            "domainClaimed": true,
            "tunnelProvider": "cubirium",
            "tunnelRelayHost": relay_host,
            "tunnelRelayPort": relay_port,
        });
        if restored_identity {
            patch["tunnelClientId"] = json!(client_id);
            patch["tunnelOwnerToken"] = json!(owner_token);
        }
        let updated_cfg = config::save_settings_patch(&patch).map_err(|e| (500, e))?;
        Self::clear_saved_domain();

        self.reload_config().await;

        if was_running && claimed_sub != old_sub {
            let _ = Box::pin(self.restart(false)).await;
        }

        Ok(json!({
            "success": true,
            "subdomain": claimed_sub,
            "fullDomain": full_domain,
            "unchanged": unchanged,
            "settings": updated_cfg.to_public_json(),
        }))
    }

    pub async fn start(&self, local_port: Option<u16>) -> TunnelState {
        self.reload_config().await;
        {
            let mut inner = self.inner.write().await;
            if let Some(p) = local_port {
                inner.local_port = p;
            }
            if inner.should_run && (inner.status == "RUNNING" || inner.status == "STARTING") {
                return Self::snapshot(&inner);
            }
            if let Some(tx) = inner.stop_tx.take() {
                let _ = tx.try_send(());
            }
            if let Some(h) = inner.runner_task.take() {
                h.abort();
            }
            inner.should_run = true;
            inner.status = "STARTING".to_string();
            inner.retry_attempts = 0;
            Self::append_log_inner(&mut inner, "Démarrage du tunnel...");
        }

        // Auto-claim subdomain on first run if cubirium mode and none claimed yet
        let need_auto_claim = {
            let inner = self.inner.read().await;
            inner.provider == "cubirium" && (inner.subdomain.is_empty() || !inner.domain_claimed)
        };
        if need_auto_claim {
            let sub = {
                let inner = self.inner.read().await;
                if inner.subdomain.is_empty() {
                    None
                } else {
                    Some(inner.subdomain.clone())
                }
            };
            let auto_gen = sub.is_none();
            if let Err((_, e)) = self.claim_subdomain(sub, auto_gen).await {
                let mut inner = self.inner.write().await;
                Self::append_log_inner(&mut inner, &format!("Auto-claim échoué: {}", e));
            }
        }

        let (stop_tx, stop_rx) = mpsc::channel::<()>(4);
        let inner_arc = Arc::clone(&self.inner);
        let sse_tx = self.sse_tx.clone();

        let handle = tokio::spawn(async move {
            Self::run_loop(inner_arc, sse_tx, stop_rx).await;
        });

        let state = {
            let mut inner = self.inner.write().await;
            inner.stop_tx = Some(stop_tx);
            inner.runner_task = Some(handle);
            Self::snapshot(&inner)
        };
        let _ = self.sse_tx.send(json!({ "type": "tunnel", "data": state }));
        state
    }

    pub async fn stop(&self) -> TunnelState {
        let state = {
            let mut inner = self.inner.write().await;
            inner.should_run = false;
            if let Some(tx) = inner.stop_tx.take() {
                let _ = tx.try_send(());
            }
            if let Some(h) = inner.runner_task.take() {
                h.abort();
            }
            inner.status = "STOPPED".to_string();
            inner.active_port = None;
            inner.bedrock_active = false;
            inner.bedrock_port = None;
            inner.connections_count = 0;
            Self::append_log_inner(&mut inner, "Tunnel arrêté.");
            Self::snapshot(&inner)
        };
        let _ = self.sse_tx.send(json!({ "type": "tunnel", "data": state }));
        state
    }

    pub async fn restart(&self, force_new_port: bool) -> TunnelState {
        let local_port = {
            let mut inner = self.inner.write().await;
            if force_new_port {
                inner.preferred_port = None;
            }
            inner.local_port
        };
        self.stop().await;
        tokio::time::sleep(Duration::from_millis(250)).await;
        self.start(Some(local_port)).await
    }

    async fn open_relay_socket(
        host: &str,
        port: u16,
        is_cubirium: bool,
    ) -> Result<(RelayStream, Vec<u8>), String> {
        let raw_stream = tokio::time::timeout(
            Duration::from_secs(10),
            TcpStream::connect((host, port)),
        )
        .await
        .map_err(|_| "Timeout connexion au relais".to_string())?
        .map_err(|e| format!("Erreur connexion relais: {}", e))?;

        let _ = raw_stream.set_nodelay(true);

        let mut stream = if is_cubirium && port == 443 {
            let connector = tls_connector()?;
            let server_name = rustls::pki_types::ServerName::try_from(host.to_string())
                .map_err(|_| format!("Nom d'hôte TLS invalide: {}", host))?;
            let tls_stream = tokio::time::timeout(
                Duration::from_secs(10),
                connector.connect(server_name, raw_stream),
            )
            .await
            .map_err(|_| "Timeout handshake TLS relais".to_string())?
            .map_err(|e| format!("Erreur TLS relais: {}", e))?;
            RelayStream::Tls(tls_stream)
        } else {
            RelayStream::Plain(raw_stream)
        };

        if !is_cubirium {
            return Ok((stream, Vec::new()));
        }

        let upgrade_req = format!(
            "GET /_cubirium_tunnel HTTP/1.1\r\nHost: {}\r\nUpgrade: cubirium-tunnel\r\nConnection: Upgrade\r\n\r\n",
            host
        );
        stream
            .write_all(upgrade_req.as_bytes())
            .await
            .map_err(|e| format!("Erreur envoi upgrade: {}", e))?;

        let mut header_buf = Vec::with_capacity(512);
        let mut tmp = [0u8; 512];
        loop {
            let n = tokio::time::timeout(Duration::from_secs(10), stream.read(&mut tmp))
                .await
                .map_err(|_| "Timeout réponse upgrade HTTP 101".to_string())?
                .map_err(|e| format!("Erreur lecture upgrade: {}", e))?;
            if n == 0 {
                return Err("Connexion fermée avant HTTP 101".to_string());
            }
            header_buf.extend_from_slice(&tmp[..n]);
            if let Some(pos) = header_buf.windows(4).position(|w| w == b"\r\n\r\n") {
                let head = String::from_utf8_lossy(&header_buf[..pos]);
                if !head.starts_with("HTTP/1.1 101") {
                    return Err(format!(
                        "Upgrade refusé: {}",
                        head.lines().next().unwrap_or("?")
                    ));
                }
                let rest = header_buf[(pos + 4)..].to_vec();
                return Ok((stream, rest));
            }
            if header_buf.len() > 8192 {
                return Err("En-tête upgrade trop volumineux".to_string());
            }
        }
    }

    async fn run_loop(
        inner: Arc<RwLock<TunnelInner>>,
        sse_tx: broadcast::Sender<Value>,
        mut stop_rx: mpsc::Receiver<()>,
    ) {
        loop {
            let (
                should_run,
                provider,
                host,
                port,
                auth_token,
                subdomain,
                client_id,
                owner_token,
                preferred_port,
                local_port,
                local_bedrock_port,
                world_info,
            ) = {
                let g = inner.read().await;
                (
                    g.should_run,
                    g.provider.clone(),
                    g.relay_host.clone(),
                    g.relay_port,
                    g.auth_token.clone(),
                    g.subdomain.clone(),
                    g.client_id.clone(),
                    g.owner_token.clone(),
                    g.preferred_port,
                    g.local_port,
                    g.local_bedrock_port,
                    g.public_world_info.clone(),
                )
            };

            if !should_run {
                break;
            }

            let is_cubirium = provider == "cubirium";
            let connect_res = tokio::select! {
                _ = stop_rx.recv() => break,
                res = Self::open_relay_socket(&host, port, is_cubirium) => res,
            };

            let (stream, initial_rest) = match connect_res {
                Ok(v) => v,
                Err(e) => {
                    let delay_ms = {
                        let mut g = inner.write().await;
                        if !g.should_run {
                            break;
                        }
                        g.status = "RECONNECTING".to_string();
                        g.retry_attempts += 1;
                        if !is_cubirium && g.retry_attempts >= 3 {
                            g.preferred_port = None;
                        }
                        Self::append_log_inner(&mut g, &format!("Échec connexion: {}", e));
                        let st = Self::snapshot(&g);
                        let _ = sse_tx.send(json!({ "type": "tunnel", "data": st }));
                        let exp = (g.retry_attempts.saturating_sub(1)).min(8) as i32;
                        (1500.0 * 1.35f64.powi(exp)).min(15000.0) as u64
                    };
                    tokio::select! {
                        _ = stop_rx.recv() => break,
                        _ = tokio::time::sleep(Duration::from_millis(delay_ms)) => continue,
                    }
                }
            };

            // Connected! Send Hello frame delimited by NUL byte
            let hello = if is_cubirium {
                let mut obj = json!({
                    "Hello": 0,
                    "subdomain": subdomain,
                    "clientId": client_id,
                    "ownerToken": owner_token,
                    "bedrock": true,
                });
                if let Some(wi) = &world_info {
                    obj["worldInfo"] = wi.sanitized();
                }
                obj
            } else {
                let mut obj = json!({
                    "Hello": preferred_port.unwrap_or(0),
                });
                if !auth_token.is_empty() {
                    obj["auth"] = Value::String(auth_token.clone());
                    obj["token"] = Value::String(auth_token.clone());
                }
                obj
            };

            let (mut reader, writer) = tokio::io::split(stream);
            let writer = Arc::new(Mutex::new(writer));

            let hello_bytes = format!("{}\0", hello);
            if let Err(e) = writer.lock().await.write_all(hello_bytes.as_bytes()).await {
                let mut g = inner.write().await;
                Self::append_log_inner(&mut g, &format!("Erreur envoi Hello: {}", e));
                continue;
            }

            // Per-connection UDP peer map
            let udp_peers: Arc<Mutex<HashMap<String, (Arc<UdpSocket>, Instant)>>> =
                Arc::new(Mutex::new(HashMap::new()));

            let mut frame_buf = initial_rest;
            let mut read_chunk = [0u8; 8192];
            let mut last_activity = Instant::now();
            let mut watchdog = tokio::time::interval(Duration::from_secs(5));
            let mut watchdog_ticks: u64 = 0;
            let mut udp_cleanup = tokio::time::interval(Duration::from_secs(30));

            loop {
                // Process any complete \0-delimited frames already buffered
                let mut reconnect_now = false;
                while let Some(nul_pos) = frame_buf.iter().position(|&b| b == 0) {
                    let raw_frame: Vec<u8> = frame_buf.drain(..=nul_pos).collect();
                    let text = String::from_utf8_lossy(&raw_frame[..raw_frame.len() - 1]);
                    let trimmed = text.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    last_activity = Instant::now();

                    if let Ok(msg) = serde_json::from_str::<Value>(trimmed) {
                        let should_break = Self::handle_server_message(
                            &msg,
                            &inner,
                            &sse_tx,
                            &writer,
                            &udp_peers,
                            &host,
                            port,
                            is_cubirium,
                            &auth_token,
                            local_port,
                            local_bedrock_port,
                        )
                        .await;
                        if should_break {
                            frame_buf.clear();
                            reconnect_now = true;
                            break;
                        }
                    }
                }
                if reconnect_now {
                    break;
                }

                tokio::select! {
                    _ = stop_rx.recv() => {
                        return;
                    }
                    _ = watchdog.tick() => {
                        watchdog_ticks += 1;
                        let is_running = inner.read().await.status == "RUNNING";
                        if is_running {
                            if watchdog_ticks % 3 == 0 {
                                if writer.lock().await.write_all(b"{\"ping\":true}\0").await.is_err() {
                                    break;
                                }
                            }
                            if last_activity.elapsed() > Duration::from_secs(35) {
                                let mut g = inner.write().await;
                                Self::append_log_inner(&mut g, "Watchdog: inactivité > 35s, reconnexion...");
                                break;
                            }
                        }
                    }
                    _ = udp_cleanup.tick() => {
                        let mut peers = udp_peers.lock().await;
                        peers.retain(|_, (_, seen)| seen.elapsed() <= Duration::from_secs(60));
                    }
                    res = reader.read(&mut read_chunk) => {
                        match res {
                            Ok(0) => {
                                let mut g = inner.write().await;
                                Self::append_log_inner(&mut g, "Connexion contrôle fermée par le relais.");
                                break;
                            }
                            Ok(n) => {
                                last_activity = Instant::now();
                                if frame_buf.len() + n > 128 * 1024 {
                                    let mut g = inner.write().await;
                                    Self::append_log_inner(&mut g, "Trame relais trop volumineuse, reconnexion...");
                                    break;
                                }
                                frame_buf.extend_from_slice(&read_chunk[..n]);
                            }
                            Err(e) => {
                                let mut g = inner.write().await;
                                Self::append_log_inner(&mut g, &format!("Erreur socket contrôle: {}", e));
                                break;
                            }
                        }
                    }
                }
            }

            // Reconnect delay if still should_run
            let delay_ms = {
                let mut g = inner.write().await;
                if !g.should_run {
                    break;
                }
                g.status = "RECONNECTING".to_string();
                g.retry_attempts += 1;
                if !is_cubirium && g.retry_attempts >= 3 {
                    g.preferred_port = None;
                }
                let st = Self::snapshot(&g);
                let _ = sse_tx.send(json!({ "type": "tunnel", "data": st }));
                let exp = (g.retry_attempts.saturating_sub(1)).min(8) as i32;
                (1500.0 * 1.35f64.powi(exp)).min(15000.0) as u64
            };
            tokio::select! {
                _ = stop_rx.recv() => break,
                _ = tokio::time::sleep(Duration::from_millis(delay_ms)) => {}
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn handle_server_message(
        msg: &Value,
        inner: &Arc<RwLock<TunnelInner>>,
        sse_tx: &broadcast::Sender<Value>,
        writer: &Arc<Mutex<tokio::io::WriteHalf<RelayStream>>>,
        udp_peers: &Arc<Mutex<HashMap<String, (Arc<UdpSocket>, Instant)>>>,
        host: &str,
        port: u16,
        is_cubirium: bool,
        auth_token: &str,
        local_port: u16,
        local_bedrock_port: u16,
    ) -> bool {
        if let Some(s) = msg.as_str() {
            if s == "ping" {
                let _ = writer.lock().await.write_all(b"\"pong\"\0").await;
            }
            return false;
        }

        let Some(obj) = msg.as_object() else {
            return false;
        };

        if obj.get("ping").and_then(|v| v.as_bool()).unwrap_or(false)
            || obj.get("ping").map(|v| !v.is_null() && v != &Value::Bool(false)).unwrap_or(false)
        {
            let _ = writer.lock().await.write_all(b"{\"pong\":true}\0").await;
            return false;
        }

        if obj.contains_key("Heartbeat") || obj.contains_key("pong") {
            return false;
        }

        if let Some(err) = obj.get("Error").or_else(|| obj.get("error")) {
            let mut g = inner.write().await;
            Self::append_log_inner(&mut g, &format!("Erreur relais: {}", err));
            if !is_cubirium {
                g.preferred_port = None;
            }
            return true;
        }

        if obj.contains_key("Hello") || obj.contains_key("port") {
            let assigned = obj
                .get("Hello")
                .or_else(|| obj.get("port"))
                .and_then(|v| v.as_u64())
                .map(|p| p as u16);

            let state = {
                let mut g = inner.write().await;
                g.active_port = assigned;
                if is_cubirium {
                    let pub_addr = obj
                        .get("publicAddress")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| format!("{}.{}", g.subdomain, CUBIRIUM_DOMAIN));
                    g.public_address = Some(pub_addr.clone());
                    g.bedrock_active = obj
                        .get("bedrockActive")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    g.bedrock_port = obj
                        .get("bedrockPort")
                        .and_then(|v| v.as_u64())
                        .map(|p| p as u16);
                    Self::save_cached_address(&pub_addr);
                } else if let Some(p) = assigned {
                    g.preferred_port = Some(p);
                    let pub_addr = format!("{}:{}", host, p);
                    g.public_address = Some(pub_addr.clone());
                    Self::save_cached_address(&pub_addr);
                }
                g.status = "RUNNING".to_string();
                g.retry_attempts = 0;
                let addr_str = g.public_address.clone().unwrap_or_else(|| "?".to_string());
                Self::append_log_inner(&mut g, &format!("Tunnel actif : {}", addr_str));
                Self::snapshot(&g)
            };
            let _ = sse_tx.send(json!({ "type": "tunnel", "data": state }));
            return false;
        }

        if let Some(conn_val) = obj
            .get("Connection")
            .or_else(|| obj.get("connection"))
            .or_else(|| obj.get("id"))
        {
            let conn_json = conn_val.clone();
            let inner_c = Arc::clone(inner);
            let sse_c = sse_tx.clone();
            let host_c = host.to_string();
            let auth_c = auth_token.to_string();
            tokio::spawn(async move {
                Self::spawn_proxy_stream(
                    conn_json,
                    inner_c,
                    sse_c,
                    &host_c,
                    port,
                    is_cubirium,
                    &auth_c,
                    local_port,
                )
                .await;
            });
            return false;
        }

        if is_cubirium {
            if let Some(udp_in) = obj.get("UdpIn").and_then(|v| v.as_object()) {
                let peer = udp_in
                    .get("peer")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let data_b64 = udp_in.get("data").and_then(|v| v.as_str()).unwrap_or("");
                if !peer.is_empty() && !data_b64.is_empty() {
                    if let Ok(decoded) = base64::engine::general_purpose::STANDARD.decode(data_b64) {
                        Self::handle_incoming_udp(
                            peer,
                            decoded,
                            udp_peers,
                            writer,
                            local_bedrock_port,
                        )
                        .await;
                    }
                }
            }
        }

        false
    }

    #[allow(clippy::too_many_arguments)]
    async fn spawn_proxy_stream(
        conn_id: Value,
        inner: Arc<RwLock<TunnelInner>>,
        sse_tx: broadcast::Sender<Value>,
        host: &str,
        port: u16,
        is_cubirium: bool,
        auth_token: &str,
        local_port: u16,
    ) {
        let Ok((mut relay_sock, initial_rest)) =
            Self::open_relay_socket(host, port, is_cubirium).await
        else {
            return;
        };

        let Ok(mut local_sock) = TcpStream::connect(("127.0.0.1", local_port)).await else {
            return;
        };
        let _ = local_sock.set_nodelay(true);

        let accept_msg = if is_cubirium || auth_token.is_empty() {
            json!({ "Accept": conn_id })
        } else {
            json!({ "Accept": conn_id, "auth": auth_token, "token": auth_token })
        };
        let accept_str = format!("{}\0", accept_msg);
        if relay_sock.write_all(accept_str.as_bytes()).await.is_err() {
            return;
        }
        if !initial_rest.is_empty() && local_sock.write_all(&initial_rest).await.is_err() {
            return;
        }

        {
            let mut g = inner.write().await;
            g.connections_count += 1;
            let st = Self::snapshot(&g);
            let _ = sse_tx.send(json!({ "type": "tunnel", "data": st }));
        }

        let _ = tokio::io::copy_bidirectional(&mut relay_sock, &mut local_sock).await;

        {
            let mut g = inner.write().await;
            g.connections_count = g.connections_count.saturating_sub(1);
            let st = Self::snapshot(&g);
            let _ = sse_tx.send(json!({ "type": "tunnel", "data": st }));
        }
    }

    async fn handle_incoming_udp(
        peer: String,
        payload: Vec<u8>,
        udp_peers: &Arc<Mutex<HashMap<String, (Arc<UdpSocket>, Instant)>>>,
        writer: &Arc<Mutex<tokio::io::WriteHalf<RelayStream>>>,
        local_bedrock_port: u16,
    ) {
        let sock = {
            let mut map = udp_peers.lock().await;
            if let Some((existing, seen)) = map.get_mut(&peer) {
                *seen = Instant::now();
                Arc::clone(existing)
            } else {
                let Ok(new_sock) = UdpSocket::bind("127.0.0.1:0").await else {
                    return;
                };
                let new_sock = Arc::new(new_sock);
                map.insert(peer.clone(), (Arc::clone(&new_sock), Instant::now()));

                // Spawn reader for replies from local Bedrock server -> relay control socket
                let read_sock = Arc::clone(&new_sock);
                let peer_c = peer.clone();
                let writer_c = Arc::clone(writer);
                let peers_c = Arc::clone(udp_peers);
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    loop {
                        match tokio::time::timeout(
                            Duration::from_secs(65),
                            read_sock.recv(&mut buf),
                        )
                        .await
                        {
                            Ok(Ok(n)) if n > 0 => {
                                let b64 =
                                    base64::engine::general_purpose::STANDARD.encode(&buf[..n]);
                                let frame = format!(
                                    "{}\0",
                                    json!({ "UdpOut": { "peer": peer_c, "data": b64 } })
                                );
                                if writer_c.lock().await.write_all(frame.as_bytes()).await.is_err()
                                {
                                    break;
                                }
                            }
                            _ => break,
                        }
                    }
                    peers_c.lock().await.remove(&peer_c);
                });

                new_sock
            }
        };

        let _ = sock.send_to(&payload, ("127.0.0.1", local_bedrock_port)).await;
    }
}
