#!/usr/bin/env node
"use strict";

const http = require("http");
const net = require("net");
const dgram = require("dgram");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const DOMAIN = "cubirium.fr";
const HTTP_PORT = Number(process.env.CUBIRIUM_HTTP_PORT || 7000);
const MC_JAVA_PORT = Number(process.env.CUBIRIUM_JAVA_PORT || 25565);
const MC_BEDROCK_PORT = Number(process.env.CUBIRIUM_BEDROCK_PORT || 25565);
const DATA_DIR = process.env.CUBIRIUM_DATA_DIR || __dirname;
const REGISTRY_PATH = path.join(DATA_DIR, "registry.json");
const ADMIN_STATE_PATH = path.join(DATA_DIR, "admin-state.json");
const ADMIN_SECRET_PATH = path.join(DATA_DIR, "admin-secret");

const MAX_REGISTRY_ENTRIES = 10000;
const MAX_NEW_CLAIMS_PER_IP_24H = 5;
const MAX_UPGRADE_SOCKETS = 200;
const MAX_TUNNELS_PER_IP = 5;
const MAX_PENDING_CONNS = 200;
const MAX_PENDING_PER_TUNNEL = 20;
const MAX_DATA_STREAMS_PER_TUNNEL = 100;
const MAX_UDP_PEERS = 256;
const UDP_PEER_TTL_MS = 60000;
const MAX_TRACKED_IPS = 5000;
const STATS_RETENTION_MS = 30 * 86400000;
const DOMAIN_KEEP_DAYS = 30;
const ADMIN_COOKIE_NAME = "cubirium_admin";
const ADMIN_SESSION_TTL_MS = 7 * 86400000;

let activeUpgradeSockets = 0;
const recentUdpPeers = new Map();
const dailyNewClaimsByIp = new Map();
let saveRegistryTimer = null;
let saveAdminTimer = null;

// ============================================================================
// Admin Secret (generated once, mode 0600)
// ============================================================================
function loadOrCreateAdminSecret() {
  if (process.env.CUBIRIUM_ADMIN_TOKEN && process.env.CUBIRIUM_ADMIN_TOKEN.trim().length >= 16) {
    return process.env.CUBIRIUM_ADMIN_TOKEN.trim();
  }
  try {
    if (fs.existsSync(ADMIN_SECRET_PATH)) {
      const existing = fs.readFileSync(ADMIN_SECRET_PATH, "utf8").trim();
      if (existing.length >= 16) return existing;
    }
  } catch (_) {}
  const generated = crypto.randomBytes(32).toString("hex");
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(ADMIN_SECRET_PATH, generated + "\n", { encoding: "utf8", mode: 0o600 });
  } catch (err) {
    console.error("[Admin] Could not persist admin secret:", err.message);
  }
  return generated;
}

const ADMIN_SECRET = loadOrCreateAdminSecret();
const ADMIN_SESSIONS = new Map(); // token -> expiresAt

function timingSafeEqualStr(a, b) {
  try {
    const ba = Buffer.from(String(a || ""), "utf8");
    const bb = Buffer.from(String(b || ""), "utf8");
    if (ba.length === 0 || ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
  } catch (_) {
    return false;
  }
}

function parseCookies(req) {
  const out = {};
  const raw = String(req.headers.cookie || "");
  if (!raw) return out;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function isAdminAuthorized(req) {
  const auth = String(req.headers.authorization || "");
  if (auth.startsWith("Bearer ")) {
    const tok = auth.slice(7).trim();
    if (timingSafeEqualStr(tok, ADMIN_SECRET)) return true;
  }
  const cookies = parseCookies(req);
  const sess = cookies[ADMIN_COOKIE_NAME];
  if (sess && ADMIN_SESSIONS.has(sess)) {
    const exp = ADMIN_SESSIONS.get(sess);
    if (exp > Date.now()) return true;
    ADMIN_SESSIONS.delete(sess);
  }
  return false;
}

function createAdminSession() {
  const tok = crypto.randomBytes(24).toString("hex");
  ADMIN_SESSIONS.set(tok, Date.now() + ADMIN_SESSION_TTL_MS);
  return tok;
}

// ============================================================================
// Persistent Admin State (Bans + 4 minimal metrics per IP)
// ============================================================================
const adminState = {
  bannedIps: {},     // ip -> { reason, createdAt }
  bannedDomains: {}, // sub -> { reason, createdAt }
  ipStats: {}        // ip -> { connections, bytesTransferred, rateLimitHits, lastSeenAt }
};

function loadAdminState() {
  try {
    if (fs.existsSync(ADMIN_STATE_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(ADMIN_STATE_PATH, "utf8"));
      if (parsed && typeof parsed === "object") {
        adminState.bannedIps = (parsed.bannedIps && typeof parsed.bannedIps === "object") ? parsed.bannedIps : {};
        adminState.bannedDomains = (parsed.bannedDomains && typeof parsed.bannedDomains === "object") ? parsed.bannedDomains : {};
        adminState.ipStats = (parsed.ipStats && typeof parsed.ipStats === "object") ? parsed.ipStats : {};
      }
    }
  } catch (err) {
    console.error("[AdminState] Load error:", err.message);
  }
}

function flushAdminStateSync() {
  if (saveAdminTimer) {
    clearTimeout(saveAdminTimer);
    saveAdminTimer = null;
  }
  try {
    const tmpPath = ADMIN_STATE_PATH + ".tmp";
    const payload = JSON.stringify(adminState, null, 2);
    fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, ADMIN_STATE_PATH);
  } catch (err) {
    console.error("[AdminState] Flush error:", err.message);
  }
}

function saveAdminState() {
  if (saveAdminTimer) return;
  saveAdminTimer = setTimeout(() => {
    saveAdminTimer = null;
    flushAdminStateSync();
  }, 1500);
}

function normalizeIp(raw) {
  let ip = String(raw || "unknown").trim();
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  return ip || "unknown";
}

function ensureIpStat(rawIp) {
  const ip = normalizeIp(rawIp);
  if (!ip || ip === "unknown" || ip === "127.0.0.1" || ip === "::1") return null;
  let rec = adminState.ipStats[ip];
  if (!rec) {
    const keys = Object.keys(adminState.ipStats);
    if (keys.length >= MAX_TRACKED_IPS) {
      // Drop oldest entry
      let oldestKey = keys[0];
      let oldestTs = Date.parse(adminState.ipStats[oldestKey].lastSeenAt || 0) || 0;
      for (const k of keys) {
        const ts = Date.parse(adminState.ipStats[k].lastSeenAt || 0) || 0;
        if (ts < oldestTs) {
          oldestTs = ts;
          oldestKey = k;
        }
      }
      delete adminState.ipStats[oldestKey];
    }
    rec = {
      connections: 0,
      bytesTransferred: 0,
      rateLimitHits: 0,
      lastSeenAt: new Date().toISOString()
    };
    adminState.ipStats[ip] = rec;
  }
  return rec;
}

function recordIpConnection(ip) {
  const rec = ensureIpStat(ip);
  if (!rec) return;
  rec.connections = (rec.connections || 0) + 1;
  rec.lastSeenAt = new Date().toISOString();
  saveAdminState();
}

function recordIpBytes(ip, bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return;
  const rec = ensureIpStat(ip);
  if (!rec) return;
  rec.bytesTransferred = (rec.bytesTransferred || 0) + n;
  rec.lastSeenAt = new Date().toISOString();
  saveAdminState();
}

function recordIpRateLimit(ip) {
  const rec = ensureIpStat(ip);
  if (!rec) return;
  rec.rateLimitHits = (rec.rateLimitHits || 0) + 1;
  rec.lastSeenAt = new Date().toISOString();
  saveAdminState();
}

function isIpBanned(rawIp) {
  const ip = normalizeIp(rawIp);
  return Boolean(adminState.bannedIps[ip]);
}

function isDomainBanned(rawSub) {
  const sub = normalizeSubdomain(rawSub);
  return Boolean(adminState.bannedDomains[sub]);
}

function pruneOldIpStats() {
  const now = Date.now();
  let changed = false;
  for (const [ip, rec] of Object.entries(adminState.ipStats)) {
    const ts = Date.parse(rec && rec.lastSeenAt || 0) || 0;
    if (now - ts > STATS_RETENTION_MS) {
      delete adminState.ipStats[ip];
      changed = true;
    }
  }
  if (changed) saveAdminState();
}

// ============================================================================
// Persistent Subdomain Registry (Atomic JSON with SHA-256 ownerToken hashes)
// ============================================================================
let registry = { bySubdomain: {}, byClientId: {} };

function flushRegistrySync() {
  if (saveRegistryTimer) {
    clearTimeout(saveRegistryTimer);
    saveRegistryTimer = null;
  }
  try {
    const tmpPath = REGISTRY_PATH + ".tmp";
    const payload = JSON.stringify({ bySubdomain: registry.bySubdomain }, null, 2);
    fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, REGISTRY_PATH);
  } catch (err) {
    console.error("[Registry] Flush error:", err.message);
  }
}

function sweepExpiredParkedDomains() {
  const now = Date.now();
  let removed = 0;
  for (const [sub, entry] of Object.entries(registry.bySubdomain)) {
    if (!entry || !entry.parkedUntil) continue;
    const exp = Date.parse(entry.parkedUntil);
    if (Number.isFinite(exp) && exp <= now) {
      if (entry.clientId && registry.byClientId[entry.clientId] === sub) {
        delete registry.byClientId[entry.clientId];
      }
      delete registry.bySubdomain[sub];
      removed++;
      console.log(`[Registry] Expired parked subdomain: ${sub}.${DOMAIN}`);
    }
  }
  if (removed > 0) saveRegistry();
}

function checkDailyClaimQuota(ip) {
  const now = Date.now();
  let rec = dailyNewClaimsByIp.get(ip);
  if (!rec || now - rec.start > 86400000) {
    rec = { start: now, count: 0 };
    dailyNewClaimsByIp.set(ip, rec);
  }
  if (rec.count >= MAX_NEW_CLAIMS_PER_IP_24H) return false;
  rec.count++;
  return true;
}

setInterval(() => {
  const now = Date.now();
  for (const [peer, ts] of recentUdpPeers.entries()) {
    if (now - ts > UDP_PEER_TTL_MS) recentUdpPeers.delete(peer);
  }
  for (const [k, rec] of dailyNewClaimsByIp.entries()) {
    if (now - rec.start > 86400000) dailyNewClaimsByIp.delete(k);
  }
  for (const [tok, exp] of ADMIN_SESSIONS.entries()) {
    if (exp <= now) ADMIN_SESSIONS.delete(tok);
  }
}, 30000).unref();

setInterval(() => {
  sweepExpiredParkedDomains();
  pruneOldIpStats();
}, 600000).unref();

process.on("SIGTERM", () => { flushRegistrySync(); flushAdminStateSync(); process.exit(0); });
process.on("SIGINT", () => { flushRegistrySync(); flushAdminStateSync(); process.exit(0); });

const SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{1,28}[a-z0-9])$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_RE = /^[0-9a-f]{32,128}$/i;

const RESERVED_SUBDOMAINS = new Set([
  "www", "api", "app", "admin", "root", "mail", "smtp", "imap", "pop", "ftp",
  "ssh", "ns1", "ns2", "dns", "cdn", "static", "assets", "cubirium", "play",
  "mc", "minecraft", "support", "help", "status", "auth", "login", "panel",
  "dashboard", "billing", "shop", "store", "docs", "blog", "dev", "staging",
  "test", "localhost", "oracle", "cosmic", "cosmicbot", "relay", "tunnel",
  "proxy", "server", "mod", "mods", "owner", "staff", "official", "system",
  "download", "downloads", "update", "updates", "beta", "alpha", "web", "db"
]);

const DEFAULT_WORDS = [
  "monde", "terre", "royaume", "ile", "vallee", "bastion", "citadelle",
  "atelier", "horizon", "foret", "sommet", "rivage", "oasis", "village"
];

function loadRegistry() {
  try {
    if (fs.existsSync(REGISTRY_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(REGISTRY_PATH, "utf8"));
      if (parsed && typeof parsed.bySubdomain === "object") {
        registry.bySubdomain = parsed.bySubdomain || {};
        registry.byClientId = {};
        for (const [sub, entry] of Object.entries(registry.bySubdomain)) {
          if (entry && entry.clientId) {
            registry.byClientId[entry.clientId] = sub;
          }
        }
      }
    }
    sweepExpiredParkedDomains();
  } catch (err) {
    console.error("[Registry] Load error:", err.message);
  }
}

function saveRegistry() {
  if (saveRegistryTimer) return;
  saveRegistryTimer = setTimeout(() => {
    saveRegistryTimer = null;
    flushRegistrySync();
  }, 500);
}

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}

function verifyTokenHash(token, expectedHex) {
  try {
    const a = Buffer.from(hashToken(token), "hex");
    const b = Buffer.from(String(expectedHex || ""), "hex");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (_) {
    return false;
  }
}

function normalizeSubdomain(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/\.cubirium\.fr$/i, "");
}

