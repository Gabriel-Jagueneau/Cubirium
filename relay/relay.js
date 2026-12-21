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

function buildAdminPanelHtml() {
  return `<!DOCTYPE html>
<html lang="fr">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Cubirium - Administration du relais</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{min-height:100vh;background:#090b12;color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;font-size:14px;line-height:1.45}
  .wrap{max-width:1180px;margin:0 auto;padding:28px 20px 60px}
  .topbar{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:24px;flex-wrap:wrap}
  .brand h1{font-size:1.3rem;font-weight:700;color:#fff;letter-spacing:-.02em}
  .brand p{font-size:.82rem;color:#94a3b8;margin-top:2px}
  .actions{display:flex;gap:8px;align-items:center}
  button{font:inherit;cursor:pointer;border:1px solid rgba(255,255,255,.12);border-radius:9px;padding:7px 14px;background:rgba(255,255,255,.05);color:#f1f5f9;font-size:.82rem;font-weight:600;transition:background .15s,border-color .15s}
  button:hover{background:rgba(255,255,255,.1)}
  .btn-primary{background:#6366f1;border-color:#6366f1;color:#fff}
  .btn-primary:hover{background:#4f46e5}
  .btn-danger{background:rgba(239,68,68,.14);border-color:rgba(239,68,68,.35);color:#fecaca}
  .btn-danger:hover{background:rgba(239,68,68,.24)}
  .btn-ok{background:rgba(16,185,129,.14);border-color:rgba(16,185,129,.35);color:#a7f3d0}
  .btn-ok:hover{background:rgba(16,185,129,.24)}
  .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px;margin-bottom:22px}
  .kpi{background:#111420;border:1px solid rgba(255,255,255,.08);border-radius:14px;padding:16px 18px}
  .kpi span{display:block;font-size:.76rem;color:#94a3b8;text-transform:uppercase;letter-spacing:.04em}
  .kpi strong{display:block;font-size:1.55rem;font-weight:700;color:#fff;margin-top:6px}
  .card{background:#111420;border:1px solid rgba(255,255,255,.08);border-radius:14px;padding:18px;margin-bottom:18px}
  .card-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:14px;flex-wrap:wrap}
  .card-head h2{font-size:1rem;font-weight:700;color:#fff}
  .ban-form{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
  input,select{font:inherit;font-size:.82rem;color:#f8fafc;background:#0a0d16;border:1px solid rgba(255,255,255,.12);border-radius:9px;padding:7px 11px;outline:none}
  input:focus,select:focus{border-color:#6366f1}
  .table-wrap{overflow-x:auto}
  table{width:100%;border-collapse:collapse;font-size:.82rem}
  th,td{text-align:left;padding:10px 12px;border-bottom:1px solid rgba(255,255,255,.06);white-space:nowrap}
  th{color:#94a3b8;font-weight:600;font-size:.75rem;text-transform:uppercase;letter-spacing:.03em}
  td.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  .badge{display:inline-flex;align-items:center;gap:6px;padding:3px 9px;border-radius:999px;font-size:.72rem;font-weight:600;border:1px solid rgba(255,255,255,.1)}
  .badge.on{background:rgba(16,185,129,.14);border-color:rgba(16,185,129,.35);color:#6ee7b7}
  .badge.off{background:rgba(148,163,184,.1);color:#94a3b8}
  .badge.park{background:rgba(245,158,11,.14);border-color:rgba(245,158,11,.35);color:#fcd34d}
  .badge.ban{background:rgba(239,68,68,.16);border-color:rgba(239,68,68,.38);color:#fca5a5}
  .login-box{max-width:380px;margin:12vh auto;background:#111420;border:1px solid rgba(255,255,255,.1);border-radius:16px;padding:28px}
  .login-box h1{font-size:1.2rem;margin-bottom:6px;color:#fff}
  .login-box p{font-size:.82rem;color:#94a3b8;margin-bottom:18px}
  .login-box input{width:100%;margin-bottom:12px}
  .login-box button{width:100%}
  .err{color:#fca5a5;font-size:.8rem;margin-top:10px;min-height:18px}
  .muted{color:#64748b}
  .tabs{display:flex;gap:6px;margin-bottom:16px}
  .tab.active{background:#6366f1;border-color:#6366f1;color:#fff}
</style>
</head>
<body>
<div class="wrap" id="app">
  <div class="login-box" id="loginView" style="display:none">
    <h1>Relais Cubirium</h1>
    <p>Saisissez le jeton d'administration du relais.</p>
    <form id="loginForm">
      <input type="password" id="tokenInput" placeholder="Jeton d'administration" autocomplete="current-password" required />
      <button type="submit" class="btn-primary">Se connecter</button>
      <div class="err" id="loginErr"></div>
    </form>
  </div>

  <div id="dashView" style="display:none">
    <div class="topbar">
      <div class="brand">
        <h1>Administration du relais Cubirium</h1>
        <p>Modération IP, domaines et métriques minimales anti-abus (conservées 30 jours).</p>
      </div>
      <div class="actions">
        <button id="btnRefresh">Actualiser</button>
        <button id="btnLogout">Déconnexion</button>
      </div>
    </div>

    <div class="kpis">
      <div class="kpi"><span>Tunnels actifs</span><strong id="kTunnels">-</strong></div>
      <div class="kpi"><span>Domaines enregistrés</span><strong id="kDomains">-</strong></div>
      <div class="kpi"><span>IP suivies</span><strong id="kIps">-</strong></div>
      <div class="kpi"><span>Bans actifs</span><strong id="kBans">-</strong></div>
    </div>

    <div class="card">
      <div class="card-head"><h2>Blocage manuel</h2></div>
      <form class="ban-form" id="manualBanForm">
        <select id="banType">
          <option value="ip">Adresse IP (transit bloqué)</option>
          <option value="domain">Sous-domaine</option>
        </select>
        <input type="text" id="banValue" placeholder="ex. 1.2.3.4 ou mon-serveur" required />
        <input type="text" id="banReason" placeholder="Motif (optionnel)" />
        <button type="submit" class="btn-danger">Bannir</button>
      </form>
    </div>

    <div class="tabs">
      <button class="tab active" data-tab="ips">IPs et statistiques</button>
      <button class="tab" data-tab="domains">Domaines</button>
      <button class="tab" data-tab="bans">Bans actifs</button>
    </div>

    <div class="card" id="panel-ips">
      <div class="card-head">
        <h2>Statistiques par IP (4 données : connexions, trafic, blocages, dernière activité)</h2>
        <input type="search" id="searchIps" placeholder="Filtrer IP..." />
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>IP</th><th>Connexions</th><th>Trafic transféré</th><th>Blocages / 429</th><th>Dernière activité</th><th>Statut</th><th>Action</th></tr></thead>
          <tbody id="tbodyIps"></tbody>
        </table>
      </div>
    </div>

    <div class="card" id="panel-domains" style="display:none">
      <div class="card-head">
        <h2>Domaines *.cubirium.fr</h2>
        <input type="search" id="searchDomains" placeholder="Filtrer domaine..." />
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Sous-domaine</th><th>Statut</th><th>Dernière activité</th><th>Réservation</th><th>Action</th></tr></thead>
          <tbody id="tbodyDomains"></tbody>
        </table>
      </div>
    </div>

    <div class="card" id="panel-bans" style="display:none">
      <div class="card-head"><h2>IPs et domaines bannis</h2></div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Type</th><th>Cible</th><th>Motif</th><th>Date</th><th>Action</th></tr></thead>
          <tbody id="tbodyBans"></tbody>
        </table>
      </div>
    </div>
  </div>
</div>
<script>
let stateData = null;
function fmtBytes(n){n=Number(n)||0;if(n<1024)return n+' o';if(n<1048576)return(n/1024).toFixed(1)+' Ko';if(n<1073741824)return(n/1048576).toFixed(2)+' Mo';return(n/1073741824).toFixed(2)+' Go';}
function fmtDate(iso){if(!iso)return'-';try{return new Date(iso).toLocaleString('fr-FR');}catch(e){return iso;}}
function esc(s){return String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');}
async function api(url, opts){
  const res = await fetch(url, Object.assign({headers:{'Content-Type':'application/json'}}, opts));
  if(res.status===401){document.getElementById('loginView').style.display='block';document.getElementById('dashView').style.display='none';return null;}
  return res.json();
}
async function loadOverview(){
  const data = await api('/api/admin/overview');
  if(!data) return;
  stateData = data;
  document.getElementById('loginView').style.display='none';
  document.getElementById('dashView').style.display='block';
  document.getElementById('kTunnels').textContent = data.activeTunnelsCount;
  document.getElementById('kDomains').textContent = data.domains.length;
  document.getElementById('kIps').textContent = data.ips.length;
  document.getElementById('kBans').textContent = data.bannedIps.length + data.bannedDomains.length;
  renderAll();
}
function renderAll(){
  if(!stateData) return;
  const qIp = (document.getElementById('searchIps').value||'').toLowerCase();
  const tbodyIps = document.getElementById('tbodyIps');
  const ips = stateData.ips.filter(r => r.ip.toLowerCase().includes(qIp));
  tbodyIps.innerHTML = ips.map(r => '<tr>' +
    '<td class="mono">'+esc(r.ip)+'</td>' +
    '<td>'+r.connections+'</td>' +
    '<td>'+fmtBytes(r.bytesTransferred)+'</td>' +
    '<td>'+r.rateLimitHits+'</td>' +
    '<td>'+esc(fmtDate(r.lastSeenAt))+'</td>' +
    '<td>'+(r.banned?'<span class="badge ban">Bannie</span>':(r.activeTunnel?'<span class="badge on">Tunnel actif</span>':'<span class="badge off">Inactif</span>'))+'</td>' +
    '<td>'+(r.banned?'<button class="btn-ok" data-act="unban-ip" data-val="'+esc(r.ip)+'">Débannir</button>':'<button class="btn-danger" data-act="ban-ip" data-val="'+esc(r.ip)+'">Bannir</button>')+'</td>' +
    '</tr>').join('') || '<tr><td colspan="7" class="muted">Aucune IP enregistrée.</td></tr>';

  const qDom = (document.getElementById('searchDomains').value||'').toLowerCase();
  const tbodyDomains = document.getElementById('tbodyDomains');
  const doms = stateData.domains.filter(d => d.subdomain.toLowerCase().includes(qDom));
  tbodyDomains.innerHTML = doms.map(d => {
    const st = d.banned?'<span class="badge ban">Banni</span>':(d.online?'<span class="badge on">En ligne</span>':(d.parkedUntil?'<span class="badge park">Conservé</span>':'<span class="badge off">Hors ligne</span>'));
    return '<tr>' +
      '<td class="mono">'+esc(d.subdomain)+'.cubirium.fr</td>' +
      '<td>'+st+'</td>' +
      '<td>'+esc(fmtDate(d.lastSeenAt))+'</td>' +
      '<td>'+(d.parkedUntil?'Jusqu&#39;au '+esc(fmtDate(d.parkedUntil)):'Actif')+'</td>' +
      '<td>'+(d.banned?'<button class="btn-ok" data-act="unban-dom" data-val="'+esc(d.subdomain)+'">Débannir</button>':'<button class="btn-danger" data-act="ban-dom" data-val="'+esc(d.subdomain)+'">Bannir</button>')+' <button data-act="del-dom" data-val="'+esc(d.subdomain)+'">Libérer</button></td>' +
      '</tr>';
  }).join('') || '<tr><td colspan="5" class="muted">Aucun domaine enregistré.</td></tr>';

  const tbodyBans = document.getElementById('tbodyBans');
  const rows = stateData.bannedIps.map(b => ({t:'IP',v:b.target,r:b.reason,d:b.createdAt,act:'unban-ip'}))
    .concat(stateData.bannedDomains.map(b => ({t:'Domaine',v:b.target,r:b.reason,d:b.createdAt,act:'unban-dom'})));
  tbodyBans.innerHTML = rows.map(b => '<tr>' +
    '<td>'+esc(b.t)+'</td>' +
    '<td class="mono">'+esc(b.v)+'</td>' +
    '<td>'+esc(b.r||'-')+'</td>' +
    '<td>'+esc(fmtDate(b.d))+'</td>' +
    '<td><button class="btn-ok" data-act="'+b.act+'" data-val="'+esc(b.v)+'">Retirer</button></td>' +
    '</tr>').join('') || '<tr><td colspan="5" class="muted">Aucun ban actif.</td></tr>';
}
document.addEventListener('click', async (e) => {
  const tab = e.target.closest('.tab');
  if(tab){
    document.querySelectorAll('.tab').forEach(t=>t.classList.remove('active'));
    tab.classList.add('active');
    const id = tab.dataset.tab;
    ['ips','domains','bans'].forEach(k=>{document.getElementById('panel-'+k).style.display=(k===id?'block':'none');});
    return;
  }
  const btn = e.target.closest('button[data-act]');
  if(!btn) return;
  const act = btn.dataset.act, val = btn.dataset.val;
  if(act==='ban-ip') await api('/api/admin/ban-ip',{method:'POST',body:JSON.stringify({ip:val,reason:'Blocage manuel'})});
  if(act==='unban-ip') await api('/api/admin/unban-ip',{method:'POST',body:JSON.stringify({ip:val})});
  if(act==='ban-dom') await api('/api/admin/ban-domain',{method:'POST',body:JSON.stringify({subdomain:val,reason:'Blocage manuel'})});
  if(act==='unban-dom') await api('/api/admin/unban-domain',{method:'POST',body:JSON.stringify({subdomain:val})});
  if(act==='del-dom' && confirm('Libérer définitivement '+val+'.cubirium.fr ?')) await api('/api/admin/release-domain',{method:'POST',body:JSON.stringify({subdomain:val})});
  loadOverview();
});
document.getElementById('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const tok = document.getElementById('tokenInput').value.trim();
  const res = await fetch('/api/admin/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token:tok})});
  if(!res.ok){const d=await res.json().catch(()=>({}));document.getElementById('loginErr').textContent=d.error||'Jeton invalide';return;}
  document.getElementById('loginErr').textContent='';
  loadOverview();
});
document.getElementById('manualBanForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const t = document.getElementById('banType').value;
  const v = document.getElementById('banValue').value.trim();
  const r = document.getElementById('banReason').value.trim();
  if(!v) return;
  if(t==='ip') await api('/api/admin/ban-ip',{method:'POST',body:JSON.stringify({ip:v,reason:r||'Blocage manuel'})});
  else await api('/api/admin/ban-domain',{method:'POST',body:JSON.stringify({subdomain:v,reason:r||'Blocage manuel'})});
  document.getElementById('banValue').value='';
  document.getElementById('banReason').value='';
  loadOverview();
});
document.getElementById('searchIps').addEventListener('input', renderAll);
document.getElementById('searchDomains').addEventListener('input', renderAll);
document.getElementById('btnRefresh').addEventListener('click', loadOverview);
document.getElementById('btnLogout').addEventListener('click', async () => { await fetch('/api/admin/logout',{method:'POST'}); loadOverview(); });
loadOverview();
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
      "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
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
      { "Set-Cookie": `${ADMIN_COOKIE_NAME}=${encodeURIComponent(sessTok)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(ADMIN_SESSION_TTL_MS / 1000)}` }
    );
  }

  if (pathname === "/api/admin/logout" && req.method === "POST") {
    const cookies = parseCookies(req);
    if (cookies[ADMIN_COOKIE_NAME]) ADMIN_SESSIONS.delete(cookies[ADMIN_COOKIE_NAME]);
    return sendJson(
      res,
      200,
      { success: true },
      { "Set-Cookie": `${ADMIN_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` }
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
