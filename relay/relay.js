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
const MAX_DAILY_CLAIMS_MAP = 10000;
const MAX_RATE_BUCKETS = 20000;
const STATS_RETENTION_MS = 30 * 86400000;
const DOMAIN_KEEP_DAYS = 30;
const ADMIN_COOKIE_NAME = "cubirium_admin";
const ADMIN_SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const ADMIN_TAB_LEAVE_GRACE_MS = 10000;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function toNullObj(src) {
  const out = Object.create(null);
  if (src && typeof src === "object" && !Array.isArray(src)) {
    for (const [k, v] of Object.entries(src)) {
      if (!FORBIDDEN_KEYS.has(k)) out[k] = v;
    }
  }
  return out;
}

function isPrivateOrLoopbackIp(ip) {
  if (!ip) return true;
  if (ip === "127.0.0.1" || ip === "::1" || ip === "0.0.0.0" || ip === "::") return true;
  if (/^(10\.|127\.|169\.254\.|192\.168\.)/.test(ip)) return true;
  const m172 = /^172\.(\d{1,3})\./.exec(ip);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  if (/^(fc|fd|fe80)/i.test(ip)) return true;
  return false;
}

function isSafeBannableIp(raw) {
  const ip = normalizeIp(raw);
  if (!ip || FORBIDDEN_KEYS.has(ip) || net.isIP(ip) === 0) return false;
  return !isPrivateOrLoopbackIp(ip);
}

function safeParseUrl(rawUrl) {
  try {
    return new URL(String(rawUrl || "/"), "http://127.0.0.1");
  } catch (_) {
    return null;
  }
}

process.on("uncaughtException", (err) => {
  console.error("[Relay] Uncaught exception:", err && err.stack ? err.stack : err);
  try { flushRegistrySync(); flushAdminStateSync(); } catch (_) {}
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  console.error("[Relay] Unhandled rejection:", reason);
});

let activeUpgradeSockets = 0;
const recentUdpPeers = new Map();
const dailyNewClaimsByIp = new Map();
const udpRateBuckets = new Map();
let saveRegistryTimer = null;
let saveRegistryInFlight = false;
let saveRegistryDirty = false;
let saveAdminTimer = null;
let saveAdminInFlight = false;
let saveAdminDirty = false;
let lastSweepMs = 0;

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
const ADMIN_LEAVE_TIMERS = new Map(); // token -> Timeout

function cancelAdminLeaveTimer(tok) {
  const t = ADMIN_LEAVE_TIMERS.get(tok);
  if (t) {
    clearTimeout(t);
    ADMIN_LEAVE_TIMERS.delete(tok);
  }
}

function deleteAdminSession(tok) {
  if (!tok) return;
  cancelAdminLeaveTimer(tok);
  ADMIN_SESSIONS.delete(tok);
}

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
  const out = Object.create(null);
  const raw = String(req.headers.cookie || "");
  if (!raw) return out;
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (!k || FORBIDDEN_KEYS.has(k)) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch (_) {
      out[k] = v;
    }
  }
  return out;
}

function isAllowedAdminOrigin(req) {
  const secFetch = String(req.headers["sec-fetch-site"] || "").toLowerCase();
  if (secFetch && secFetch !== "same-origin" && secFetch !== "none") {
    return false;
  }
  const origin = String(req.headers.origin || "").trim();
  if (!origin) return true;
  try {
    const u = new URL(origin);
    const reqHost = String(req.headers.host || "").split(":")[0].trim().toLowerCase();
    const originHost = u.hostname.toLowerCase();
    return originHost === reqHost && (u.protocol === "https:" || originHost === "127.0.0.1" || originHost === "localhost");
  } catch (_) {
    return false;
  }
}

function isHttpsRequest(req) {
  if (req.headers["x-forwarded-proto"] === "https") return true;
  if (req.headers["x-real-ip"]) return true;
  const host = String(req.headers.host || "").split(":")[0].trim().toLowerCase();
  return host !== "127.0.0.1" && host !== "localhost";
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
    if (exp > Date.now()) {
      cancelAdminLeaveTimer(sess);
      ADMIN_SESSIONS.set(sess, Date.now() + ADMIN_SESSION_TTL_MS);
      return true;
    }
    deleteAdminSession(sess);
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
  bannedIps: Object.create(null),     // ip -> { reason, createdAt }
  bannedDomains: Object.create(null), // sub -> { reason, createdAt }
  ipStats: Object.create(null)        // ip -> { connections, bytesTransferred, rateLimitHits, lastSeenAt }
};
let ipStatsCount = 0;