function validateSubdomainFormat(sub) {
  if (!sub) return { ok: false, reason: "Veuillez saisir un nom d'adresse." };
  if (sub.length < 3) return { ok: false, reason: "Minimum 3 caractères requis." };
  if (sub.length > 30) return { ok: false, reason: "Maximum 30 caractères autorisés." };
  if (!SUBDOMAIN_RE.test(sub)) {
    return {
      ok: false,
      reason: "Utilisez uniquement des lettres minuscules, chiffres et tirets (sans tiret au début ou à la fin)."
    };
  }
  if (sub.includes("--")) {
    return { ok: false, reason: "Les tirets consécutifs (--) ne sont pas autorisés." };
  }
  if (RESERVED_SUBDOMAINS.has(sub)) {
    return { ok: false, reason: "Ce nom est réservé." };
  }
  return { ok: true };
}

function generateUniqueSubdomain() {
  for (let i = 0; i < 100; i++) {
    const word = DEFAULT_WORDS[crypto.randomInt(0, DEFAULT_WORDS.length)];
    const num = crypto.randomBytes(2).toString("hex");
    const candidate = `${word}-${num}`;
    if (!registry.bySubdomain[candidate] && !RESERVED_SUBDOMAINS.has(candidate) && !isDomainBanned(candidate)) {
      return candidate;
    }
  }
  return `mc-${crypto.randomBytes(4).toString("hex")}`;
}

// ============================================================================
// Simple per-IP Rate Limiter
// ============================================================================
const rateBuckets = new Map();
function checkRateLimit(ip, bucketName, maxPerMin) {
  const key = `${bucketName}:${ip}`;
  const now = Date.now();
  let bucket = rateBuckets.get(key);
  if (!bucket || now - bucket.start > 60000) {
    bucket = { start: now, count: 0 };
    rateBuckets.set(key, bucket);
  }
  bucket.count++;
  const ok = bucket.count <= maxPerMin;
  if (!ok) recordIpRateLimit(ip);
  return ok;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of rateBuckets.entries()) {
    if (now - b.start > 120000) rateBuckets.delete(k);
  }
}, 60000).unref();

// ============================================================================
// Active Tunnels & Pending TCP Connections
// ============================================================================
const activeTunnels = new Map();
let activeBedrockTunnel = null;
const pendingConns = new Map();

function sendFrame(socket, obj) {
  if (!socket || socket.destroyed) return false;
  try {
    socket.write(JSON.stringify(obj) + "\0");
    return true;
  } catch (_) {
    return false;
  }
}

function closeTunnel(tunnel, reason) {
  if (!tunnel) return;
  if (tunnel.hbTimer) {
    clearInterval(tunnel.hbTimer);
    tunnel.hbTimer = null;
  }
  if (activeTunnels.get(tunnel.subdomain) === tunnel) {
    activeTunnels.delete(tunnel.subdomain);
  }
  if (activeBedrockTunnel === tunnel) {
    activeBedrockTunnel = null;
  }
  try {
    if (!tunnel.socket.destroyed) tunnel.socket.destroy();
  } catch (_) {}
  if (reason) {
    console.log(`[Tunnel] Closed ${tunnel.subdomain}.${DOMAIN} (${reason})`);
  }
}

function disconnectAllForIp(rawIp, reason) {
  const target = normalizeIp(rawIp);
  for (const t of Array.from(activeTunnels.values())) {
    if (normalizeIp(t.ip) === target) closeTunnel(t, reason);
  }
}

// ============================================================================
// Minecraft Java Handshake Parser
// ============================================================================
function readVarInt(buf, offset) {
  let num = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length && shift < 35) {
    const b = buf[pos++];
    num |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: num, next: pos };
    shift += 7;
  }
  return null;
}

function writeVarInt(val) {
  const out = [];
  let v = val >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return Buffer.from(out);
}

function buildMcPacket(packetId, payloadBuf) {
  const idBuf = writeVarInt(packetId);
  const body = Buffer.concat([idBuf, payloadBuf]);
  return Buffer.concat([writeVarInt(body.length), body]);
}

function buildMcString(str) {
  const s = Buffer.from(str, "utf8");
  return Buffer.concat([writeVarInt(s.length), s]);
}

function parseMcHandshake(buf) {
  const pktLen = readVarInt(buf, 0);
  if (!pktLen) return { needMore: true };
  if (pktLen.value <= 0 || pktLen.value > 4096) return { invalid: true };
  if (buf.length < pktLen.next + pktLen.value) return { needMore: true };

  let pos = pktLen.next;
  const pktId = readVarInt(buf, pos);
  if (!pktId || pktId.value !== 0) return { invalid: true };
  pos = pktId.next;

  const proto = readVarInt(buf, pos);
  if (!proto) return { invalid: true };
  pos = proto.next;

  const hostLen = readVarInt(buf, pos);
  if (!hostLen || hostLen.value < 1 || hostLen.value > 512) return { invalid: true };
  pos = hostLen.next;
  if (pos + hostLen.value + 2 > buf.length) return { invalid: true };

  let rawHost = buf.slice(pos, pos + hostLen.value).toString("utf8");
  pos += hostLen.value;
  pos += 2;

  const nextState = readVarInt(buf, pos);
  const stateVal = nextState ? nextState.value : 0;

  rawHost = rawHost.split("\0")[0].trim().toLowerCase().replace(/\.$/, "");
  return { host: rawHost, nextState: stateVal, protocol: proto.value };
}

function extractSubdomainFromHost(host) {
  const suffix = "." + DOMAIN;
  if (!host || !host.endsWith(suffix)) return null;
  const sub = host.slice(0, -suffix.length);
  if (!sub || sub.includes(".")) return null;
  return sub;
}

// ============================================================================
// HTTP Helpers & Public Pages
// ============================================================================
function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizePublicWorldInfo(raw) {
  if (!raw || typeof raw !== "object") return null;
  const clean = (v, max) => String(v || "").replace(/[\x00-\x1f\x7f<>]/g, "").trim().slice(0, max);
  const maxP = parseInt(raw.maxPlayers, 10);
  return {
    worldName: clean(raw.worldName, 48),
    mcVersion: clean(raw.mcVersion, 24),
    loader: clean(raw.loader, 20),
    gameMode: clean(raw.gameMode, 16),
    maxPlayers: Number.isFinite(maxP) && maxP > 0 && maxP <= 500 ? maxP : 20
  };
}

function formatDateFr(iso) {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "Inconnue";
    return d.toLocaleDateString("fr-FR", {
      day: "numeric",
      month: "long",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "Europe/Paris"
    });
  } catch (_) {
    return "Inconnue";
  }
}

function sendHtml(res, status, html, extraHeaders = {}, cspOverride = null) {
  const body = String(html || "");
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow",
    "X-Permitted-Cross-Domain-Policies": "none",
    "Cache-Control": "no-store",
    "Content-Security-Policy": cspOverride || "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
    ...extraHeaders
  };
  res.writeHead(status, headers);
  res.end(body);
}

function buildNotFoundPage(sub) {
  const label = sub ? escapeHtml(sub + "." + DOMAIN) : escapeHtml(DOMAIN);
  return '<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>' + label + ' - Introuvable</title>' +
    '<style>' +
    '*{box-sizing:border-box;margin:0;padding:0}' +
    'body{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:radial-gradient(ellipse 70% 45% at 50% 0%,rgba(239,68,68,.15),transparent 70%),#090a0f;color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}' +
    '.card{max-width:440px;width:100%;background:#11131c;border:1px solid rgba(255,255,255,.09);border-radius:18px;padding:30px 26px;text-align:center;box-shadow:0 24px 60px rgba(0,0,0,.6)}' +
    'h1{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:1.25rem;font-weight:700;margin-bottom:8px;color:#fff;word-break:break-word}' +
    'p{font-size:.86rem;color:#94a3b8;line-height:1.5;margin-bottom:20px}' +
    'a{display:inline-block;padding:8px 18px;border-radius:999px;background:linear-gradient(135deg,#6366f1,#a855f7);color:#fff;text-decoration:none;font-size:.82rem;font-weight:600}' +
    '</style></head><body><main class="card">' +
    '<h1>' + label + '</h1>' +
    '<p>Aucun serveur Cubirium n\'est associé à cette adresse.</p>' +
    '<a href="https://cubirium.fr">Découvrir Cubirium</a>' +
    '</main></body></html>';
}

function buildSuspendedPage(sub) {
  const label = sub ? escapeHtml(sub + "." + DOMAIN) : escapeHtml(DOMAIN);
  return '<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>' + label + ' - Suspendu</title>' +
    '<style>' +
    '*{box-sizing:border-box;margin:0;padding:0}' +
    'body{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:#090a0f;color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}' +
    '.card{max-width:440px;width:100%;background:#11131c;border:1px solid rgba(239,68,68,.28);border-radius:18px;padding:30px 26px;text-align:center}' +
    'h1{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:1.2rem;font-weight:700;margin-bottom:8px;color:#fecaca}' +
    'p{font-size:.86rem;color:#94a3b8;line-height:1.5}' +
    '</style></head><body><main class="card">' +
    '<h1>' + label + '</h1>' +
    '<p>Cette adresse a été suspendue par l\'administrateur du relais.</p>' +
    '</main></body></html>';
}

function buildRateLimitPage() {
  return '<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Trop de requêtes - Cubirium</title>' +
    '<style>' +
    '*{box-sizing:border-box;margin:0;padding:0}' +
    'body{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:#090a0f;color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}' +
    '.card{max-width:440px;width:100%;background:#11131c;border:1px solid rgba(245,158,11,.25);border-radius:18px;padding:30px 26px;text-align:center}' +
    'h1{font-size:1.24rem;font-weight:700;margin-bottom:8px;color:#fff}' +
    'p{font-size:.86rem;color:#94a3b8;line-height:1.5}' +
    '</style></head><body><main class="card">' +
    '<h1>Trop de requêtes</h1>' +
    '<p>Veuillez patienter quelques instants avant de réessayer.</p>' +
    '</main></body></html>';
}

function buildWorldPublicPage(sub, entry, tunnel) {
  const fullAddr = escapeHtml(sub + "." + DOMAIN);
  const online = Boolean(tunnel);
  const lastSeen = escapeHtml(formatDateFr(entry.lastSeenAt || entry.updatedAt || entry.createdAt));
  const statusLabel = online ? "En ligne" : (entry.parkedUntil ? "Réservé" : "Hors ligne");
  const statusClass = online ? "status--online" : "status--offline";
  const activityText = online
    ? "Actif en ce moment"
    : (entry.parkedUntil
      ? ("Réservé temporairement jusqu'au " + escapeHtml(formatDateFr(entry.parkedUntil)))
      : ("Dernière activité : " + lastSeen));

  return '<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>' + fullAddr + ' - Cubirium</title>' +
    '<style>' +
    '*{box-sizing:border-box;margin:0;padding:0}' +
    'body{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;background:radial-gradient(ellipse 70% 45% at 50% 0%,rgba(99,102,241,.18),transparent 70%),#090a0f;color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}' +
    '.card{max-width:460px;width:100%;background:#11131c;border:1px solid rgba(255,255,255,.09);border-radius:18px;padding:28px;box-shadow:0 24px 60px rgba(0,0,0,.6)}' +
    '.top{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:18px;flex-wrap:wrap}' +
    '.brand{font-size:.76rem;font-weight:700;letter-spacing:.05em;text-transform:uppercase;color:#94a3b8}' +
    '.status{display:inline-flex;align-items:center;gap:7px;font-size:.76rem;font-weight:600;padding:4px 11px;border-radius:999px;border:1px solid rgba(255,255,255,.1)}' +
    '.status-dot{width:8px;height:8px;border-radius:50%}' +
    '.status--online{background:rgba(16,185,129,.14);border-color:rgba(16,185,129,.35);color:#6ee7b7}' +
    '.status--online .status-dot{background:#10b981;box-shadow:0 0 8px #10b981}' +
    '.status--offline{background:rgba(148,163,184,.1);border-color:rgba(148,163,184,.2);color:#94a3b8}' +
    '.status--offline .status-dot{background:#64748b}' +
    'h1{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:1.32rem;font-weight:700;letter-spacing:-.02em;margin-bottom:8px;color:#fff;word-break:break-word}' +
    '.activity{font-size:.86rem;color:#94a3b8;margin-bottom:20px}' +
    '.footer{display:flex;align-items:center;justify-content:space-between;gap:10px;padding-top:14px;border-top:1px solid rgba(255,255,255,.07);font-size:.75rem;color:#64748b}' +
    '.footer a{color:#a5b4fc;text-decoration:none;font-weight:600}' +
    '.footer a:hover{text-decoration:underline}' +
    '</style></head><body><main class="card">' +
    '<div class="top"><span class="brand">Serveur Cubirium</span><span class="status ' + statusClass + '"><span class="status-dot"></span>' + statusLabel + '</span></div>' +
    '<h1>' + fullAddr + '</h1>' +
    '<p class="activity">' + activityText + '</p>' +
    '<div class="footer"><span>Relais Cubirium</span><a href="https://cubirium.fr">cubirium.fr</a></div>' +
    '</main></body></html>';
}

const ADMIN_ICON_DATA_URI = "data:image/png;base64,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";

function buildAdminPanelHtml() {
  return `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Cubirium - Relais</title>
<link rel="icon" type="image/png" href="${ADMIN_ICON_DATA_URI}">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600&family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap" rel="stylesheet">
<style>
  :root {
    color-scheme: dark;
    --bg-main: #0a0d14;
    --bg-surface: #101522;
    --bg-card: #151c2e;
    --bg-card-hover: #1b243b;
    --bg-terminal: #07090e;
    --border-color: rgba(255, 255, 255, 0.08);
    --border-strong: rgba(255, 255, 255, 0.14);
    --border-active: rgba(99, 102, 241, 0.42);
    --text-main: #f1f5f9;
    --text-muted: #94a3b8;
    --text-dim: #64748b;
    --accent-green: #10b981;
    --accent-green-glow: rgba(16, 185, 129, 0.22);
    --accent-indigo: #6366f1;
    --accent-indigo-hover: #4f46e5;
    --accent-amber: #f59e0b;
    --accent-red: #ef4444;
    --radius-sm: 8px;
    --radius-md: 12px;
    --radius-lg: 18px;
    --radius-pill: 9999px;
    --shadow-main: 0 12px 34px -10px rgba(0, 0, 0, 0.65);
    --shadow-card: 0 4px 20px -2px rgba(0, 0, 0, 0.45);
    --font-sans: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    --font-mono: 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }

  * {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
    font-family: var(--font-sans);
    -webkit-font-smoothing: antialiased;
    scrollbar-width: thin;
    scrollbar-color: rgba(255, 255, 255, 0.2) transparent;
  }

  *::-webkit-scrollbar { width: 5px; height: 5px; }
  *::-webkit-scrollbar-track { background: transparent; }
  *::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, 0.2); border-radius: 9999px; }
  *::-webkit-scrollbar-thumb:hover { background: rgba(255, 255, 255, 0.38); }

  html, body {
    height: 100%;
    background: var(--bg-main);
    color: var(--text-main);
    font-size: 14px;
    line-height: 1.45;
    overflow: hidden;
  }

  .mono {
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
  }

  button {
    font: inherit;
    cursor: pointer;
    border: none;
    background: transparent;
    color: inherit;
  }

  button:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  /* Ambient background glow */
  .ambient {
    position: fixed;
    inset: 0;
    pointer-events: none;
    z-index: 0;
    background:
      radial-gradient(640px 420px at 12% 8%, rgba(99, 102, 241, 0.12), transparent 70%),
      radial-gradient(520px 360px at 88% 92%, rgba(16, 185, 129, 0.08), transparent 70%);
  }

  /* Boot loader */
  .boot-view {
    position: fixed;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 14px;
    z-index: 10;
    background: var(--bg-main);
  }

  .boot-spinner {
    width: 26px;
    height: 26px;
    border-radius: 50%;
    border: 2.5px solid rgba(255, 255, 255, 0.12);
    border-top-color: var(--accent-indigo);
    animation: spin 0.75s linear infinite;
  }

  @keyframes spin {
    to { transform: rotate(360deg); }
  }

  /* Buttons matching desktop app */
  .btn-primary {
    background: var(--accent-indigo);
    color: #fff;
    font-size: 0.84rem;
    font-weight: 600;
    padding: 9px 18px;
    border-radius: var(--radius-pill);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    box-shadow: 0 4px 14px rgba(99, 102, 241, 0.28);
    transition: background-color 0.18s ease, transform 0.15s ease, box-shadow 0.18s ease;
  }
  .btn-primary:hover:not(:disabled) { background: var(--accent-indigo-hover); }

  .btn-secondary {
    background: var(--bg-card);
    color: var(--text-muted);
    border: 1px solid var(--border-color);
    font-size: 0.82rem;
    font-weight: 600;
    padding: 7px 14px;
    border-radius: var(--radius-pill);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    transition: background-color 0.18s ease, color 0.18s ease, border-color 0.18s ease;
  }
  .btn-secondary:hover:not(:disabled) {
    color: var(--text-main);
    background: rgba(255, 255, 255, 0.08);
    border-color: var(--border-strong);
  }

  .btn-icon {
    width: 32px;
    height: 32px;
    border-radius: var(--radius-pill);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid var(--border-color);
    color: var(--text-muted);
    transition: background-color 0.16s ease, color 0.16s ease, border-color 0.16s ease;
  }
  .btn-icon:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.09);
    color: var(--text-main);
    border-color: var(--border-strong);
  }
  .btn-icon.is-spinning svg {
    animation: spin 0.7s linear infinite;
  }

  .btn-act {
    height: 29px;
    padding: 0 11px;
    border-radius: var(--radius-pill);
    font-size: 0.76rem;
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    border: 1px solid var(--border-color);
    background: rgba(255, 255, 255, 0.04);
    color: var(--text-muted);
    white-space: nowrap;
    transition: background-color 0.16s ease, color 0.16s ease, border-color 0.16s ease, transform 0.15s ease;
  }
  .btn-act:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.09);
    color: var(--text-main);
  }
  .btn-act--danger {
    background: rgba(239, 68, 68, 0.12);
    border-color: rgba(239, 68, 68, 0.28);
    color: #fca5a5;
  }
  .btn-act--danger:hover:not(:disabled) {
    background: rgba(239, 68, 68, 0.22);
    border-color: rgba(239, 68, 68, 0.45);
    color: #fecaca;
  }
  .btn-act--confirm {
    background: rgba(220, 38, 38, 0.92);
    border-color: rgba(255, 255, 255, 0.2);
    color: #fff;
  }
  .btn-act--confirm:hover:not(:disabled) {
    background: rgba(239, 68, 68, 1);
  }
  .btn-act--ok {
    background: rgba(16, 185, 129, 0.12);
    border-color: rgba(16, 185, 129, 0.28);
    color: #6ee7b7;
  }
  .btn-act--ok:hover:not(:disabled) {
    background: rgba(16, 185, 129, 0.22);
    border-color: rgba(16, 185, 129, 0.45);
    color: #a7f3d0;
  }

  .btn-danger-full {
    width: 100%;
    height: 36px;
    border-radius: var(--radius-pill);
    background: rgba(239, 68, 68, 0.16);
    border: 1px solid rgba(239, 68, 68, 0.34);
    color: #fca5a5;
    font-size: 0.82rem;
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    transition: background-color 0.16s ease, border-color 0.16s ease, color 0.16s ease;
  }
  .btn-danger-full:hover:not(:disabled) {
    background: rgba(239, 68, 68, 0.28);
    border-color: rgba(239, 68, 68, 0.55);
    color: #fff;
  }

  /* Login screen */
  .login-shell {
    position: relative;
    z-index: 2;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
  }

  .login-card {
    width: 100%;
    max-width: 400px;
    padding: 34px 30px 28px;
    border-radius: var(--radius-lg);
    background: rgba(16, 21, 34, 0.88);
    backdrop-filter: blur(22px) saturate(160%);
    -webkit-backdrop-filter: blur(22px) saturate(160%);
    border: 1px solid var(--border-strong);
    box-shadow: var(--shadow-main);
    animation: cardIn 0.3s cubic-bezier(0.22, 1, 0.36, 1);
  }

  @keyframes cardIn {
    from { opacity: 0; transform: translateY(10px) scale(0.985); }
    to { opacity: 1; transform: translateY(0) scale(1); }
  }

  .login-card.is-shake {
    animation: shakeX 0.32s ease;
  }
  @keyframes shakeX {
    0%, 100% { transform: translateX(0); }
    20% { transform: translateX(-7px); }
    40% { transform: translateX(6px); }
    60% { transform: translateX(-4px); }
    80% { transform: translateX(3px); }
  }

  .login-brand {
    display: flex;
    align-items: center;
    gap: 12px;
    margin-bottom: 22px;
  }
  .login-logo {
    width: 40px;
    height: 40px;
    border-radius: 11px;
    box-shadow: 0 6px 18px rgba(0, 0, 0, 0.4);
  }
  .login-brand h1 {
    font-size: 1.15rem;
    font-weight: 800;
    letter-spacing: -0.02em;
    color: var(--text-main);
  }
  .login-brand p {
    font-size: 0.78rem;
    color: var(--text-muted);
    margin-top: 1px;
  }

  .field-label {
    display: block;
    font-size: 0.76rem;
    font-weight: 600;
    color: var(--text-muted);
    margin-bottom: 7px;
  }

  .input-wrap {
    position: relative;
    display: flex;
    align-items: center;
    margin-bottom: 14px;
  }

  .input-field {
    width: 100%;
    height: 38px;
    padding: 0 12px;
    border-radius: var(--radius-md);
    background: var(--bg-terminal);
    border: 1px solid var(--border-color);
    color: var(--text-main);
    font-size: 0.84rem;
    outline: none;
    transition: border-color 0.16s ease, box-shadow 0.16s ease;
  }
  .input-field::placeholder { color: var(--text-dim); }
  .input-field:focus {
    border-color: var(--border-active);
    box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.14);
  }
  .input-wrap .input-field.has-toggle { padding-right: 40px; }

  .input-eye {
    position: absolute;
    right: 6px;
    width: 28px;
    height: 28px;
    border-radius: 8px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--text-dim);
    transition: color 0.15s ease, background-color 0.15s ease;
  }
  .input-eye:hover {
    color: var(--text-main);
    background: rgba(255, 255, 255, 0.06);
  }

  .login-err {
    display: none;
    align-items: center;
    gap: 8px;
    margin-top: 12px;
    padding: 9px 12px;
    border-radius: 10px;
    background: rgba(239, 68, 68, 0.12);
    border: 1px solid rgba(239, 68, 68, 0.3);
    color: #fca5a5;
    font-size: 0.79rem;
    font-weight: 500;
  }
  .login-err.visible { display: flex; }

  /* Desktop-app shell */
  .app-shell {
    position: relative;
    z-index: 1;
    height: 100vh;
    display: flex;
    flex-direction: column;
  }

  .app-topbar {
    height: 46px;
    flex-shrink: 0;
    padding: 0 16px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    background: rgba(10, 13, 20, 0.85);
    backdrop-filter: blur(18px);
    -webkit-backdrop-filter: blur(18px);
    border-bottom: 1px solid var(--border-color);
  }

  .topbar-brand {
    display: flex;
    align-items: center;
    gap: 9px;
  }
  .topbar-logo {
    width: 22px;
    height: 22px;
    border-radius: 6px;
  }
  .topbar-name {
    font-size: 0.9rem;
    font-weight: 700;
    letter-spacing: -0.015em;
    color: var(--text-main);
  }
  .topbar-tag {
    font-size: 0.68rem;
    font-weight: 700;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    padding: 2px 8px;
    border-radius: var(--radius-pill);
    background: rgba(99, 102, 241, 0.14);
    border: 1px solid rgba(99, 102, 241, 0.3);
    color: #a5b4fc;
  }

  .topbar-right {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .status-pill {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    height: 28px;
    padding: 0 11px;
    border-radius: var(--radius-pill);
    background: rgba(16, 185, 129, 0.1);
    border: 1px solid rgba(16, 185, 129, 0.28);
    color: #6ee7b7;
    font-size: 0.75rem;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }

  .live-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--accent-green);
    box-shadow: 0 0 8px var(--accent-green-glow);
    flex-shrink: 0;
  }
  .live-dot.pulse {
    animation: dotPulse 2s ease-in-out infinite;
  }
  @keyframes dotPulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.55; transform: scale(0.88); }
  }

  .auto-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 28px;
    padding: 0 10px;
    border-radius: var(--radius-pill);
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid var(--border-color);
    color: var(--text-dim);
    font-size: 0.73rem;
    font-weight: 600;
    transition: all 0.16s ease;
  }
  .auto-pill:hover {
    color: var(--text-main);
    background: rgba(255, 255, 255, 0.08);
  }
  .auto-pill.active {
    background: rgba(99, 102, 241, 0.14);
    border-color: rgba(99, 102, 241, 0.32);
    color: #c7d2fe;
  }

  /* Two-pane workspace */
  .app-layout {
    flex: 1;
    min-height: 0;
    display: flex;
    gap: 12px;
    padding: 12px;
  }

  /* Left sidebar panel (matches .worlds-panel) */
  .sidebar-panel {
    width: 312px;
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    background: var(--bg-surface);
    border: 1px solid var(--border-color);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-card);
    overflow: hidden;
  }

  .panel-header {
    padding: 16px 18px 14px;
    border-bottom: 1px solid var(--border-color);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .panel-title-wrap {
    display: flex;
    align-items: center;
    gap: 9px;
  }
  .panel-title {
    font-size: 0.96rem;
    font-weight: 700;
    color: var(--text-main);
  }
  .count-badge {
    font-size: 0.72rem;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    color: var(--text-muted);
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid var(--border-color);
    padding: 1px 8px;
    border-radius: var(--radius-pill);
  }

  .sidebar-body {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  /* Nav cards (styled like compact world cards) */
  .nav-group {
    display: flex;
    flex-direction: column;
    gap: 7px;
  }
  .nav-card {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 11px;
    padding: 11px 12px;
    border-radius: var(--radius-md);
    background: var(--bg-card);
    border: 1px solid var(--border-color);
    text-align: left;
    transition: background-color 0.16s ease, border-color 0.16s ease, transform 0.15s ease;
  }
  .nav-card:hover {
    background: var(--bg-card-hover);
    border-color: var(--border-strong);
  }
  .nav-card.active {
    background: rgba(99, 102, 241, 0.12);
    border-color: var(--border-active);
  }
  .nav-card-icon {
    width: 32px;
    height: 32px;
    border-radius: 9px;
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    background: rgba(255, 255, 255, 0.05);
    color: var(--text-muted);
    border: 1px solid rgba(255, 255, 255, 0.06);
  }
  .nav-card.active .nav-card-icon {
    background: rgba(99, 102, 241, 0.2);
    color: #c7d2fe;
    border-color: rgba(99, 102, 241, 0.32);
  }
  .nav-card-meta {
    flex: 1;
    min-width: 0;
  }
  .nav-card-meta strong {
    display: block;
    font-size: 0.84rem;
    font-weight: 700;
    color: var(--text-main);
  }
  .nav-card-meta span {
    display: block;
    font-size: 0.72rem;
    color: var(--text-dim);
  }
  .nav-card-count {
    font-size: 0.74rem;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    padding: 2px 8px;
    border-radius: var(--radius-pill);
    background: rgba(255, 255, 255, 0.06);
    color: var(--text-muted);
  }
  .nav-card-count.is-danger {
    background: rgba(239, 68, 68, 0.16);
    color: #fca5a5;
  }

  /* 2x2 KPI mini-grid */
  .kpi-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
  }
  .kpi-card {
    padding: 11px 12px;
    border-radius: var(--radius-md);
    background: rgba(7, 9, 14, 0.55);
    border: 1px solid var(--border-color);
  }
  .kpi-label {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 0.69rem;
    font-weight: 600;
    color: var(--text-dim);
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .kpi-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    flex-shrink: 0;
  }
  .kpi-value {
    display: block;
    margin-top: 5px;
    font-family: var(--font-mono);
    font-size: 1.25rem;
    font-weight: 600;
    color: var(--text-main);
    font-variant-numeric: tabular-nums;
  }

  /* Manual ban card */
  .ban-card {
    margin-top: auto;
    padding: 13px;
    border-radius: var(--radius-md);
    background: var(--bg-card);
    border: 1px solid var(--border-color);
  }
  .ban-card-title {
    font-size: 0.78rem;
    font-weight: 700;
    color: var(--text-main);
    margin-bottom: 10px;
  }
  .segmented {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 4px;
    padding: 3px;
    border-radius: var(--radius-pill);
    background: var(--bg-terminal);
    border: 1px solid var(--border-color);
    margin-bottom: 9px;
  }
  .seg-btn {
    height: 28px;
    border-radius: var(--radius-pill);
    font-size: 0.74rem;
    font-weight: 600;
    color: var(--text-dim);
    transition: background-color 0.16s ease, color 0.16s ease;
  }
  .seg-btn.active {
    background: var(--bg-card-hover);
    color: var(--text-main);
  }
  .ban-card .input-field {
    height: 34px;
    font-size: 0.8rem;
    margin-bottom: 8px;
  }

  /* Right main panel (matches .console-panel) */
  .main-panel {
    flex: 1;
    min-width: 0;
    position: relative;
    display: flex;
    flex-direction: column;
    background: var(--bg-terminal);
    border: 1px solid var(--border-color);
    border-radius: var(--radius-lg);
    box-shadow: var(--shadow-card);
    overflow: hidden;
  }

  .panel-watermark {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    pointer-events: none;
    z-index: 0;
  }
  .panel-watermark img {
    width: 190px;
    height: 190px;
    opacity: 0.032;
    filter: grayscale(0.2);
  }

  /* Floating HUD bar */
  .hud-bar {
    position: relative;
    z-index: 2;
    padding: 12px 14px;
    border-bottom: 1px solid var(--border-color);
    background: rgba(10, 13, 20, 0.72);
    backdrop-filter: blur(18px);
    -webkit-backdrop-filter: blur(18px);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }

  .hud-left {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
  }

  .view-pill {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    height: 32px;
    padding: 0 13px;
    border-radius: var(--radius-pill);
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid var(--border-color);
    font-size: 0.82rem;
    font-weight: 700;
    color: var(--text-main);
  }

  .filter-pills {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px;
    border-radius: var(--radius-pill);
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid var(--border-color);
  }
  .filter-pill {
    height: 24px;
    padding: 0 10px;
    border-radius: var(--radius-pill);
    font-size: 0.73rem;
    font-weight: 600;
    color: var(--text-dim);
    transition: background-color 0.15s ease, color 0.15s ease;
  }
  .filter-pill:hover { color: var(--text-main); }
  .filter-pill.active {
    background: rgba(99, 102, 241, 0.2);
    color: #c7d2fe;
  }

  .search-wrap {
    position: relative;
    display: flex;
    align-items: center;
  }
  .search-wrap svg {
    position: absolute;
    left: 11px;
    color: var(--text-dim);
    pointer-events: none;
  }
  .search-input {
    width: 220px;
    height: 32px;
    padding: 0 12px 0 32px;
    border-radius: var(--radius-pill);
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid var(--border-color);
    color: var(--text-main);
    font-size: 0.79rem;
    outline: none;
    transition: border-color 0.16s ease, background-color 0.16s ease, width 0.2s ease;
  }
  .search-input::placeholder { color: var(--text-dim); }
  .search-input:focus {
    background: rgba(255, 255, 255, 0.06);
    border-color: var(--border-active);
    width: 250px;
  }

  /* Table viewport */
  .table-viewport {
    position: relative;
    z-index: 1;
    flex: 1;
    min-height: 0;
    overflow: auto;
  }

  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.82rem;
  }
  thead {
    position: sticky;
    top: 0;
    z-index: 2;
    background: rgba(16, 21, 34, 0.94);
    backdrop-filter: blur(12px);
    -webkit-backdrop-filter: blur(12px);
  }
  th {
    text-align: left;
    padding: 11px 16px;
    font-size: 0.69rem;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--text-dim);
    border-bottom: 1px solid var(--border-color);
    white-space: nowrap;
  }
  td {
    padding: 12px 16px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.045);
    color: var(--text-main);
    white-space: nowrap;
    vertical-align: middle;
  }
  tbody tr {
    transition: background-color 0.14s ease;
  }
  tbody tr:hover {
    background: rgba(255, 255, 255, 0.03);
  }
  th.col-right, td.col-right {
    text-align: right;
  }

  .cell-copy {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  .copy-btn {
    width: 24px;
    height: 24px;
    border-radius: 6px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--text-dim);
    opacity: 0;
    transition: opacity 0.14s ease, color 0.14s ease, background-color 0.14s ease;
  }
  tr:hover .copy-btn, .copy-btn:focus { opacity: 1; }
  .copy-btn:hover {
    color: var(--text-main);
    background: rgba(255, 255, 255, 0.08);
  }

  .hit-warn {
    color: #fca5a5;
    font-weight: 600;
  }

  .badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 10px;
    border-radius: var(--radius-pill);
    font-size: 0.72rem;
    font-weight: 600;
    border: 1px solid var(--border-color);
  }
  .badge-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
  }
  .badge--on {
    background: rgba(16, 185, 129, 0.12);
    border-color: rgba(16, 185, 129, 0.3);
    color: #6ee7b7;
  }
  .badge--off {
    background: rgba(148, 163, 184, 0.08);
    border-color: rgba(148, 163, 184, 0.18);
    color: var(--text-muted);
  }
  .badge--park {
    background: rgba(245, 158, 11, 0.12);
    border-color: rgba(245, 158, 11, 0.3);
    color: #fcd34d;
  }
  .badge--ban {
    background: rgba(239, 68, 68, 0.14);
    border-color: rgba(239, 68, 68, 0.34);
    color: #fca5a5;
  }

  .row-actions {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }

  .empty-state {
    padding: 58px 24px;
    text-align: center;
    color: var(--text-dim);
    font-size: 0.85rem;
  }

  .main-footer {
    position: relative;
    z-index: 2;
    height: 36px;
    flex-shrink: 0;
    padding: 0 16px;
    border-top: 1px solid var(--border-color);
    background: rgba(10, 13, 20, 0.65);
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 0.72rem;
    color: var(--text-dim);
  }

  /* Toast stack matching desktop app */
  .toast-stack {
    position: fixed;
    right: 18px;
    bottom: 18px;
    z-index: 50;
    display: flex;
    flex-direction: column;
    gap: 8px;
    pointer-events: none;
  }
  .toast {
    position: relative;
    min-width: 260px;
    max-width: 360px;
    padding: 11px 14px 13px;
    border-radius: 12px;
    background: rgba(16, 21, 34, 0.94);
    backdrop-filter: blur(18px);
    -webkit-backdrop-filter: blur(18px);
    border: 1px solid var(--border-strong);
    box-shadow: 0 14px 34px rgba(0, 0, 0, 0.55);
    font-size: 0.8rem;
    font-weight: 500;
    color: var(--text-main);
    overflow: hidden;
    pointer-events: auto;
    animation: toastIn 0.22s cubic-bezier(0.22, 1, 0.36, 1);
  }
  .toast::after {
    content: "";
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    height: 2px;
    background: var(--accent-indigo);
    transform-origin: left;
    animation: toastBar 3s linear forwards;
  }
  .toast--ok::after { background: var(--accent-green); }
  .toast--err::after { background: var(--accent-red); }
  @keyframes toastIn {
    from { opacity: 0; transform: translateY(10px) scale(0.97); }
    to { opacity: 1; transform: translateY(0) scale(1); }
  }
  @keyframes toastBar {
    from { transform: scaleX(1); }
    to { transform: scaleX(0); }
  }

  @media (max-width: 920px) {
    html, body { overflow: auto; }
    .app-shell { height: auto; min-height: 100vh; }
    .app-layout { flex-direction: column; }
    .sidebar-panel { width: 100%; }
    .main-panel { min-height: 460px; }
    .search-input, .search-input:focus { width: 100%; min-width: 170px; }
  }
</style>
</head>
<body>
<div class="ambient" aria-hidden="true"></div>

<div class="boot-view" id="bootView">
  <div class="boot-spinner"></div>
</div>

<div class="login-shell" id="loginView" style="display:none">
  <div class="login-card" id="loginCard">
    <div class="login-brand">
      <img src="${ADMIN_ICON_DATA_URI}" alt="Cubirium" class="login-logo">
      <div>
        <h1>Relais Cubirium</h1>
        <p>Administration du tunnel et des domaines</p>
      </div>
    </div>
    <form id="loginForm">
      <label class="field-label" for="tokenInput">Jeton d&#39;administration</label>
      <div class="input-wrap">
        <input class="input-field has-toggle mono" type="password" id="tokenInput" placeholder="Saisir le jeton" autocomplete="current-password" required>
        <button type="button" class="input-eye" id="btnToggleToken" title="Afficher ou masquer">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path>
            <circle cx="12" cy="12" r="3"></circle>
          </svg>
        </button>
      </div>
      <button type="submit" class="btn-primary" id="btnLoginSubmit" style="width:100%">Se connecter</button>
      <div class="login-err" id="loginErr"></div>
    </form>
  </div>
</div>

<div class="app-shell" id="dashView" style="display:none">
  <header class="app-topbar">
    <div class="topbar-brand">
      <img src="${ADMIN_ICON_DATA_URI}" alt="Cubirium" class="topbar-logo">
      <span class="topbar-name">Cubirium</span>
      <span class="topbar-tag">Relais</span>
    </div>
    <div class="topbar-right">
      <span class="status-pill" id="topStatusPill">
        <span class="live-dot pulse"></span>
        <span id="topStatusText">En ligne</span>
      </span>
      <button type="button" class="auto-pill active" id="btnAutoRefresh" title="Actualisation automatique toutes les 15 secondes">
        <span>Auto 15 s</span>
      </button>
      <button type="button" class="btn-icon" id="btnRefresh" title="Actualiser maintenant" aria-label="Actualiser">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="23 4 23 10 17 10"></polyline>
          <polyline points="1 20 1 14 7 14"></polyline>
          <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path>
        </svg>
      </button>
      <button type="button" class="btn-secondary" id="btnLogout">Déconnexion</button>
    </div>
  </header>

  <main class="app-layout">
    <aside class="sidebar-panel">
      <div class="panel-header">
        <div class="panel-title-wrap">
          <span class="panel-title">Modération</span>
          <span class="count-badge" id="sideTotalBadge">0</span>
        </div>
      </div>

      <div class="sidebar-body">
        <div class="kpi-grid">
          <div class="kpi-card">
            <span class="kpi-label"><span class="kpi-dot" style="background:var(--accent-green)"></span>Tunnels</span>
            <strong class="kpi-value" id="kTunnels">-</strong>
          </div>
          <div class="kpi-card">
            <span class="kpi-label"><span class="kpi-dot" style="background:var(--accent-indigo)"></span>Domaines</span>
            <strong class="kpi-value" id="kDomains">-</strong>
          </div>
          <div class="kpi-card">
            <span class="kpi-label"><span class="kpi-dot" style="background:var(--text-muted)"></span>IP suivies</span>
            <strong class="kpi-value" id="kIps">-</strong>
          </div>
          <div class="kpi-card">
            <span class="kpi-label"><span class="kpi-dot" style="background:var(--accent-red)"></span>Bans</span>
            <strong class="kpi-value" id="kBans">-</strong>
          </div>
        </div>

        <div class="nav-group">
          <button type="button" class="nav-card active" data-tab="ips">
            <span class="nav-card-icon">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="22 12 18 12 15 21 9 3 6 12 2 12"></polyline>
              </svg>
            </span>
            <span class="nav-card-meta">
              <strong>IPs et trafic</strong>
              <span>4 métriques anti-abus</span>
            </span>
            <span class="nav-card-count" id="navCountIps">0</span>
          </button>

          <button type="button" class="nav-card" data-tab="domains">
            <span class="nav-card-icon">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="12" r="10"></circle>
                <line x1="2" y1="12" x2="22" y2="12"></line>
                <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path>
              </svg>
            </span>
            <span class="nav-card-meta">
              <strong>Domaines</strong>
              <span>Adresses .cubirium.fr</span>
            </span>
            <span class="nav-card-count" id="navCountDomains">0</span>
          </button>

          <button type="button" class="nav-card" data-tab="bans">
            <span class="nav-card-icon">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="12" r="10"></circle>
                <line x1="4.93" y1="4.93" x2="19.07" y2="19.07"></line>
              </svg>
            </span>
            <span class="nav-card-meta">
              <strong>Bans actifs</strong>
              <span>IPs et sous-domaines bloqués</span>
            </span>
            <span class="nav-card-count" id="navCountBans">0</span>
          </button>
        </div>

        <div class="ban-card">
          <div class="ban-card-title">Blocage manuel</div>
          <form id="manualBanForm">
            <div class="segmented" role="tablist">
              <button type="button" class="seg-btn active" data-bantype="ip">Adresse IP</button>
              <button type="button" class="seg-btn" data-bantype="domain">Sous-domaine</button>
            </div>
            <input class="input-field mono" type="text" id="banValue" placeholder="ex. 1.2.3.4" required>
            <input class="input-field" type="text" id="banReason" placeholder="Motif (optionnel)">
            <button type="submit" class="btn-danger-full">Bannir</button>
          </form>
        </div>
      </div>
    </aside>

    <section class="main-panel">
      <div class="panel-watermark" aria-hidden="true">
        <img src="${ADMIN_ICON_DATA_URI}" alt="">
      </div>

      <div class="hud-bar">
        <div class="hud-left">
          <div class="view-pill">
            <span class="live-dot" id="hudDot" style="background:var(--accent-indigo)"></span>
            <span id="hudTitle">IPs et trafic</span>
          </div>
          <div class="filter-pills" id="filterPills"></div>
        </div>
        <div class="search-wrap" id="searchWrap">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="11" cy="11" r="8"></circle>
            <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
          </svg>
          <input class="search-input" type="search" id="searchBox" placeholder="Filtrer...">
        </div>
      </div>

      <div class="table-viewport" id="panel-ips">
        <table>
          <thead>
            <tr>
              <th>Adresse IP</th>
              <th>Connexions</th>
              <th>Trafic transféré</th>
              <th>Blocages 429</th>
              <th>Dernière activité</th>
              <th>Statut</th>
              <th class="col-right">Action</th>
            </tr>
          </thead>
          <tbody id="tbodyIps"></tbody>
        </table>
      </div>

      <div class="table-viewport" id="panel-domains" style="display:none">
        <table>
          <thead>
            <tr>
              <th>Sous-domaine</th>
              <th>Statut</th>
              <th>Dernière activité</th>
              <th>Réservation</th>
              <th class="col-right">Action</th>
            </tr>
          </thead>
          <tbody id="tbodyDomains"></tbody>
        </table>
      </div>

      <div class="table-viewport" id="panel-bans" style="display:none">
        <table>
          <thead>
            <tr>
              <th>Type</th>
              <th>Cible</th>
              <th>Motif</th>
              <th>Date</th>
              <th class="col-right">Action</th>
            </tr>
          </thead>
          <tbody id="tbodyBans"></tbody>
        </table>
      </div>

      <footer class="main-footer">
        <span>Métriques conservées 30 jours</span>
        <span id="lastUpdatedText" class="mono">-</span>
      </footer>
    </section>
  </main>
</div>

<div class="toast-stack" id="toastStack"></div>

<script>
let stateData = null;
let activeTab = 'ips';
let activeFilter = 'all';
let banType = 'ip';
let autoRefreshEnabled = true;
let autoRefreshTimer = null;
let pendingConfirmKey = null;
let pendingConfirmTimer = null;

const COPY_ICON = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>';

const FILTER_DEFS = {
  ips: [
    { id: 'all', label: 'Toutes' },
    { id: 'active', label: 'Actives' },
    { id: 'warn', label: 'Alertes' },
    { id: 'banned', label: 'Bannies' }
  ],
  domains: [
    { id: 'all', label: 'Tous' },
    { id: 'online', label: 'En ligne' },
    { id: 'parked', label: 'Conservés' },
    { id: 'banned', label: 'Bannis' }
  ],
  bans: [
    { id: 'all', label: 'Tous' },
    { id: 'ip', label: 'IPs' },
    { id: 'domain', label: 'Domaines' }
  ]
};

const VIEW_META = {
  ips: { title: 'IPs et trafic', color: '#6366f1', placeholder: 'Filtrer une adresse IP...' },
  domains: { title: 'Domaines', color: '#10b981', placeholder: 'Filtrer un sous-domaine...' },
  bans: { title: 'Bans actifs', color: '#ef4444', placeholder: 'Filtrer une cible...' }
};

function fmtBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' o';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' Ko';
  if (n < 1073741824) return (n / 1048576).toFixed(2) + ' Mo';
  return (n / 1073741824).toFixed(2) + ' Go';
}

function fmtDate(iso) {
  if (!iso) return '-';
  try {
    return new Date(iso).toLocaleString('fr-FR', {
      day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit'
    });
  } catch (e) { return iso; }
}

function esc(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function toast(msg, kind) {
  const stack = document.getElementById('toastStack');
  if (!stack) return;
  while (stack.children.length >= 3) stack.removeChild(stack.firstChild);
  const el = document.createElement('div');
  el.className = 'toast' + (kind === 'ok' ? ' toast--ok' : kind === 'err' ? ' toast--err' : '');
  el.textContent = msg;
  stack.appendChild(el);
  setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, 3100);
}

function showView(name) {
  document.getElementById('bootView').style.display = name === 'boot' ? 'flex' : 'none';
  document.getElementById('loginView').style.display = name === 'login' ? 'flex' : 'none';
  document.getElementById('dashView').style.display = name === 'dash' ? 'flex' : 'none';
}

function renderFilterPills() {
  const wrap = document.getElementById('filterPills');
  const defs = FILTER_DEFS[activeTab] || [];
  wrap.innerHTML = defs.map(f =>
    '<button type="button" class="filter-pill' + (activeFilter === f.id ? ' active' : '') + '" data-filter="' + f.id + '">' + esc(f.label) + '</button>'
  ).join('');
  const meta = VIEW_META[activeTab];
  document.getElementById('hudTitle').textContent = meta.title;
  document.getElementById('hudDot').style.background = meta.color;
  document.getElementById('searchBox').placeholder = meta.placeholder;
}

async function api(url, opts) {
  const res = await fetch(url, Object.assign({ headers: { 'Content-Type': 'application/json' } }, opts));
  if (res.status === 401) {
    showView('login');
    stopAutoRefresh();
    return null;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    toast(data.error || 'Erreur serveur', 'err');
    return null;
  }
  return data;
}

async function loadOverview(silent) {
  const btn = document.getElementById('btnRefresh');
  if (!silent && btn) btn.classList.add('is-spinning');
  try {
    const data = await api('/api/admin/overview');
    if (!data) return;
    stateData = data;
    showView('dash');
    const bansCount = data.bannedIps.length + data.bannedDomains.length;
    document.getElementById('kTunnels').textContent = data.activeTunnelsCount;
    document.getElementById('kDomains').textContent = data.domains.length;
    document.getElementById('kIps').textContent = data.ips.length;
    document.getElementById('kBans').textContent = bansCount;
    document.getElementById('navCountIps').textContent = data.ips.length;
    document.getElementById('navCountDomains').textContent = data.domains.length;
    const banBadge = document.getElementById('navCountBans');
    banBadge.textContent = bansCount;
    banBadge.classList.toggle('is-danger', bansCount > 0);
    document.getElementById('sideTotalBadge').textContent = data.ips.length + data.domains.length;
    document.getElementById('topStatusText').textContent = data.activeTunnelsCount > 0
      ? data.activeTunnelsCount + (data.activeTunnelsCount > 1 ? ' tunnels actifs' : ' tunnel actif')
      : 'En ligne';
    document.getElementById('lastUpdatedText').textContent = 'Mis à jour ' + new Date().toLocaleTimeString('fr-FR');
    renderFilterPills();
    renderAll();
    if (autoRefreshEnabled && !autoRefreshTimer) startAutoRefresh();
  } catch (e) {
    if (!silent) toast('Impossible de joindre le relais.', 'err');
  } finally {
    if (btn) setTimeout(() => btn.classList.remove('is-spinning'), 220);
  }
}

function renderAll() {
  if (!stateData) return;
  const q = (document.getElementById('searchBox').value || '').trim().toLowerCase();

  // IPs
  const ips = stateData.ips.filter(r => {
    if (q && !r.ip.toLowerCase().includes(q)) return false;
    if (activeTab === 'ips') {
      if (activeFilter === 'active' && !r.activeTunnel) return false;
      if (activeFilter === 'warn' && !(r.rateLimitHits > 0)) return false;
      if (activeFilter === 'banned' && !r.banned) return false;
    }
    return true;
  });
  document.getElementById('tbodyIps').innerHTML = ips.map(r => {
    const badge = r.banned
      ? '<span class="badge badge--ban"><span class="badge-dot"></span>Bannie</span>'
      : (r.activeTunnel
        ? '<span class="badge badge--on"><span class="badge-dot"></span>Tunnel actif</span>'
        : '<span class="badge badge--off">Inactif</span>');
    const actBtn = r.banned
      ? '<button type="button" class="btn-act btn-act--ok" data-act="unban-ip" data-val="' + esc(r.ip) + '">Débannir</button>'
      : '<button type="button" class="btn-act btn-act--danger" data-act="ban-ip" data-val="' + esc(r.ip) + '">Bannir</button>';
    return '<tr>' +
      '<td><span class="cell-copy"><span class="mono">' + esc(r.ip) + '</span><button type="button" class="copy-btn" data-copy="' + esc(r.ip) + '" title="Copier">' + COPY_ICON + '</button></span></td>' +
      '<td class="mono">' + (r.connections || 0) + '</td>' +
      '<td class="mono">' + fmtBytes(r.bytesTransferred) + '</td>' +
      '<td class="mono' + (r.rateLimitHits > 0 ? ' hit-warn' : '') + '">' + (r.rateLimitHits || 0) + '</td>' +
      '<td class="mono" style="color:var(--text-muted)">' + esc(fmtDate(r.lastSeenAt)) + '</td>' +
      '<td>' + badge + '</td>' +
      '<td class="col-right">' + actBtn + '</td>' +
      '</tr>';
  }).join('') || '<tr><td colspan="7" class="empty-state">Aucune adresse IP pour ce filtre.</td></tr>';

  // Domains
  const doms = stateData.domains.filter(d => {
    const full = d.subdomain + '.cubirium.fr';
    if (q && !full.toLowerCase().includes(q)) return false;
    if (activeTab === 'domains') {
      if (activeFilter === 'online' && !d.online) return false;
      if (activeFilter === 'parked' && !d.parkedUntil) return false;
      if (activeFilter === 'banned' && !d.banned) return false;
    }
    return true;
  });
  document.getElementById('tbodyDomains').innerHTML = doms.map(d => {
    const full = d.subdomain + '.cubirium.fr';
    const badge = d.banned
      ? '<span class="badge badge--ban"><span class="badge-dot"></span>Banni</span>'
      : (d.online
        ? '<span class="badge badge--on"><span class="badge-dot"></span>En ligne</span>'
        : (d.parkedUntil
          ? '<span class="badge badge--park"><span class="badge-dot"></span>Conservé</span>'
          : '<span class="badge badge--off">Hors ligne</span>'));
    const confirmKey = 'del-dom:' + d.subdomain;
    const isConfirming = pendingConfirmKey === confirmKey;
    const banBtn = d.banned
      ? '<button type="button" class="btn-act btn-act--ok" data-act="unban-dom" data-val="' + esc(d.subdomain) + '">Débannir</button>'
      : '<button type="button" class="btn-act btn-act--danger" data-act="ban-dom" data-val="' + esc(d.subdomain) + '">Bannir</button>';
    const relBtn = '<button type="button" class="btn-act' + (isConfirming ? ' btn-act--confirm' : '') + '" data-act="del-dom" data-val="' + esc(d.subdomain) + '">' + (isConfirming ? 'Confirmer ?' : 'Libérer') + '</button>';
    return '<tr>' +
      '<td><span class="cell-copy"><span class="mono">' + esc(full) + '</span><button type="button" class="copy-btn" data-copy="' + esc(full) + '" title="Copier">' + COPY_ICON + '</button></span></td>' +
      '<td>' + badge + '</td>' +
      '<td class="mono" style="color:var(--text-muted)">' + esc(fmtDate(d.lastSeenAt)) + '</td>' +
      '<td style="color:var(--text-muted)">' + (d.parkedUntil ? 'Jusqu&#39;au ' + esc(fmtDate(d.parkedUntil)) : 'Active') + '</td>' +
      '<td class="col-right"><span class="row-actions">' + banBtn + relBtn + '</span></td>' +
      '</tr>';
  }).join('') || '<tr><td colspan="5" class="empty-state">Aucun domaine pour ce filtre.</td></tr>';

  // Bans
  const banRows = stateData.bannedIps.map(b => ({ k: 'ip', t: 'IP', v: b.target, r: b.reason, d: b.createdAt, act: 'unban-ip' }))
    .concat(stateData.bannedDomains.map(b => ({ k: 'domain', t: 'Domaine', v: b.target + '.cubirium.fr', raw: b.target, r: b.reason, d: b.createdAt, act: 'unban-dom' })))
    .filter(b => {
      if (q && !b.v.toLowerCase().includes(q) && !String(b.r || '').toLowerCase().includes(q)) return false;
      if (activeTab === 'bans' && activeFilter !== 'all' && b.k !== activeFilter) return false;
      return true;
    });
  document.getElementById('tbodyBans').innerHTML = banRows.map(b =>
    '<tr>' +
    '<td><span class="badge badge--ban">' + esc(b.t) + '</span></td>' +
    '<td class="mono">' + esc(b.v) + '</td>' +
    '<td style="color:var(--text-muted)">' + esc(b.r || '-') + '</td>' +
    '<td class="mono" style="color:var(--text-muted)">' + esc(fmtDate(b.d)) + '</td>' +
    '<td class="col-right"><button type="button" class="btn-act btn-act--ok" data-act="' + b.act + '" data-val="' + esc(b.raw || b.v) + '">Retirer</button></td>' +
    '</tr>'
  ).join('') || '<tr><td colspan="5" class="empty-state">Aucun ban actif.</td></tr>';
}

function switchTab(tab) {
  activeTab = tab;
  activeFilter = 'all';
  document.getElementById('searchBox').value = '';
  document.querySelectorAll('.nav-card').forEach(el => el.classList.toggle('active', el.dataset.tab === tab));
  ['ips', 'domains', 'bans'].forEach(k => {
    document.getElementById('panel-' + k).style.display = k === tab ? 'block' : 'none';
  });
  renderFilterPills();
  renderAll();
}

function startAutoRefresh() {
  stopAutoRefresh();
  autoRefreshTimer = setInterval(() => {
    if (autoRefreshEnabled && document.getElementById('dashView').style.display !== 'none') {
      loadOverview(true);
    }
  }, 15000);
}

function stopAutoRefresh() {
  if (autoRefreshTimer) {
    clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
  }
}

document.addEventListener('click', async (e) => {
  const nav = e.target.closest('.nav-card');
  if (nav) { switchTab(nav.dataset.tab); return; }

  const fp = e.target.closest('.filter-pill');
  if (fp) {
    activeFilter = fp.dataset.filter;
    renderFilterPills();
    renderAll();
    return;
  }

  const seg = e.target.closest('.seg-btn');
  if (seg) {
    banType = seg.dataset.bantype;
    document.querySelectorAll('.seg-btn').forEach(b => b.classList.toggle('active', b === seg));
    document.getElementById('banValue').placeholder = banType === 'ip' ? 'ex. 1.2.3.4' : 'ex. mon-serveur';
    return;
  }

  const copyBtn = e.target.closest('button[data-copy]');
  if (copyBtn) {
    try {
      await navigator.clipboard.writeText(copyBtn.dataset.copy);
      toast('Copié : ' + copyBtn.dataset.copy, 'ok');
    } catch (_) {
      toast('Copie impossible.', 'err');
    }
    return;
  }

  const actBtn = e.target.closest('button[data-act]');
  if (!actBtn) return;
  const act = actBtn.dataset.act;
  const val = actBtn.dataset.val;

  if (act === 'del-dom') {
    const key = 'del-dom:' + val;
    if (pendingConfirmKey !== key) {
      pendingConfirmKey = key;
      if (pendingConfirmTimer) clearTimeout(pendingConfirmTimer);
      pendingConfirmTimer = setTimeout(() => { pendingConfirmKey = null; renderAll(); }, 4000);
      renderAll();
      return;
    }
    pendingConfirmKey = null;
    if (pendingConfirmTimer) { clearTimeout(pendingConfirmTimer); pendingConfirmTimer = null; }
    const res = await api('/api/admin/release-domain', { method: 'POST', body: JSON.stringify({ subdomain: val }) });
    if (res) { toast(val + '.cubirium.fr libéré.', 'ok'); loadOverview(true); }
    return;
  }

  if (act === 'ban-ip') {
    const res = await api('/api/admin/ban-ip', { method: 'POST', body: JSON.stringify({ ip: val, reason: 'Blocage manuel' }) });
    if (res) toast('IP bannie : ' + val, 'ok');
  } else if (act === 'unban-ip') {
    const res = await api('/api/admin/unban-ip', { method: 'POST', body: JSON.stringify({ ip: val }) });
    if (res) toast('IP débannie : ' + val, 'ok');
  } else if (act === 'ban-dom') {
    const res = await api('/api/admin/ban-domain', { method: 'POST', body: JSON.stringify({ subdomain: val, reason: 'Blocage manuel' }) });
    if (res) toast('Domaine banni : ' + val, 'ok');
  } else if (act === 'unban-dom') {
    const res = await api('/api/admin/unban-domain', { method: 'POST', body: JSON.stringify({ subdomain: val }) });
    if (res) toast('Domaine débanni : ' + val, 'ok');
  }
  loadOverview(true);
});

document.getElementById('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const tok = document.getElementById('tokenInput').value.trim();
  const errEl = document.getElementById('loginErr');
  const card = document.getElementById('loginCard');
  const submit = document.getElementById('btnLoginSubmit');
  submit.disabled = true;
  try {
    const res = await fetch('/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: tok })
    });
    if (!res.ok) {
      const d = await res.json().catch(() => ({}));
      errEl.textContent = d.error || 'Jeton invalide.';
      errEl.classList.add('visible');
      card.classList.remove('is-shake');
      void card.offsetWidth;
      card.classList.add('is-shake');
      return;
    }
    errEl.classList.remove('visible');
    errEl.textContent = '';
    document.getElementById('tokenInput').value = '';
    loadOverview(false);
  } finally {
    submit.disabled = false;
  }
});

document.getElementById('btnToggleToken').addEventListener('click', () => {
  const inp = document.getElementById('tokenInput');
  inp.type = inp.type === 'password' ? 'text' : 'password';
});

document.getElementById('manualBanForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const v = document.getElementById('banValue').value.trim();
  const r = document.getElementById('banReason').value.trim();
  if (!v) return;
  let res;
  if (banType === 'ip') {
    res = await api('/api/admin/ban-ip', { method: 'POST', body: JSON.stringify({ ip: v, reason: r || 'Blocage manuel' }) });
    if (res) toast('IP bannie : ' + v, 'ok');
  } else {
    res = await api('/api/admin/ban-domain', { method: 'POST', body: JSON.stringify({ subdomain: v, reason: r || 'Blocage manuel' }) });
    if (res) toast('Domaine banni : ' + v, 'ok');
  }
  if (res) {
    document.getElementById('banValue').value = '';
    document.getElementById('banReason').value = '';
    loadOverview(true);
  }
});

document.getElementById('searchBox').addEventListener('input', renderAll);
document.getElementById('btnRefresh').addEventListener('click', () => loadOverview(false));
document.getElementById('btnAutoRefresh').addEventListener('click', () => {
  autoRefreshEnabled = !autoRefreshEnabled;
  const pill = document.getElementById('btnAutoRefresh');
  pill.classList.toggle('active', autoRefreshEnabled);
  if (autoRefreshEnabled) {
    startAutoRefresh();
    toast('Actualisation auto activée.', 'ok');
  } else {
    stopAutoRefresh();
    toast('Actualisation auto en pause.');
  }
});
document.getElementById('btnLogout').addEventListener('click', async () => {
  stopAutoRefresh();
  await fetch('/api/admin/logout', { method: 'POST' });
  stateData = null;
  showView('login');
});

loadOverview(false);
</script>
</body>
</html>`;
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...extraHeaders
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 8192) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on("data", (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error("Payload too large"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        const txt = Buffer.concat(chunks).toString("utf8").trim();
        resolve(txt ? JSON.parse(txt) : {});
      } catch (_) {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function getClientIp(req) {
  return normalizeIp(req.headers["x-real-ip"] || req.socket.remoteAddress || "unknown");
}

// ============================================================================
// HTTP Server
// ============================================================================
const httpServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const pathname = url.pathname;
  const ip = getClientIp(req);

  // Admin panel UI & API (protected by ADMIN_SECRET)
  if (pathname === "/admin" && (req.method === "GET" || req.method === "HEAD")) {
    return sendHtml(
      res,
      200,
      buildAdminPanelHtml(),
      {},
      "default-src 'self'; img-src 'self' data:; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
    );
  }

  if (pathname === "/api/admin/login" && req.method === "POST") {
    if (!checkRateLimit(ip, "admin_login", 5)) {
      return sendJson(res, 429, { error: "Trop de tentatives. Patientez une minute." });
    }
    let body;
    try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { error: e.message }); }
    if (!timingSafeEqualStr(String(body.token || "").trim(), ADMIN_SECRET)) {
      recordIpRateLimit(ip);
      return sendJson(res, 401, { error: "Jeton d'administration invalide." });
    }
    const sessTok = createAdminSession();
    return sendJson(
      res,
      200,
      { success: true },
      { "Set-Cookie": `${ADMIN_COOKIE_NAME}=${encodeURIComponent(sessTok)}; HttpOnly; SameSite=Strict;${req.headers["x-forwarded-proto"] === "https" ? " Secure;" : ""} Path=/; Max-Age=${Math.floor(ADMIN_SESSION_TTL_MS / 1000)}` }
    );
  }

  if (pathname === "/api/admin/logout" && req.method === "POST") {
    const cookies = parseCookies(req);
    if (cookies[ADMIN_COOKIE_NAME]) ADMIN_SESSIONS.delete(cookies[ADMIN_COOKIE_NAME]);
    return sendJson(
      res,
      200,
      { success: true },
      { "Set-Cookie": `${ADMIN_COOKIE_NAME}=; HttpOnly; SameSite=Strict;${req.headers["x-forwarded-proto"] === "https" ? " Secure;" : ""} Path=/; Max-Age=0` }
    );
  }

  if (pathname.startsWith("/api/admin/")) {
    if (!isAdminAuthorized(req)) {
      return sendJson(res, 401, { error: "Non autorisé." });
    }
    if (pathname === "/api/admin/overview" && req.method === "GET") {
      sweepExpiredParkedDomains();
      const activeIps = new Set();
      for (const t of activeTunnels.values()) activeIps.add(normalizeIp(t.ip));
      const ips = Object.entries(adminState.ipStats)
        .map(([addr, s]) => ({
          ip: addr,
          connections: s.connections || 0,
          bytesTransferred: s.bytesTransferred || 0,
          rateLimitHits: s.rateLimitHits || 0,
          lastSeenAt: s.lastSeenAt || null,
          activeTunnel: activeIps.has(addr),
          banned: Boolean(adminState.bannedIps[addr])
        }))
        .sort((a, b) => (b.rateLimitHits - a.rateLimitHits) || (b.bytesTransferred - a.bytesTransferred));

      const domains = Object.entries(registry.bySubdomain)
        .map(([sub, e]) => ({
          subdomain: sub,
          online: activeTunnels.has(sub),
          parkedUntil: e.parkedUntil || null,
          lastSeenAt: e.lastSeenAt || e.updatedAt || e.createdAt || null,
          banned: Boolean(adminState.bannedDomains[sub])
        }))
        .sort((a, b) => (Number(b.online) - Number(a.online)) || String(a.subdomain).localeCompare(String(b.subdomain)));

      return sendJson(res, 200, {
        activeTunnelsCount: activeTunnels.size,
        ips,
        domains,
        bannedIps: Object.entries(adminState.bannedIps).map(([target, info]) => ({ target, ...info })),
        bannedDomains: Object.entries(adminState.bannedDomains).map(([target, info]) => ({ target, ...info }))
      });
    }

    let body;
    try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { error: e.message }); }

    if (pathname === "/api/admin/ban-ip" && req.method === "POST") {
      const targetIp = normalizeIp(body.ip);
      if (!targetIp || targetIp === "unknown" || targetIp === "127.0.0.1") {
        return sendJson(res, 400, { error: "IP invalide." });
      }
      adminState.bannedIps[targetIp] = {
        reason: String(body.reason || "Blocage administrateur").slice(0, 140),
        createdAt: new Date().toISOString()
      };
      disconnectAllForIp(targetIp, "ip banned");
      saveAdminState();
      return sendJson(res, 200, { success: true });
    }
    if (pathname === "/api/admin/unban-ip" && req.method === "POST") {
      const targetIp = normalizeIp(body.ip);
      delete adminState.bannedIps[targetIp];
      saveAdminState();
      return sendJson(res, 200, { success: true });
    }
    if (pathname === "/api/admin/ban-domain" && req.method === "POST") {
      const sub = normalizeSubdomain(body.subdomain);
      if (!sub) return sendJson(res, 400, { error: "Sous-domaine invalide." });
      adminState.bannedDomains[sub] = {
        reason: String(body.reason || "Blocage administrateur").slice(0, 140),
        createdAt: new Date().toISOString()
      };
      const t = activeTunnels.get(sub);
      if (t) closeTunnel(t, "domain banned");
      saveAdminState();
      return sendJson(res, 200, { success: true });
    }
    if (pathname === "/api/admin/unban-domain" && req.method === "POST") {
      const sub = normalizeSubdomain(body.subdomain);
      delete adminState.bannedDomains[sub];
      saveAdminState();
      return sendJson(res, 200, { success: true });
    }
    if (pathname === "/api/admin/release-domain" && req.method === "POST") {
      const sub = normalizeSubdomain(body.subdomain);
      const entry = registry.bySubdomain[sub];
      if (entry) {
        const t = activeTunnels.get(sub);
        if (t) closeTunnel(t, "released by admin");
        if (entry.clientId && registry.byClientId[entry.clientId] === sub) {
          delete registry.byClientId[entry.clientId];
        }
        delete registry.bySubdomain[sub];
        saveRegistry();
      }
      return sendJson(res, 200, { success: true });
    }
    return sendJson(res, 404, { error: "Not found" });
  }

  // Block banned IPs from public APIs
  if (pathname.startsWith("/api/cubirium/") && pathname !== "/api/cubirium/health" && isIpBanned(ip)) {
    recordIpRateLimit(ip);
    return sendJson(res, 403, { error: "Votre adresse IP a été bloquée par l'administrateur du relais." });
  }

  if (pathname === "/api/cubirium/health" && req.method === "GET") {
    sweepExpiredParkedDomains();
    return sendJson(res, 200, {
      ok: true,
      domain: DOMAIN,
      registeredCount: Object.keys(registry.bySubdomain).length,
      activeTunnels: activeTunnels.size,
      bedrockOccupied: Boolean(activeBedrockTunnel)
    });
  }

  if (pathname === "/api/cubirium/generate" && (req.method === "GET" || req.method === "POST")) {
    recordIpConnection(ip);
    if (!checkRateLimit(ip, "gen", 60)) {
      return sendJson(res, 429, { error: "Trop de requêtes. Réessayez dans une minute." });
    }
    const sub = generateUniqueSubdomain();
    return sendJson(res, 200, {
      subdomain: sub,
      fullDomain: `${sub}.${DOMAIN}`
    });
  }

  if (pathname === "/api/cubirium/check" && req.method === "GET") {
    recordIpConnection(ip);
    sweepExpiredParkedDomains();
    if (!checkRateLimit(ip, "check", 20)) {
      return sendJson(res, 429, { error: "Trop de requêtes. Réessayez dans une minute." });
    }
    const sub = normalizeSubdomain(url.searchParams.get("subdomain"));
    const clientId = String(url.searchParams.get("clientId") || "").trim();
    const fmt = validateSubdomainFormat(sub);
    if (!fmt.ok) {
      return sendJson(res, 200, {
        valid: false,
        available: false,
        ownedBySelf: false,
        normalized: sub,
        fullDomain: sub ? `${sub}.${DOMAIN}` : "",
        reason: fmt.reason
      });
    }
    if (isDomainBanned(sub)) {
      return sendJson(res, 200, {
        valid: false,
        available: false,
        banned: true,
        ownedBySelf: false,
        normalized: sub,
        fullDomain: `${sub}.${DOMAIN}`,
        reason: "Cette adresse est suspendue."
      });
    }
    const existing = registry.bySubdomain[sub];
    if (!existing) {
      return sendJson(res, 200, {
        valid: true,
        available: true,
        ownedBySelf: false,
        parked: false,
        normalized: sub,
        fullDomain: `${sub}.${DOMAIN}`,
        reason: "Adresse disponible"
      });
    }
    const ownedBySelf = Boolean(clientId && existing.clientId === clientId);
    return sendJson(res, 200, {
      valid: true,
      available: ownedBySelf,
      ownedBySelf,
      parked: Boolean(existing.parkedUntil),
      parkedUntil: existing.parkedUntil || null,
      normalized: sub,
      fullDomain: `${sub}.${DOMAIN}`,
      reason: ownedBySelf
        ? (existing.parkedUntil ? "Votre adresse conservée est prête à être reprise" : "C'est votre adresse actuelle")
        : "Cette adresse est déjà utilisée par un autre joueur."
    });
  }

  if (pathname === "/api/cubirium/release" && req.method === "POST") {
    recordIpConnection(ip);
    if (!checkRateLimit(ip, "release", 15)) {
      return sendJson(res, 429, { error: "Trop de tentatives. Patientez une minute." });
    }
    let body;
    try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { error: e.message }); }
    const clientId = String(body.clientId || "").trim();
    const ownerToken = String(body.ownerToken || "").trim();
    const keepDaysRaw = Number(body.keepDays || 0);
    const keepDays = keepDaysRaw > 0 ? Math.min(DOMAIN_KEEP_DAYS, Math.round(keepDaysRaw)) : 0;

    if (!UUID_RE.test(clientId) || !TOKEN_RE.test(ownerToken)) {
      return sendJson(res, 400, { error: "Identifiants client invalides." });
    }
    const currentSub = registry.byClientId[clientId] || null;
    if (!currentSub || !registry.bySubdomain[currentSub]) {
      return sendJson(res, 200, { success: true, released: true, kept: false });
    }
    const entry = registry.bySubdomain[currentSub];
    if (!verifyTokenHash(ownerToken, entry.ownerTokenHash)) {
      return sendJson(res, 403, { error: "Authentification de propriété invalide." });
    }

    const oldTunnel = activeTunnels.get(currentSub);
    if (oldTunnel) closeTunnel(oldTunnel, keepDays > 0 ? "domain parked" : "domain released");

    if (keepDays > 0) {
      const expiresAt = new Date(Date.now() + keepDays * 86400000).toISOString();
      entry.parkedUntil = expiresAt;
      entry.updatedAt = new Date().toISOString();
      saveRegistry();
      console.log(`[Registry] Parked ${currentSub}.${DOMAIN} until ${expiresAt}`);
      return sendJson(res, 200, {
        success: true,
        subdomain: currentSub,
        fullDomain: `${currentSub}.${DOMAIN}`,
        kept: true,
        parkedUntil: expiresAt
      });
    } else {
      delete registry.bySubdomain[currentSub];
      delete registry.byClientId[clientId];
      saveRegistry();
      console.log(`[Registry] Released ${currentSub}.${DOMAIN}`);
      return sendJson(res, 200, {
        success: true,
        subdomain: currentSub,
        kept: false,
        released: true
      });
    }
  }

  if (pathname === "/api/cubirium/claim" && req.method === "POST") {
    recordIpConnection(ip);
    sweepExpiredParkedDomains();
    if (!checkRateLimit(ip, "claim", 15)) {
      return sendJson(res, 429, { error: "Trop de tentatives. Patientez une minute." });
    }
    let body;
    try { body = await readJsonBody(req); } catch (e) { return sendJson(res, 400, { error: e.message }); }

    const clientId = String(body.clientId || "").trim();
    const ownerToken = String(body.ownerToken || "").trim();
    if (!UUID_RE.test(clientId) || !TOKEN_RE.test(ownerToken)) {
      return sendJson(res, 400, { error: "Identifiants client invalides." });
    }

    const currentSub = registry.byClientId[clientId] || null;
    if (currentSub) {
      const currentEntry = registry.bySubdomain[currentSub];
      if (!currentEntry || !verifyTokenHash(ownerToken, currentEntry.ownerTokenHash)) {
        return sendJson(res, 403, { error: "Authentification de propriété invalide." });
      }
    }

    let targetSub = normalizeSubdomain(body.subdomain);
    if (!targetSub && body.autoGenerate) {
      targetSub = currentSub || generateUniqueSubdomain();
    }

    const fmt = validateSubdomainFormat(targetSub);
    if (!fmt.ok) {
      return sendJson(res, 400, { error: fmt.reason });
    }
    if (isDomainBanned(targetSub)) {
      return sendJson(res, 403, { error: "Cette adresse a été suspendue par l'administrateur." });
    }

    const existingTarget = registry.bySubdomain[targetSub];
    if (existingTarget && existingTarget.clientId !== clientId) {
      return sendJson(res, 409, { error: "Cette adresse est déjà réservée par un autre joueur." });
    }

    const nowIso = new Date().toISOString();
    if (currentSub && currentSub === targetSub) {
      existingTarget.lastSeenAt = nowIso;
      delete existingTarget.parkedUntil;
      saveRegistry();
      return sendJson(res, 200, {
        success: true,
        unchanged: true,
        subdomain: targetSub,
        fullDomain: `${targetSub}.${DOMAIN}`
      });
    }

    if (!currentSub) {
      if (Object.keys(registry.bySubdomain).length >= MAX_REGISTRY_ENTRIES) {
        return sendJson(res, 503, { error: "Registre complet, veuillez réessayer plus tard." });
      }
      if (!checkDailyClaimQuota(ip)) {
        return sendJson(res, 429, { error: "Limite journalière de création d'adresses atteinte." });
      }
    }

    const prevPublicInfo = currentSub && registry.bySubdomain[currentSub] ? registry.bySubdomain[currentSub].publicInfo : undefined;
    if (currentSub && registry.bySubdomain[currentSub]) {
      const oldTunnel = activeTunnels.get(currentSub);
      if (oldTunnel) closeTunnel(oldTunnel, "subdomain renamed");
      delete registry.bySubdomain[currentSub];
    }
    registry.bySubdomain[targetSub] = {
      clientId,
      ownerTokenHash: hashToken(ownerToken),
      createdAt: currentSub ? (existingTarget ? existingTarget.createdAt : nowIso) : nowIso,
      updatedAt: nowIso,
      lastSeenAt: nowIso,
      ...(prevPublicInfo ? { publicInfo: prevPublicInfo } : {})
    };
    registry.byClientId[clientId] = targetSub;
    saveRegistry();

    console.log(`[Registry] ${currentSub ? `Renamed ${currentSub} -> ${targetSub}` : `Claimed ${targetSub}`} (client=${clientId.slice(0, 8)})`);
    return sendJson(res, 200, {
      success: true,
      previousSubdomain: currentSub,
      subdomain: targetSub,
      fullDomain: `${targetSub}.${DOMAIN}`
    });
  }

  if ((req.method === "GET" || req.method === "HEAD") && pathname === "/robots.txt") {
    const robots = "User-agent: *\nDisallow: /\n";
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": Buffer.byteLength(robots),
      "X-Content-Type-Options": "nosniff"
    });
    return res.end(robots);
  }

  if ((req.method === "GET" || req.method === "HEAD") && pathname === "/") {
    if (isIpBanned(ip)) {
      recordIpRateLimit(ip);
      return sendHtml(res, 403, buildSuspendedPage(""));
    }
    if (!checkRateLimit(ip, "web", 15)) {
      return sendHtml(res, 429, buildRateLimitPage());
    }
    const rawHost = String(req.headers.host || "").split(":")[0].trim().toLowerCase();
    const sub = extractSubdomainFromHost(rawHost);
    if (sub !== null) {
      if (isDomainBanned(sub)) {
        return sendHtml(res, 403, buildSuspendedPage(sub));
      }
      if (!SUBDOMAIN_RE.test(sub) || RESERVED_SUBDOMAINS.has(sub)) {
        if (!checkRateLimit(ip, "web404", 8)) return sendHtml(res, 429, buildRateLimitPage());
        return sendHtml(res, 404, buildNotFoundPage(sub));
      }
      const entry = registry.bySubdomain[sub];
      if (!entry) {
        if (!checkRateLimit(ip, "web404", 8)) return sendHtml(res, 429, buildRateLimitPage());
        return sendHtml(res, 404, buildNotFoundPage(sub));
      }
      const tunnel = activeTunnels.get(sub) || null;
      return sendHtml(res, 200, buildWorldPublicPage(sub, entry, tunnel));
    }
  }

  return sendJson(res, 404, { error: "Not found" });
});