function loadAdminState() {
  try {
    if (fs.existsSync(ADMIN_STATE_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(ADMIN_STATE_PATH, "utf8"));
      if (parsed && typeof parsed === "object") {
        adminState.bannedIps = toNullObj(parsed.bannedIps);
        adminState.bannedDomains = toNullObj(parsed.bannedDomains);
        adminState.ipStats = toNullObj(parsed.ipStats);
        ipStatsCount = Object.keys(adminState.ipStats).length;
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
    const tmpPath = ADMIN_STATE_PATH + ".sync.tmp";
    const payload = JSON.stringify(adminState);
    fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, ADMIN_STATE_PATH);
  } catch (err) {
    console.error("[AdminState] Flush error:", err.message);
  }
}

async function flushAdminStateAsync() {
  if (saveAdminInFlight) {
    saveAdminDirty = true;
    return;
  }
  saveAdminInFlight = true;
  saveAdminDirty = false;
  try {
    const tmpPath = ADMIN_STATE_PATH + ".tmp";
    const payload = JSON.stringify(adminState);
    await fs.promises.writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    await fs.promises.rename(tmpPath, ADMIN_STATE_PATH);
  } catch (err) {
    console.error("[AdminState] Async flush error:", err.message);
  } finally {
    saveAdminInFlight = false;
    if (saveAdminDirty) saveAdminState();
  }
}

function saveAdminState() {
  if (saveAdminTimer) return;
  saveAdminTimer = setTimeout(() => {
    saveAdminTimer = null;
    flushAdminStateAsync();
  }, 3000);
  if (typeof saveAdminTimer.unref === "function") saveAdminTimer.unref();
}

function normalizeIp(raw) {
  let ip = String(raw || "unknown").trim();
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  return ip || "unknown";
}

function ensureIpStat(rawIp) {
  const ip = normalizeIp(rawIp);
  if (!ip || FORBIDDEN_KEYS.has(ip) || ip === "unknown" || ip === "127.0.0.1" || ip === "::1") return null;
  let rec = adminState.ipStats[ip];
  if (!rec) {
    if (ipStatsCount >= MAX_TRACKED_IPS) {
      let oldestKey = null;
      let oldestTs = Infinity;
      for (const k of Object.keys(adminState.ipStats)) {
        const entry = adminState.ipStats[k];
        const ts = entry && entry.lastSeenMs ? entry.lastSeenMs : (Date.parse(entry && entry.lastSeenAt || 0) || 0);
        if (ts < oldestTs) {
          oldestTs = ts;
          oldestKey = k;
        }
      }
      if (oldestKey) {
        delete adminState.ipStats[oldestKey];
        ipStatsCount = Math.max(0, ipStatsCount - 1);
      }
    }
    const now = Date.now();
    rec = {
      connections: 0,
      bytesTransferred: 0,
      rateLimitHits: 0,
      lastSeenAt: new Date(now).toISOString(),
      lastSeenMs: now
    };
    adminState.ipStats[ip] = rec;
    ipStatsCount++;
  }
  return rec;
}

function touchIpStat(rec) {
  const now = Date.now();
  if (!rec.lastSeenMs || now - rec.lastSeenMs >= 1000) {
    rec.lastSeenMs = now;
    rec.lastSeenAt = new Date(now).toISOString();
  }
}

function recordIpConnection(ip) {
  const rec = ensureIpStat(ip);
  if (!rec) return;
  rec.connections = (rec.connections || 0) + 1;
  touchIpStat(rec);
  saveAdminState();
}

function recordIpBytes(ip, bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return;
  const rec = ensureIpStat(ip);
  if (!rec) return;
  rec.bytesTransferred = (rec.bytesTransferred || 0) + n;
  touchIpStat(rec);
  saveAdminState();
}

function recordIpRateLimit(ip) {
  const rec = ensureIpStat(ip);
  if (!rec) return;
  rec.rateLimitHits = (rec.rateLimitHits || 0) + 1;
  touchIpStat(rec);
  saveAdminState();
}

function isIpBanned(rawIp) {
  const ip = normalizeIp(rawIp);
  if (!ip || FORBIDDEN_KEYS.has(ip)) return false;
  return Boolean(adminState.bannedIps[ip]);
}

function isDomainBanned(rawSub) {
  const sub = normalizeSubdomain(rawSub);
  if (!sub || FORBIDDEN_KEYS.has(sub)) return false;
  return Boolean(adminState.bannedDomains[sub]);
}

function pruneOldIpStats() {
  const now = Date.now();
  let changed = false;
  for (const [ip, rec] of Object.entries(adminState.ipStats)) {
    const ts = rec && rec.lastSeenMs ? rec.lastSeenMs : (Date.parse(rec && rec.lastSeenAt || 0) || 0);
    if (now - ts > STATS_RETENTION_MS) {
      delete adminState.ipStats[ip];
      ipStatsCount = Math.max(0, ipStatsCount - 1);
      changed = true;
    }
  }
  if (changed) saveAdminState();
}

// ============================================================================
// Persistent Subdomain Registry (Atomic JSON with SHA-256 ownerToken hashes)
// ============================================================================
let registry = { bySubdomain: Object.create(null), byClientId: Object.create(null) };

function flushRegistrySync() {
  if (saveRegistryTimer) {
    clearTimeout(saveRegistryTimer);
    saveRegistryTimer = null;
  }
  try {
    const tmpPath = REGISTRY_PATH + ".sync.tmp";
    const payload = JSON.stringify({ bySubdomain: registry.bySubdomain });
    fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, REGISTRY_PATH);
  } catch (err) {
    console.error("[Registry] Flush error:", err.message);
  }
}

async function flushRegistryAsync() {
  if (saveRegistryInFlight) {
    saveRegistryDirty = true;
    return;
  }
  saveRegistryInFlight = true;
  saveRegistryDirty = false;
  try {
    const tmpPath = REGISTRY_PATH + ".tmp";
    const payload = JSON.stringify({ bySubdomain: registry.bySubdomain });
    await fs.promises.writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    await fs.promises.rename(tmpPath, REGISTRY_PATH);
  } catch (err) {
    console.error("[Registry] Async flush error:", err.message);
  } finally {
    saveRegistryInFlight = false;
    if (saveRegistryDirty) saveRegistry();
  }
}

function sweepExpiredParkedDomains(force = false) {
  const now = Date.now();
  if (!force && now - lastSweepMs < 15000) return;
  lastSweepMs = now;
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
    if (!rec && dailyNewClaimsByIp.size >= MAX_DAILY_CLAIMS_MAP) {
      const firstKey = dailyNewClaimsByIp.keys().next().value;
      if (firstKey !== undefined) dailyNewClaimsByIp.delete(firstKey);
    }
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
  for (const [k, b] of udpRateBuckets.entries()) {
    if (now - b.start > 5000) udpRateBuckets.delete(k);
  }
  for (const [tok, exp] of ADMIN_SESSIONS.entries()) {
    if (exp <= now) deleteAdminSession(tok);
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
        registry.bySubdomain = toNullObj(parsed.bySubdomain);
        registry.byClientId = Object.create(null);
        for (const [sub, entry] of Object.entries(registry.bySubdomain)) {
          if (entry && entry.clientId && !FORBIDDEN_KEYS.has(entry.clientId)) {
            registry.byClientId[entry.clientId] = sub;
          }
        }
      }
    }
    sweepExpiredParkedDomains(true);
  } catch (err) {
    console.error("[Registry] Load error:", err.message);
  }
}

function saveRegistry() {
  if (saveRegistryTimer) return;
  saveRegistryTimer = setTimeout(() => {
    saveRegistryTimer = null;
    flushRegistryAsync();
  }, 1500);
  if (typeof saveRegistryTimer.unref === "function") saveRegistryTimer.unref();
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
    if (!bucket && rateBuckets.size >= MAX_RATE_BUCKETS) {
      const firstKey = rateBuckets.keys().next().value;
      if (firstKey !== undefined) rateBuckets.delete(firstKey);
    }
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
<title>Cubirium Admin</title>
<link rel="icon" type="image/png" href="${ADMIN_ICON_DATA_URI}">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600&family=Plus+Jakarta+Sans:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
  :root {
    color-scheme: dark;
    --bg: #0a0d14;
    --surface: #101522;
    --card: #151c2e;
    --input: #07090e;
    --border: rgba(255, 255, 255, 0.08);
    --border-hi: rgba(255, 255, 255, 0.16);
    --text: #f1f5f9;
    --muted: #94a3b8;
    --dim: #64748b;
    --indigo: #6366f1;
    --indigo-h: #4f46e5;
    --green: #10b981;
    --amber: #f59e0b;
    --red: #ef4444;
    --font: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    --mono: 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
  }

  * {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
    font-family: var(--font);
    -webkit-font-smoothing: antialiased;
    scrollbar-width: thin;
    scrollbar-color: rgba(255, 255, 255, 0.18) transparent;
  }
  *::-webkit-scrollbar { width: 5px; height: 5px; }
  *::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, 0.18); border-radius: 999px; }

  html, body {
    min-height: 100%;
    background: var(--bg);
    color: var(--text);
    font-size: 14px;
    line-height: 1.45;
  }

  .mono { font-family: var(--mono); font-variant-numeric: tabular-nums; }
  button { font: inherit; cursor: pointer; border: none; background: none; color: inherit; }
  button:disabled { opacity: 0.5; cursor: not-allowed; }

  .boot {
    position: fixed;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--bg);
  }
  .spinner {
    width: 22px;
    height: 22px;
    border-radius: 50%;
    border: 2.5px solid rgba(255, 255, 255, 0.12);
    border-top-color: var(--indigo);
    animation: spin 0.7s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }

  /* Login */
  .login-wrap {
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 24px;
  }
  .login-card {
    width: 100%;
    max-width: 340px;
    padding: 28px 24px;
    border-radius: 18px;
    background: var(--surface);
    border: 1px solid var(--border);
  }
  .login-head {
    display: flex;
    align-items: center;
    gap: 11px;
    margin-bottom: 20px;
  }
  .login-head img { width: 32px; height: 32px; border-radius: 9px; }
  .login-head h1 { font-size: 1.02rem; font-weight: 700; letter-spacing: -0.01em; }
  .login-err {
    display: none;
    margin-top: 10px;
    font-size: 0.79rem;
    color: #fca5a5;
  }
  .login-err.show { display: block; }

  /* Inputs & Buttons */
  .input, .select {
    height: 36px;
    padding: 0 12px;
    border-radius: 10px;
    background: var(--input);
    border: 1px solid var(--border);
    color: var(--text);
    font-size: 0.83rem;
    outline: none;
    transition: border-color 0.15s ease;
  }
  .input::placeholder { color: var(--dim); }
  .input:focus, .select:focus { border-color: rgba(99, 102, 241, 0.55); }

  .btn-primary {
    height: 38px;
    padding: 0 16px;
    border-radius: 999px;
    background: var(--indigo);
    color: #fff;
    font-size: 0.84rem;
    font-weight: 600;
    transition: background-color 0.15s ease;
  }
  .btn-primary:hover:not(:disabled) { background: var(--indigo-h); }

  .btn-ghost {
    height: 32px;
    padding: 0 12px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: rgba(255, 255, 255, 0.03);
    color: var(--muted);
    font-size: 0.79rem;
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transition: background-color 0.15s ease, color 0.15s ease;
  }
  .btn-ghost:hover:not(:disabled) {
    background: rgba(255, 255, 255, 0.08);
    color: var(--text);
  }
  .btn-ghost.icon-only { width: 32px; padding: 0; }
  .btn-ghost.is-spinning svg { animation: spin 0.7s linear infinite; }

  .btn-sm {
    height: 28px;
    padding: 0 11px;
    border-radius: 999px;
    font-size: 0.75rem;
    font-weight: 600;
    border: 1px solid var(--border);
    background: rgba(255, 255, 255, 0.04);
    color: var(--muted);
    white-space: nowrap;
    transition: background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease;
  }
  .btn-sm:hover { background: rgba(255, 255, 255, 0.09); color: var(--text); }
  .btn-sm.danger {
    background: rgba(239, 68, 68, 0.12);
    border-color: rgba(239, 68, 68, 0.28);
    color: #fca5a5;
  }
  .btn-sm.danger:hover { background: rgba(239, 68, 68, 0.24); color: #fff; }
  .btn-sm.confirm {
    background: var(--red);
    border-color: var(--red);
    color: #fff;
  }
  .btn-sm.ok {
    background: rgba(16, 185, 129, 0.12);
    border-color: rgba(16, 185, 129, 0.28);
    color: #6ee7b7;
  }
  .btn-sm.ok:hover { background: rgba(16, 185, 129, 0.22); color: #ecfdf5; }

  /* Main layout */
  .shell {
    max-width: 980px;
    margin: 0 auto;
    padding: 20px 18px 40px;
  }

  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 16px;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .brand img { width: 26px; height: 26px; border-radius: 7px; }
  .brand strong { font-size: 0.96rem; font-weight: 700; letter-spacing: -0.01em; }
  .online-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 2px 9px;
    border-radius: 999px;
    background: rgba(16, 185, 129, 0.1);
    color: #6ee7b7;
    font-size: 0.74rem;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
  }
  .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    flex-shrink: 0;
    background: var(--dim);
  }
  .dot.on { background: var(--green); }
  .dot.ban { background: var(--red); }
  .dot.park { background: var(--amber); }

  .top-actions { display: flex; align-items: center; gap: 8px; }

  /* Single main card */
  .panel {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 18px;
    overflow: hidden;
  }

  .toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 14px;
    border-bottom: 1px solid var(--border);
    flex-wrap: wrap;
  }

  .tabs {
    display: inline-flex;
    gap: 4px;
    padding: 3px;
    border-radius: 999px;
    background: var(--input);
    border: 1px solid var(--border);
  }
  .tab {
    height: 28px;
    padding: 0 13px;
    border-radius: 999px;
    font-size: 0.79rem;
    font-weight: 600;
    color: var(--muted);
    display: inline-flex;
    align-items: center;
    gap: 6px;
    transition: background-color 0.15s ease, color 0.15s ease;
  }
  .tab:hover { color: var(--text); }
  .tab.active { background: var(--card); color: var(--text); }
  .tab span {
    font-family: var(--mono);
    font-size: 0.71rem;
    color: var(--dim);
  }
  .tab.active span { color: var(--muted); }
  .tab.has-ban span { color: #fca5a5; }

  .search { width: 220px; height: 34px; border-radius: 999px; }

  .table-wrap { overflow-x: auto; max-height: calc(100vh - 230px); overflow-y: auto; }
  table { width: 100%; border-collapse: collapse; font-size: 0.82rem; }
  thead {
    position: sticky;
    top: 0;
    background: var(--surface);
    z-index: 1;
  }
  th {
    text-align: left;
    padding: 10px 16px;
    font-size: 0.69rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--dim);
    border-bottom: 1px solid var(--border);
    white-space: nowrap;
  }
  td {
    padding: 11px 16px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.045);
    white-space: nowrap;
  }
  tbody tr:hover { background: rgba(255, 255, 255, 0.025); }
  tbody tr:last-child td { border-bottom: none; }
  th.r, td.r { text-align: right; }

  .target-cell {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    cursor: pointer;
  }
  .target-cell:hover { color: #c7d2fe; }

  .tag {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 0.72rem;
    font-weight: 600;
    background: rgba(255, 255, 255, 0.05);
    color: var(--muted);
  }
  .tag.on { background: rgba(16, 185, 129, 0.12); color: #6ee7b7; }
  .tag.park { background: rgba(245, 158, 11, 0.12); color: #fcd34d; }
  .tag.ban { background: rgba(239, 68, 68, 0.14); color: #fca5a5; }

  .actions-inline { display: inline-flex; gap: 6px; }
  .warn { color: #fca5a5; font-weight: 600; }
  .dim { color: var(--dim); }
  .empty { padding: 38px 16px; text-align: center; color: var(--dim); }

  /* Compact single-line ban bar */
  .ban-bar {
    display: flex;
    gap: 8px;
    padding: 12px 14px;
    border-top: 1px solid var(--border);
    background: var(--input);
    flex-wrap: wrap;
    align-items: center;
  }
  .ban-bar .input-target { flex: 1; min-width: 170px; }
  .ban-bar .input-reason { flex: 1; min-width: 150px; }

  .toast {
    position: fixed;
    left: 50%;
    bottom: 20px;
    transform: translateX(-50%);
    padding: 8px 14px;
    border-radius: 999px;
    background: var(--card);
    border: 1px solid var(--border-hi);
    font-size: 0.8rem;
    font-weight: 500;
    color: var(--text);
    box-shadow: 0 12px 28px rgba(0, 0, 0, 0.5);
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.18s ease, transform 0.18s ease;
    z-index: 40;
  }
  .toast.show { opacity: 1; transform: translateX(-50%) translateY(-2px); }

  @media (max-width: 640px) {
    .search { width: 100%; }
    .ban-bar > * { width: 100%; }
  }
</style>
</head>
<body>
<div class="boot" id="bootView"><div class="spinner"></div></div>

<div class="login-wrap" id="loginView" style="display:none">
  <div class="login-card">
    <div class="login-head">
      <img src="${ADMIN_ICON_DATA_URI}" alt="Cubirium">
      <h1>Cubirium Admin</h1>
    </div>
    <form id="loginForm">
      <input class="input mono" type="password" id="tokenInput" placeholder="Jeton d&#39;administration" autocomplete="current-password" required style="width:100%;margin-bottom:10px">
      <button type="submit" class="btn-primary" id="btnLogin" style="width:100%">Se connecter</button>
      <div class="login-err" id="loginErr"></div>
    </form>
  </div>
</div>

<div class="shell" id="dashView" style="display:none">
  <header class="topbar">
    <div class="brand">
      <img src="${ADMIN_ICON_DATA_URI}" alt="Cubirium">
      <strong>Cubirium</strong>
      <span class="online-pill"><span class="dot on"></span><span id="onlineCount">0 en ligne</span></span>
    </div>
    <div class="top-actions">
      <button type="button" class="btn-ghost icon-only" id="btnRefresh" title="Actualiser" aria-label="Actualiser">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
          <polyline points="23 4 23 10 17 10"></polyline>
          <polyline points="1 20 1 14 7 14"></polyline>
          <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path>
        </svg>
      </button>
      <button type="button" class="btn-ghost" id="btnLogout">Déconnexion</button>
    </div>
  </header>

  <section class="panel">
    <div class="toolbar">
      <div class="tabs">
        <button type="button" class="tab active" data-tab="ips">IPs <span id="cIps">0</span></button>
        <button type="button" class="tab" data-tab="domains">Domaines <span id="cDoms">0</span></button>
        <button type="button" class="tab" data-tab="bans" id="tabBans">Bans <span id="cBans">0</span></button>
      </div>
      <input class="input search" type="search" id="searchBox" placeholder="Rechercher...">
    </div>

    <div class="table-wrap" id="panel-ips">
      <table>
        <thead><tr><th>IP</th><th>Connexions</th><th>Trafic</th><th>Blocages</th><th>Activité</th><th class="r">Action</th></tr></thead>
        <tbody id="tbodyIps"></tbody>
      </table>
    </div>

    <div class="table-wrap" id="panel-domains" style="display:none">
      <table>
        <thead><tr><th>Domaine</th><th>Statut</th><th>Activité</th><th>Expiration</th><th class="r">Action</th></tr></thead>
        <tbody id="tbodyDomains"></tbody>
      </table>
    </div>

    <div class="table-wrap" id="panel-bans" style="display:none">
      <table>
        <thead><tr><th>Cible</th><th>Motif</th><th>Date</th><th class="r">Action</th></tr></thead>
        <tbody id="tbodyBans"></tbody>
      </table>
    </div>

    <form class="ban-bar" id="manualBanForm">
      <select class="select" id="banType">
        <option value="ip">IP</option>
        <option value="domain">Domaine</option>
      </select>
      <input class="input mono input-target" type="text" id="banValue" placeholder="1.2.3.4" required>
      <input class="input input-reason" type="text" id="banReason" placeholder="Motif (optionnel)">
      <button type="submit" class="btn-sm danger" style="height:36px;padding:0 16px">Bannir</button>
    </form>
  </section>
</div>

<div class="toast" id="toast"></div>

<script>
let stateData = null;
let confirmKey = null;
let confirmTimer = null;
let toastTimer = null;
let autoTimer = null;

function fmtBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' o';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' Ko';
  if (n < 1073741824) return (n / 1048576).toFixed(2) + ' Mo';
  return (n / 1073741824).toFixed(2) + ' Go';
}
function fmtDate(iso) {
  if (!iso) return '-';
  try { return new Date(iso).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }); }
  catch (_) { return iso; }
}
function fmtDateDay(iso) {
  if (!iso) return '-';
  try { return new Date(iso).toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' }); }
  catch (_) { return iso; }
}
function esc(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function notify(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
}
function show(name) {
  document.getElementById('bootView').style.display = name === 'boot' ? 'flex' : 'none';
  document.getElementById('loginView').style.display = name === 'login' ? 'flex' : 'none';
  document.getElementById('dashView').style.display = name === 'dash' ? 'block' : 'none';
}

async function api(url, opts) {
  const res = await fetch(url, Object.assign({ headers: { 'Content-Type': 'application/json' } }, opts));
  if (res.status === 401) {
    try { sessionStorage.removeItem('cubirium_admin_tab'); } catch (_) {}
    show('login');
    if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
    return null;
  }
  const d = await res.json().catch(() => ({}));
  if (!res.ok) { notify(d.error || 'Erreur'); return null; }
  return d;
}

async function load(silent) {
  const btn = document.getElementById('btnRefresh');
  if (!silent && btn) btn.classList.add('is-spinning');
  try {
    const d = await api('/api/admin/overview');
    if (!d) return;
    stateData = d;
    show('dash');
    const bans = d.bannedIps.length + d.bannedDomains.length;
    document.getElementById('onlineCount').textContent = d.activeTunnelsCount + ' en ligne';
    document.getElementById('cIps').textContent = d.ips.length;
    document.getElementById('cDoms').textContent = d.domains.length;
    document.getElementById('cBans').textContent = bans;
    document.getElementById('tabBans').classList.toggle('has-ban', bans > 0);
    render();
    if (!autoTimer) autoTimer = setInterval(() => load(true), 15000);
  } finally {
    if (btn) setTimeout(() => btn.classList.remove('is-spinning'), 200);
  }
}

function render() {
  if (!stateData) return;
  const q = (document.getElementById('searchBox').value || '').trim().toLowerCase();

  const ips = stateData.ips.filter(r => !q || r.ip.toLowerCase().includes(q));
  document.getElementById('tbodyIps').innerHTML = ips.map(r => {
    const dotCls = r.banned ? 'ban' : (r.activeTunnel ? 'on' : '');
    const btn = r.banned
      ? '<button type="button" class="btn-sm ok" data-act="unban-ip" data-val="' + esc(r.ip) + '">Débannir</button>'
      : '<button type="button" class="btn-sm danger" data-act="ban-ip" data-val="' + esc(r.ip) + '">Bannir</button>';
    return '<tr>' +
      '<td><span class="target-cell mono" data-copy="' + esc(r.ip) + '" title="Copier"><span class="dot ' + dotCls + '"></span>' + esc(r.ip) + '</span></td>' +
      '<td class="mono">' + (r.connections || 0) + '</td>' +
      '<td class="mono">' + fmtBytes(r.bytesTransferred) + '</td>' +
      '<td class="mono' + (r.rateLimitHits > 0 ? ' warn' : ' dim') + '">' + (r.rateLimitHits || 0) + '</td>' +
      '<td class="mono dim">' + esc(fmtDate(r.lastSeenAt)) + '</td>' +
      '<td class="r">' + btn + '</td>' +
      '</tr>';
  }).join('') || '<tr><td colspan="6" class="empty">Aucune IP</td></tr>';

  const doms = stateData.domains.filter(d => !q || (d.subdomain + '.cubirium.fr').toLowerCase().includes(q));
  document.getElementById('tbodyDomains').innerHTML = doms.map(d => {
    const full = d.subdomain + '.cubirium.fr';
    const st = d.banned ? '<span class="tag ban">Banni</span>'
      : (d.online ? '<span class="tag on">En ligne</span>'
      : (d.parkedUntil ? '<span class="tag park">Conservé</span>'
      : '<span class="tag">Hors ligne</span>'));
    const banBtn = d.banned
      ? '<button type="button" class="btn-sm ok" data-act="unban-dom" data-val="' + esc(d.subdomain) + '">Débannir</button>'
      : '<button type="button" class="btn-sm danger" data-act="ban-dom" data-val="' + esc(d.subdomain) + '">Bannir</button>';
    const isConf = confirmKey === d.subdomain;
    const relBtn = '<button type="button" class="btn-sm' + (isConf ? ' confirm' : '') + '" data-act="del-dom" data-val="' + esc(d.subdomain) + '">' + (isConf ? 'Confirmer ?' : 'Libérer') + '</button>';
    return '<tr>' +
      '<td><span class="target-cell mono" data-copy="' + esc(full) + '" title="Copier">' + esc(full) + '</span></td>' +
      '<td>' + st + '</td>' +
      '<td class="mono dim">' + esc(fmtDate(d.lastSeenAt)) + '</td>' +
      '<td class="mono dim">' + (d.parkedUntil ? esc(fmtDateDay(d.parkedUntil)) : '-') + '</td>' +
      '<td class="r"><span class="actions-inline">' + banBtn + relBtn + '</span></td>' +
      '</tr>';
  }).join('') || '<tr><td colspan="5" class="empty">Aucun domaine</td></tr>';

  const bans = stateData.bannedIps.map(b => ({ t: 'IP', v: b.target, raw: b.target, r: b.reason, d: b.createdAt, act: 'unban-ip' }))
    .concat(stateData.bannedDomains.map(b => ({ t: 'Domaine', v: b.target + '.cubirium.fr', raw: b.target, r: b.reason, d: b.createdAt, act: 'unban-dom' })))
    .filter(b => !q || b.v.toLowerCase().includes(q) || String(b.r || '').toLowerCase().includes(q));
  document.getElementById('tbodyBans').innerHTML = bans.map(b =>
    '<tr>' +
    '<td><span class="tag ban">' + esc(b.t) + '</span> <span class="mono" style="margin-left:6px">' + esc(b.v) + '</span></td>' +
    '<td class="dim">' + esc(b.r || '-') + '</td>' +
    '<td class="mono dim">' + esc(fmtDate(b.d)) + '</td>' +
    '<td class="r"><button type="button" class="btn-sm ok" data-act="' + b.act + '" data-val="' + esc(b.raw) + '">Retirer</button></td>' +
    '</tr>'
  ).join('') || '<tr><td colspan="4" class="empty">Aucun ban actif</td></tr>';
}

document.addEventListener('click', async (e) => {
  const tab = e.target.closest('.tab');
  if (tab) {
    const id = tab.dataset.tab;
    document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t === tab));
    ['ips', 'domains', 'bans'].forEach(k => {
      document.getElementById('panel-' + k).style.display = k === id ? 'block' : 'none';
    });
    return;
  }

  const copy = e.target.closest('[data-copy]');
  if (copy) {
    try { await navigator.clipboard.writeText(copy.dataset.copy); notify('Copié'); } catch (_) {}
    return;
  }

  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const act = btn.dataset.act, val = btn.dataset.val;
  if (act === 'del-dom') {
    if (confirmKey !== val) {
      confirmKey = val;
      if (confirmTimer) clearTimeout(confirmTimer);
      confirmTimer = setTimeout(() => { confirmKey = null; render(); }, 4000);
      render();
      return;
    }
    confirmKey = null;
    if (confirmTimer) { clearTimeout(confirmTimer); confirmTimer = null; }
    if (await api('/api/admin/release-domain', { method: 'POST', body: JSON.stringify({ subdomain: val }) })) {
      notify('Domaine libéré');
    }
  } else if (act === 'ban-ip') {
    if (await api('/api/admin/ban-ip', { method: 'POST', body: JSON.stringify({ ip: val, reason: 'Blocage manuel' }) })) notify('IP bannie');
  } else if (act === 'unban-ip') {
    if (await api('/api/admin/unban-ip', { method: 'POST', body: JSON.stringify({ ip: val }) })) notify('IP débannie');
  } else if (act === 'ban-dom') {
    if (await api('/api/admin/ban-domain', { method: 'POST', body: JSON.stringify({ subdomain: val, reason: 'Blocage manuel' }) })) notify('Domaine banni');
  } else if (act === 'unban-dom') {
    if (await api('/api/admin/unban-domain', { method: 'POST', body: JSON.stringify({ subdomain: val }) })) notify('Domaine débanni');
  }
  load(true);
});

document.getElementById('banType').addEventListener('change', (e) => {
  document.getElementById('banValue').placeholder = e.target.value === 'ip' ? '1.2.3.4' : 'mon-serveur';
});

document.getElementById('manualBanForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const t = document.getElementById('banType').value;
  const v = document.getElementById('banValue').value.trim();
  const r = document.getElementById('banReason').value.trim();
  if (!v) return;
  const ok = t === 'ip'
    ? await api('/api/admin/ban-ip', { method: 'POST', body: JSON.stringify({ ip: v, reason: r || 'Blocage manuel' }) })
    : await api('/api/admin/ban-domain', { method: 'POST', body: JSON.stringify({ subdomain: v, reason: r || 'Blocage manuel' }) });
  if (ok) {
    document.getElementById('banValue').value = '';
    document.getElementById('banReason').value = '';
    notify(t === 'ip' ? 'IP bannie' : 'Domaine banni');
    load(true);
  }
});

document.getElementById('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const tok = document.getElementById('tokenInput').value.trim();
  const err = document.getElementById('loginErr');
  const res = await fetch('/api/admin/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: tok })
  });
  if (!res.ok) {
    const d = await res.json().catch(() => ({}));
    err.textContent = d.error || 'Jeton invalide';
    err.classList.add('show');
    return;
  }
  err.classList.remove('show');
  document.getElementById('tokenInput').value = '';
  try { sessionStorage.setItem('cubirium_admin_tab', '1'); } catch (_) {}
  load(false);
});