httpServer.on("upgrade", (req, socket, head) => {
  socket.on("error", () => { try { socket.destroy(); } catch (_) {} });
  const ip = getClientIp(req);
  if (isIpBanned(ip)) {
    recordIpRateLimit(ip);
    socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
    socket.destroy();
    return;
  }

  const url = new URL(req.url, "http://127.0.0.1");
  const up = String(req.headers.upgrade || "").toLowerCase();
  if (url.pathname !== "/_cubirium_tunnel" || up !== "cubirium-tunnel") {
    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    socket.destroy();
    return;
  }

  if (activeUpgradeSockets >= MAX_UPGRADE_SOCKETS || !checkRateLimit(ip, "upgrade", 40)) {
    socket.write("HTTP/1.1 429 Too Many Requests\r\n\r\n");
    socket.destroy();
    return;
  }

  activeUpgradeSockets++;
  let countedClosed = false;
  const releaseSocketCount = () => {
    if (!countedClosed) {
      countedClosed = true;
      activeUpgradeSockets = Math.max(0, activeUpgradeSockets - 1);
    }
  };

  socket.setNoDelay(true);
  socket.setKeepAlive(true, 10000);
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
    "Upgrade: cubirium-tunnel\r\n" +
    "Connection: Upgrade\r\n\r\n"
  );

  let mode = "init";
  let rxBuf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
  let tunnelObj = null;
  let dataStreamTunnel = null;
  let udpOutWindowStart = Date.now();
  let udpOutCount = 0;

  const initTimer = setTimeout(() => {
    if (mode === "init") {
      try { socket.destroy(); } catch (_) {}
    }
  }, 5000);

  const onData = (chunk) => {
    if (mode === "stream") return;
    rxBuf = Buffer.concat([rxBuf, chunk]);
    const maxBuf = mode === "init" ? 8192 : 65536;
    if (rxBuf.length > maxBuf) {
      socket.destroy();
      return;
    }

    while (mode !== "stream") {
      const idx = rxBuf.indexOf(0);
      if (idx === -1) break;
      const frameStr = rxBuf.slice(0, idx).toString("utf8").trim();
      rxBuf = rxBuf.slice(idx + 1);
      if (!frameStr) continue;

      let msg;
      try { msg = JSON.parse(frameStr); } catch (_) { socket.destroy(); return; }

      if (mode === "init") {
        clearTimeout(initTimer);

        if (msg.Accept) {
          const connId = String(msg.Accept);
          if (!UUID_RE.test(connId)) { socket.destroy(); return; }
          const pending = pendingConns.get(connId);
          if (!pending) { socket.destroy(); return; }
          pendingConns.delete(connId);
          clearTimeout(pending.timer);
          if (pending.tunnel) {
            pending.tunnel.pendingCount = Math.max(0, (pending.tunnel.pendingCount || 1) - 1);
            if ((pending.tunnel.activeStreams || 0) >= MAX_DATA_STREAMS_PER_TUNNEL) {
              try { pending.playerSocket.destroy(); } catch (_) {}
              socket.destroy();
              return;
            }
            pending.tunnel.activeStreams = (pending.tunnel.activeStreams || 0) + 1;
            dataStreamTunnel = pending.tunnel;
          }

          mode = "stream";
          socket.removeListener("data", onData);

          const { playerSocket, chunks: pendingChunks, onExtraData } = pending;
          if (onExtraData) playerSocket.removeListener("data", onExtraData);
          if (playerSocket.destroyed) { socket.destroy(); return; }

          const hostIp = dataStreamTunnel ? dataStreamTunnel.ip : ip;
          const playerIp = normalizeIp(playerSocket.remoteAddress || "unknown");

          const combinedInitial = pendingChunks && pendingChunks.length > 0 ? Buffer.concat(pendingChunks) : null;
          if (combinedInitial && combinedInitial.length > 0) {
            socket.write(combinedInitial);
            recordIpBytes(hostIp, combinedInitial.length);
            recordIpBytes(playerIp, combinedInitial.length);
          }
          if (rxBuf.length > 0) {
            playerSocket.write(rxBuf);
            recordIpBytes(hostIp, rxBuf.length);
            rxBuf = Buffer.alloc(0);
          }
          playerSocket.on("data", (d) => {
            recordIpBytes(playerIp, d.length);
            recordIpBytes(hostIp, d.length);
          });
          socket.on("data", (d) => {
            recordIpBytes(hostIp, d.length);
          });
          playerSocket.pipe(socket);
          socket.pipe(playerSocket);
          playerSocket.resume();
          playerSocket.on("error", () => { try { socket.destroy(); } catch (_) {} });
          socket.on("error", () => { try { playerSocket.destroy(); } catch (_) {} });
          return;
        }

        if (msg.Hello !== undefined) {
          recordIpConnection(ip);
          const sub = normalizeSubdomain(msg.subdomain);
          const clientId = String(msg.clientId || "").trim();
          const ownerToken = String(msg.ownerToken || "").trim();
          if (isDomainBanned(sub)) {
            sendFrame(socket, { Error: "Cette adresse a été suspendue par l'administrateur." });
            socket.end();
            return;
          }
          const entry = registry.bySubdomain[sub];
          if (!entry || entry.clientId !== clientId || !verifyTokenHash(ownerToken, entry.ownerTokenHash)) {
            sendFrame(socket, { Error: "Adresse non autorisée ou non enregistrée pour ce client." });
            socket.end();
            return;
          }

          let ipTunnels = 0;
          for (const t of activeTunnels.values()) {
            if (t.ip === ip && t.subdomain !== sub) ipTunnels++;
          }
          if (ipTunnels >= MAX_TUNNELS_PER_IP) {
            sendFrame(socket, { Error: "Trop de tunnels actifs simultanés depuis cette connexion." });
            socket.end();
            return;
          }

          const prev = activeTunnels.get(sub);
          if (prev) closeTunnel(prev, "replaced by new session");

          mode = "control";
          tunnelObj = {
            subdomain: sub,
            clientId,
            ip,
            socket,
            bedrock: Boolean(msg.bedrock),
            pendingCount: 0,
            activeStreams: 0,
            hbTimer: null
          };
          activeTunnels.set(sub, tunnelObj);

          let bedrockActive = false;
          if (tunnelObj.bedrock && (!activeBedrockTunnel || activeBedrockTunnel === tunnelObj)) {
            activeBedrockTunnel = tunnelObj;
            bedrockActive = true;
          }

          delete entry.parkedUntil;
          entry.lastSeenAt = new Date().toISOString();
          if (msg.worldInfo && typeof msg.worldInfo === "object") {
            const cleanedInfo = sanitizePublicWorldInfo(msg.worldInfo);
            if (cleanedInfo) entry.publicInfo = cleanedInfo;
          }
          saveRegistry();

          sendFrame(socket, {
            Hello: MC_JAVA_PORT,
            subdomain: sub,
            publicAddress: `${sub}.${DOMAIN}`,
            bedrockActive,
            bedrockPort: bedrockActive ? MC_BEDROCK_PORT : null
          });

          console.log(`[Tunnel] Online: ${sub}.${DOMAIN} (bedrock=${bedrockActive})`);

          tunnelObj.hbTimer = setInterval(() => {
            sendFrame(socket, "Heartbeat");
          }, 10000);
          continue;
        }

        socket.destroy();
        return;
      }

      if (mode === "control") {
        if (msg === "ping" || msg.ping) {
          sendFrame(socket, { pong: true });
        } else if (msg.UdpOut && activeBedrockTunnel === tunnelObj) {
          const now = Date.now();
          if (now - udpOutWindowStart > 1000) {
            udpOutWindowStart = now;
            udpOutCount = 0;
          }
          if (++udpOutCount > 2500) continue;

          const peer = String(msg.UdpOut.peer || "");
          const peerTs = recentUdpPeers.get(peer);
          if (!peerTs || now - peerTs > UDP_PEER_TTL_MS) continue;

          const b64 = String(msg.UdpOut.data || "");
          const sep = peer.lastIndexOf(":");
          if (sep > 0 && b64.length < 3072) {
            const pHost = peer.slice(0, sep);
            const pPort = parseInt(peer.slice(sep + 1), 10);
            if (pPort > 0 && pPort <= 65535 && !isIpBanned(pHost)) {
              try {
                const rawUdp = Buffer.from(b64, "base64");
                if (rawUdp.length <= 2048) {
                  recordIpBytes(ip, rawUdp.length);
                  udpServer.send(rawUdp, pPort, pHost);
                }
              } catch (_) {}
            }
          }
        }
      }
    }
  };

  socket.on("data", onData);
  socket.on("close", () => {
    clearTimeout(initTimer);
    releaseSocketCount();
    if (dataStreamTunnel) {
      dataStreamTunnel.activeStreams = Math.max(0, (dataStreamTunnel.activeStreams || 1) - 1);
      dataStreamTunnel = null;
    }
    if (tunnelObj) {
      closeTunnel(tunnelObj, "control closed");
      tunnelObj = null;
    }
  });
});