document.getElementById('searchBox').addEventListener('input', render);
document.getElementById('btnRefresh').addEventListener('click', () => load(false));
document.getElementById('btnLogout').addEventListener('click', async () => {
  if (autoTimer) { clearInterval(autoTimer); autoTimer = null; }
  try { sessionStorage.removeItem('cubirium_admin_tab'); } catch (_) {}
  await fetch('/api/admin/logout', { method: 'POST' });
  stateData = null;
  show('login');
});

window.addEventListener('pagehide', (ev) => {
  if (ev.persisted) return;
  try {
    if (sessionStorage.getItem('cubirium_admin_tab') === '1' && navigator.sendBeacon) {
      navigator.sendBeacon('/api/admin/tab-leave');
    }
  } catch (_) {}
});

(async function bootAdminSession() {
  let hasTabSession = false;
  try { hasTabSession = sessionStorage.getItem('cubirium_admin_tab') === '1'; } catch (_) {}
  if (!hasTabSession) {
    await fetch('/api/admin/logout', { method: 'POST' }).catch(() => {});
    show('login');
    return;
  }
  load(false);
})();
</script>
</body>
</html>`;
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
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
  try {
  const url = safeParseUrl(req.url);
  if (!url) {
    return sendJson(res, 400, { error: "URL invalide." });
  }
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
    if (!isAllowedAdminOrigin(req)) {
      return sendJson(res, 403, { error: "Origine non autorisée." });
    }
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
      { "Set-Cookie": `${ADMIN_COOKIE_NAME}=${encodeURIComponent(sessTok)}; HttpOnly; SameSite=Strict;${isHttpsRequest(req) ? " Secure;" : ""} Path=/` }
    );
  }

  if (pathname === "/api/admin/tab-leave" && req.method === "POST") {
    if (!isAllowedAdminOrigin(req)) {
      return sendJson(res, 403, { error: "Origine non autorisée." });
    }
    const cookies = parseCookies(req);
    const sess = cookies[ADMIN_COOKIE_NAME];
    if (sess && ADMIN_SESSIONS.has(sess)) {
      cancelAdminLeaveTimer(sess);
      const t = setTimeout(() => {
        ADMIN_LEAVE_TIMERS.delete(sess);
        ADMIN_SESSIONS.delete(sess);
      }, ADMIN_TAB_LEAVE_GRACE_MS);
      if (typeof t.unref === "function") t.unref();
      ADMIN_LEAVE_TIMERS.set(sess, t);
    }
    return sendJson(res, 200, { ok: true });
  }

  if (pathname === "/api/admin/logout" && req.method === "POST") {
    if (!isAllowedAdminOrigin(req)) {
      return sendJson(res, 403, { error: "Origine non autorisée." });
    }
    const cookies = parseCookies(req);
    if (cookies[ADMIN_COOKIE_NAME]) deleteAdminSession(cookies[ADMIN_COOKIE_NAME]);
    return sendJson(
      res,
      200,
      { success: true },
      { "Set-Cookie": `${ADMIN_COOKIE_NAME}=; HttpOnly; SameSite=Strict;${isHttpsRequest(req) ? " Secure;" : ""} Path=/; Max-Age=0` }
    );
  }

  if (pathname.startsWith("/api/admin/")) {
    if (req.method !== "GET" && req.method !== "HEAD" && !isAllowedAdminOrigin(req)) {
      return sendJson(res, 403, { error: "Origine non autorisée." });
    }
    if (!isAdminAuthorized(req)) {
      return sendJson(res, 401, { error: "Non autorisé." });
    }
    if (pathname === "/api/admin/overview" && req.method === "GET") {
      sweepExpiredParkedDomains(true);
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
      if (!isSafeBannableIp(targetIp)) {
        return sendJson(res, 400, { error: "IP invalide ou protégée." });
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
      if (!targetIp || FORBIDDEN_KEYS.has(targetIp)) {
        return sendJson(res, 400, { error: "IP invalide." });
      }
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
    if (!checkRateLimit(ip, "health", 60)) {
      return sendJson(res, 429, { error: "Trop de requêtes." });
    }
    sweepExpiredParkedDomains(false);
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

    const prevEntry = currentSub ? registry.bySubdomain[currentSub] : null;
    const prevPublicInfo = prevEntry ? prevEntry.publicInfo : undefined;
    const prevCreatedAt = prevEntry ? prevEntry.createdAt : nowIso;
    if (currentSub && prevEntry) {
      const oldTunnel = activeTunnels.get(currentSub);
      if (oldTunnel) closeTunnel(oldTunnel, "subdomain renamed");
      delete registry.bySubdomain[currentSub];
    }
    registry.bySubdomain[targetSub] = {
      clientId,
      ownerTokenHash: hashToken(ownerToken),
      createdAt: currentSub ? (existingTarget ? existingTarget.createdAt : prevCreatedAt) : nowIso,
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
      if (!SUBDOMAIN_RE.test(sub) || RESERVED_SUBDOMAINS.has(sub)) {
        if (!checkRateLimit(ip, "web404", 8)) return sendHtml(res, 429, buildRateLimitPage());
        return sendHtml(res, 404, buildNotFoundPage(sub));
      }
      if (isDomainBanned(sub)) {
        return sendHtml(res, 403, buildSuspendedPage(sub));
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
  } catch (err) {
    console.error("[HTTP] Handler error:", err && err.message ? err.message : err);
    if (!res.headersSent) {
      try { sendJson(res, 500, { error: "Erreur interne." }); } catch (_) {}
    } else {
      try { res.destroy(); } catch (_) {}
    }
  }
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

  const url = safeParseUrl(req.url);
  if (!url) {
    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
    socket.destroy();
    return;
  }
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
            recordIpBytes(playerIp, rxBuf.length);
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
          const closeBoth = () => {
            try { if (!socket.destroyed) socket.destroy(); } catch (_) {}
            try { if (!playerSocket.destroyed) playerSocket.destroy(); } catch (_) {}
          };
          playerSocket.on("error", closeBoth);
          playerSocket.on("close", closeBoth);
          socket.on("error", closeBoth);
          socket.on("close", closeBoth);
          return;
        }

        if (msg.Hello !== undefined) {
          recordIpConnection(ip);
          const sub = normalizeSubdomain(msg.subdomain);
          const clientId = String(msg.clientId || "").trim();
          const ownerToken = String(msg.ownerToken || "").trim();
          if (!SUBDOMAIN_RE.test(sub) || RESERVED_SUBDOMAINS.has(sub)) {
            sendFrame(socket, { Error: "Sous-domaine invalide." });
            socket.end();
            return;
          }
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
  if (!checkRateLimit(playerIp, "mc_tcp", 60) || pendingConns.size >= MAX_PENDING_CONNS) {
    try { playerSocket.destroy(); } catch (_) {}
    return;
  }
  recordIpConnection(playerIp);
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
    if (sub && (!SUBDOMAIN_RE.test(sub) || RESERVED_SUBDOMAINS.has(sub))) {
      playerSocket.destroy();
      return;
    }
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
const bannedUdpLogAt = new Map();
let globalUdpWindowStart = 0;
let globalUdpCount = 0;
const udpServer = dgram.createSocket("udp4");
udpServer.on("message", (msg, rinfo) => {
  if (!activeBedrockTunnel || activeBedrockTunnel.socket.destroyed) return;
  const now = Date.now();
  if (now - globalUdpWindowStart > 1000) {
    globalUdpWindowStart = now;
    globalUdpCount = 0;
  }
  if (++globalUdpCount > 4000) return;

  const senderIp = normalizeIp(rinfo.address);
  if (isIpBanned(senderIp)) {
    const last = bannedUdpLogAt.get(senderIp) || 0;
    if (now - last > 10000) {
      if (bannedUdpLogAt.size >= 2000) {
        const firstKey = bannedUdpLogAt.keys().next().value;
        if (firstKey !== undefined) bannedUdpLogAt.delete(firstKey);
      }
      bannedUdpLogAt.set(senderIp, now);
      recordIpRateLimit(senderIp);
    }
    return;
  }
  let ub = udpRateBuckets.get(senderIp);
  if (!ub || now - ub.start > 1000) {
    if (!ub && udpRateBuckets.size >= 10000) {
      const firstKey = udpRateBuckets.keys().next().value;
      if (firstKey !== undefined) udpRateBuckets.delete(firstKey);
    }
    ub = { start: now, count: 0 };
    udpRateBuckets.set(senderIp, ub);
  }
  if (++ub.count > 600) {
    if (ub.count === 601) recordIpRateLimit(senderIp);
    return;
  }
  if (msg.length > 2048) return;
  const peerKey = `${rinfo.address}:${rinfo.port}`;
  if (!recentUdpPeers.has(peerKey) && recentUdpPeers.size >= MAX_UDP_PEERS) return;
  recentUdpPeers.set(peerKey, now);
  recordIpBytes(senderIp, msg.length);
  sendFrame(activeBedrockTunnel.socket, {
    UdpIn: {
      peer: peerKey,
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
httpServer.on("error", (err) => {
  console.error("[HTTP] Server error:", err.message);
});
mcTcpServer.on("error", (err) => {
  console.error("[TCP] Server error:", err.message);
});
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