// ============================================================================
// Public Minecraft Java TCP Router (0.0.0.0:25565)
// ============================================================================
const mcTcpServer = net.createServer((playerSocket) => {
  const playerIp = normalizeIp(playerSocket.remoteAddress || "unknown");
  if (isIpBanned(playerIp)) {
    recordIpRateLimit(playerIp);
    try { playerSocket.destroy(); } catch (_) {}
    return;
  }
  recordIpConnection(playerIp);
  if (!checkRateLimit(playerIp, "mc_tcp", 60) || pendingConns.size >= MAX_PENDING_CONNS) {
    try { playerSocket.destroy(); } catch (_) {}
    return;
  }
  playerSocket.setNoDelay(true);
  let chunks = [];
  let total = 0;
  let routed = false;

  const handshakeTimer = setTimeout(() => {
    if (!routed) { try { playerSocket.destroy(); } catch (_) {} }
  }, 5000);

  const onPlayerData = (chunk) => {
    if (routed) return;
    chunks.push(chunk);
    total += chunk.length;
    if (total > 4096) {
      clearTimeout(handshakeTimer);
      playerSocket.destroy();
      return;
    }

    const buf = Buffer.concat(chunks);
    const parsed = parseMcHandshake(buf);
    if (parsed.needMore) return;

    routed = true;
    clearTimeout(handshakeTimer);
    playerSocket.removeListener("data", onPlayerData);

    if (parsed.invalid) {
      playerSocket.destroy();
      return;
    }

    const sub = extractSubdomainFromHost(parsed.host);
    if (sub && isDomainBanned(sub)) {
      try {
        const kickJson = JSON.stringify({ text: "Cette adresse Cubirium est suspendue." });
        playerSocket.end(buildMcPacket(0, buildMcString(kickJson)));
      } catch (_) {
        playerSocket.destroy();
      }
      return;
    }
    const tunnel = sub ? activeTunnels.get(sub) : null;

    if (!tunnel || tunnel.socket.destroyed) {
      try {
        if (parsed.nextState === 1) {
          const statusJson = JSON.stringify({
            version: { name: "Cubirium", protocol: parsed.protocol || 765 },
            players: { max: 0, online: 0 },
            description: { text: "Serveur hors ligne - Cubirium" }
          });
          playerSocket.end(buildMcPacket(0, buildMcString(statusJson)));
        } else {
          const kickJson = JSON.stringify({ text: "Ce serveur Cubirium est actuellement hors ligne." });
          playerSocket.end(buildMcPacket(0, buildMcString(kickJson)));
        }
      } catch (_) {
        playerSocket.destroy();
      }
      return;
    }

    if ((tunnel.pendingCount || 0) >= MAX_PENDING_PER_TUNNEL || (tunnel.activeStreams || 0) >= MAX_DATA_STREAMS_PER_TUNNEL) {
      try { playerSocket.destroy(); } catch (_) {}
      return;
    }
    tunnel.pendingCount = (tunnel.pendingCount || 0) + 1;
    const connId = crypto.randomUUID();
    const timer = setTimeout(() => {
      pendingConns.delete(connId);
      tunnel.pendingCount = Math.max(0, (tunnel.pendingCount || 1) - 1);
      try { playerSocket.destroy(); } catch (_) {}
    }, 8000);

    const pendingChunks = [buf];
    let pendingBytes = buf.length;
    const onExtraData = (extra) => {
      pendingChunks.push(extra);
      pendingBytes += extra.length;
      if (pendingBytes > 65536) playerSocket.pause();
    };
    playerSocket.on("data", onExtraData);
    pendingConns.set(connId, { playerSocket, chunks: pendingChunks, onExtraData, timer, tunnel });
    playerSocket.on("close", () => {
      const p = pendingConns.get(connId);
      if (p) {
        clearTimeout(p.timer);
        pendingConns.delete(connId);
        if (p.tunnel) p.tunnel.pendingCount = Math.max(0, (p.tunnel.pendingCount || 1) - 1);
      }
    });

    if (!sendFrame(tunnel.socket, { Connection: connId })) {
      clearTimeout(timer);
      pendingConns.delete(connId);
      tunnel.pendingCount = Math.max(0, (tunnel.pendingCount || 1) - 1);
      playerSocket.destroy();
    }
  };

  playerSocket.on("data", onPlayerData);
  playerSocket.on("error", () => {
    clearTimeout(handshakeTimer);
    try { playerSocket.destroy(); } catch (_) {}
  });
});

// ============================================================================
// Public Minecraft Bedrock UDP Relay (0.0.0.0:25565)
// ============================================================================
const udpServer = dgram.createSocket("udp4");
udpServer.on("message", (msg, rinfo) => {
  if (!activeBedrockTunnel || activeBedrockTunnel.socket.destroyed) return;
  const senderIp = normalizeIp(rinfo.address);
  if (isIpBanned(senderIp)) {
    recordIpRateLimit(senderIp);
    return;
  }
  if (msg.length > 2048) return;
  const peerKey = `${rinfo.address}:${rinfo.port}`;
  if (!recentUdpPeers.has(peerKey) && recentUdpPeers.size >= MAX_UDP_PEERS) return;
  recentUdpPeers.set(peerKey, Date.now());
  recordIpBytes(senderIp, msg.length);
  sendFrame(activeBedrockTunnel.socket, {
    UdpIn: {
      peer: `${rinfo.address}:${rinfo.port}`,
      data: msg.toString("base64")
    }
  });
});
udpServer.on("error", (err) => {
  console.error("[UDP] Error:", err.message);
});

// ============================================================================
// Boot
// ============================================================================
loadRegistry();
loadAdminState();
httpServer.listen(HTTP_PORT, "127.0.0.1", () => {
  console.log(`[Relay] HTTP/Upgrade API listening on 127.0.0.1:${HTTP_PORT}`);
});
mcTcpServer.maxConnections = 300;
mcTcpServer.listen(MC_JAVA_PORT, "0.0.0.0", () => {
  console.log(`[Relay] Minecraft Java TCP router listening on 0.0.0.0:${MC_JAVA_PORT}`);
});
udpServer.bind(MC_BEDROCK_PORT, "0.0.0.0", () => {
  console.log(`[Relay] Minecraft Bedrock UDP relay listening on 0.0.0.0:${MC_BEDROCK_PORT}`);
});
