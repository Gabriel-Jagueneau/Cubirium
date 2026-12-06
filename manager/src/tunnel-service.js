const net = require('net');
const http = require('http');
const dgram = require('dgram');
const path = require('path');
const fs = require('fs');
const os = require('os');
const configService = require('./config-service');

const CUBIRIUM_DOMAIN = 'cubirium.fr';
const DEFAULT_CUBIRIUM_HOST = '141.253.126.241';
const DEFAULT_CUBIRIUM_PORT = 80;

class TunnelService {
  constructor() {
    this.status = 'STOPPED'; // 'STOPPED', 'STARTING', 'RUNNING', 'RECONNECTING', 'ERROR'
    this.publicAddress = null;
    this.activePort = null;
    this.preferredPort = null;
    this.tunnelProvider = 'cubirium';
    this.tunnelAuthToken = '';
    this.relayHost = DEFAULT_CUBIRIUM_HOST;
    this.relayControlPort = DEFAULT_CUBIRIUM_PORT;
    this.customDomainPrefix = '';
    this.domainClaimed = false;
    this.tunnelClientId = '';
    this.tunnelOwnerToken = '';
    this.publicWorldInfo = null;
    this.bedrockActive = false;
    this.bedrockPort = null;
    this.localBedrockPort = 19132;
    this.udpPeers = new Map(); // peer -> { socket, lastSeen }
    this.udpCleanupTimer = null;

    this.controlSocket = null;
    this.localPort = 25565;
    this.activeSockets = new Set();
    this.retryTimer = null;
    this.retryAttempts = 0;
    this.watchdogTimer = null;
    this.connectTimeoutTimer = null;
    this.lastActivityTime = Date.now();
    this.shouldRun = false;
    this.lastLogs = [];
    this.onStatusChange = null;

    const homeDir = process.env.HOME || os.homedir();
    const isWin = process.platform === 'win32';
    const isBundled = __dirname.includes('.app/Contents') || process.env.APP_BUNDLED === 'true';
    const appSupportDir = isWin
      ? path.join(process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'), 'Cubirium')
      : path.join(homeDir, 'Library/Application Support/Cubirium');
    const legacySupportDir = isWin
      ? path.join(process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming'), 'MinecraftServerManager')
      : path.join(homeDir, 'Library/Application Support/MinecraftServerManager');
    const baseDir = isBundled
      ? (fs.existsSync(appSupportDir) ? appSupportDir : (fs.existsSync(legacySupportDir) ? legacySupportDir : appSupportDir))
      : path.resolve(__dirname, '..');
    this.logPath = path.join(baseDir, 'logs/tunnel.log');
    this.cachePath = path.join(baseDir, 'logs/tunnel-address.json');

    this.reloadConfig();

    const cached = this.loadCachedAddress();
    if (this.tunnelProvider === 'cubirium') {
      if (this.customDomainPrefix) {
        this.publicAddress = `${this.customDomainPrefix}.${CUBIRIUM_DOMAIN}`;
      }
    } else if (cached) {
      this.publicAddress = cached;
      const parts = cached.split(':');
      if (parts.length === 2) {
        const p = parseInt(parts[1], 10);
        if (p > 0) this.preferredPort = p;
      }
    }
  }

  reloadConfig() {
    try {
      const cfg = configService.getSettings();
      if (cfg) {
        this.tunnelProvider = cfg.tunnelProvider || 'cubirium';
        this.relayHost = (cfg.tunnelRelayHost || DEFAULT_CUBIRIUM_HOST).trim();
        this.relayControlPort = parseInt(cfg.tunnelRelayPort, 10) || DEFAULT_CUBIRIUM_PORT;
        this.tunnelAuthToken = cfg.tunnelAuthToken !== undefined ? String(cfg.tunnelAuthToken).trim() : '';
        this.customDomainPrefix = (cfg.customDomainPrefix || '').trim().toLowerCase();
        this.domainClaimed = Boolean(cfg.domainClaimed && this.customDomainPrefix);
        this.tunnelClientId = cfg.tunnelClientId || '';
        this.tunnelOwnerToken = cfg.tunnelOwnerToken || '';
      }
    } catch (_) {}
  }

  log(msg) {
    const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const line = `[${timestamp}] [Tunnel] ${msg}`;
    this.lastLogs.push(line);
    if (this.lastLogs.length > 50) this.lastLogs.shift();

    try {
      const logDir = path.dirname(this.logPath);
      if (!fs.existsSync(logDir)) fs.mkdirSync(logDir, { recursive: true });
      fs.appendFileSync(this.logPath, line + '\n', 'utf8');
    } catch (_) {}
  }

  loadCachedAddress() {
    try {
      if (fs.existsSync(this.cachePath)) {
        const data = JSON.parse(fs.readFileSync(this.cachePath, 'utf8'));
        if (data && data.address) return data.address;
      }
    } catch (_) {}
    return null;
  }

  saveCachedAddress(address) {
    if (!address) return;
    try {
      const dir = path.dirname(this.cachePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(this.cachePath, JSON.stringify({ address, updatedAt: new Date().toISOString() }), 'utf8');
    } catch (_) {}
  }

  clearCachedAddress() {
    this.publicAddress = null;
    try {
      if (fs.existsSync(this.cachePath)) fs.unlinkSync(this.cachePath);
    } catch (_) {}
  }

  // ============================================================================
  // Cubirium Registry API Client (check / generate / claim)
  // ============================================================================
  _relayApiRequest(method, apiPath, bodyObj = null) {
    this.reloadConfig();
    const host = this.tunnelProvider === 'cubirium' ? (this.relayHost || DEFAULT_CUBIRIUM_HOST) : DEFAULT_CUBIRIUM_HOST;
    const port = this.tunnelProvider === 'cubirium' ? (this.relayControlPort || DEFAULT_CUBIRIUM_PORT) : DEFAULT_CUBIRIUM_PORT;

    return new Promise((resolve, reject) => {
      const payload = bodyObj ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
      const headers = {
        Host: host,
        Accept: 'application/json'
      };
      if (payload) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = payload.length;
      }

      const req = http.request({
        hostname: host,
        port,
        path: apiPath,
        method,
        headers,
        timeout: 8000
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = {};
          try { json = text ? JSON.parse(text) : {}; } catch (_) {}
          resolve({ status: res.statusCode || 500, data: json });
        });
      });

      req.on('timeout', () => {
        req.destroy(new Error('Délai dépassé lors de la connexion au registre Cubirium.'));
      });
      req.on('error', (err) => reject(err));
      if (payload) req.write(payload);
      req.end();
    });
  }

  async checkSubdomain(subdomain) {
    this.reloadConfig();
    const q = encodeURIComponent(String(subdomain || '').trim().toLowerCase());
    const cid = encodeURIComponent(this.tunnelClientId || '');
    const res = await this._relayApiRequest('GET', `/api/cubirium/check?subdomain=${q}&clientId=${cid}`);
    if (res.status >= 400) {
      throw new Error(res.data.error || 'Erreur lors de la vérification de l\'adresse.');
    }
    return res.data;
  }

  async generateSubdomain() {
    const res = await this._relayApiRequest('GET', '/api/cubirium/generate');
    if (res.status >= 400) {
      throw new Error(res.data.error || 'Impossible de générer une adresse unique.');
    }
    return res.data;
  }

  async claimSubdomain(subdomain, options = {}) {
    this.reloadConfig();
    const res = await this._relayApiRequest('POST', '/api/cubirium/claim', {
      subdomain: String(subdomain || '').trim().toLowerCase(),
      clientId: this.tunnelClientId,
      ownerToken: this.tunnelOwnerToken,
      autoGenerate: Boolean(options.autoGenerate)
    });

    if (res.status >= 400 || !res.data || !res.data.success) {
      const err = new Error((res.data && res.data.error) || 'Impossible de réserver cette adresse.');
      err.statusCode = res.status || 400;
      throw err;
    }

    const claimedSub = res.data.subdomain;
    const fullDomain = res.data.fullDomain || `${claimedSub}.${CUBIRIUM_DOMAIN}`;
    const prevSub = this.customDomainPrefix;

    configService.saveSettings({
      customDomainPrefix: claimedSub,
      domainClaimed: true,
      tunnelProvider: 'cubirium',
      tunnelRelayHost: this.relayHost || DEFAULT_CUBIRIUM_HOST,
      tunnelRelayPort: this.relayControlPort || DEFAULT_CUBIRIUM_PORT
    });
    this.reloadConfig();

    if (this.status === 'RUNNING' && prevSub && prevSub !== claimedSub) {
      this.log(`Adresse modifiée (${prevSub}.${CUBIRIUM_DOMAIN} -> ${fullDomain}). Reconnexion du tunnel...`);
      this.restart(false).catch(() => {});
    } else if (this.status === 'RUNNING') {
      this.publicAddress = fullDomain;
      this.saveCachedAddress(fullDomain);
      this.emitChange();
    }

    return {
      success: true,
      subdomain: claimedSub,
      fullDomain,
      unchanged: Boolean(res.data.unchanged)
    };
  }

  async ensureRegisteredSubdomain() {
    this.reloadConfig();
    if (this.customDomainPrefix && this.domainClaimed) {
      return this.customDomainPrefix;
    }
    const result = await this.claimSubdomain(this.customDomainPrefix || '', { autoGenerate: true });
    return result.subdomain;
  }

  getState() {
    const resolvedAddress = this.publicAddress ||
      ((this.tunnelProvider === 'cubirium' && this.customDomainPrefix)
        ? `${this.customDomainPrefix}.${CUBIRIUM_DOMAIN}`
        : null);
    return {
      status: this.status,
      publicAddress: resolvedAddress,
      activePort: this.activePort,
      relay: this.relayHost,
      provider: this.tunnelProvider,
      subdomain: this.customDomainPrefix || null,
      domainClaimed: this.domainClaimed,
      bedrockActive: this.bedrockActive,
      bedrockPort: this.bedrockPort,
      connectionsCount: this.activeSockets.size,
      retryAttempts: this.retryAttempts,
      lastLogs: this.lastLogs.slice(-20)
    };
  }

  emitChange() {
    if (typeof this.onStatusChange === 'function') {
      try {
        this.onStatusChange(this.getState());
      } catch (_) {}
    }
  }

  /**
   * Démarre le tunnel public vers le port Minecraft local
   */
  setPublicWorldInfo(info) {
    if (!info || typeof info !== 'object') return;
    const clean = (val, maxLen) => String(val || '').replace(/[\x00-\x1f\x7f<>]/g, '').trim().slice(0, maxLen);
    const maxP = parseInt(info.maxPlayers, 10);
    this.publicWorldInfo = {
      worldName: clean(info.worldName, 48),
      mcVersion: clean(info.mcVersion, 24),
      loader: clean(info.loader, 20),
      gameMode: clean(info.gameMode, 16),
      maxPlayers: Number.isFinite(maxP) && maxP > 0 && maxP <= 100 ? maxP : 20
    };
  }

  async start(localPort, worldInfo = null) {
    if (localPort) {
      this.localPort = parseInt(localPort, 10) || this.localPort || 25565;
    }
    if (worldInfo) {
      this.setPublicWorldInfo(worldInfo);
    }
    this.reloadConfig();
    this.shouldRun = true;

    if (this.status === 'RUNNING' && this.controlSocket && !this.controlSocket.destroyed) {
      this.log(`Tunnel déjà actif sur ${this.publicAddress}`);
      return this.getState();
    }

    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }

    if (this.tunnelProvider === 'cubirium') {
      try {
        await this.ensureRegisteredSubdomain();
      } catch (err) {
        this.log(`Impossible de vérifier l'adresse unique : ${err.message}`);
        if (this.shouldRun) {
          this.scheduleReconnect();
        } else {
          this.status = 'ERROR';
          this.emitChange();
        }
        return this.getState();
      }
    }

    return this._connect();
  }

  _openUpgradeSocket(host, port, onUpgraded, onError) {
    const sock = net.connect({ host, port });
    sock.setNoDelay(true);
    let headerBuf = Buffer.alloc(0);
    let upgraded = false;

    const onData = (chunk) => {
      if (upgraded) return;
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const sepIdx = headerBuf.indexOf('\r\n\r\n');
      if (sepIdx === -1) {
        if (headerBuf.length > 8192) {
          sock.destroy(new Error('Invalid HTTP upgrade response'));
        }
        return;
      }
      const headStr = headerBuf.slice(0, sepIdx).toString('utf8');
      const rest = headerBuf.slice(sepIdx + 4);
      if (!headStr.startsWith('HTTP/1.1 101')) {
        sock.destroy(new Error(`Upgrade refusé par le relais (${headStr.split('\r\n')[0]})`));
        return;
      }
      upgraded = true;
      sock.removeListener('data', onData);
      // Mettre en pause immédiatement après le 101 pour ne perdre aucun octet avant le pipe/handler
      sock.pause();
      onUpgraded(sock, rest);
    };

    sock.on('connect', () => {
      sock.write(
        'GET /_cubirium_tunnel HTTP/1.1\r\n' +
        `Host: ${host}\r\n` +
        'Upgrade: cubirium-tunnel\r\n' +
        'Connection: Upgrade\r\n' +
        '\r\n'
      );
    });
    sock.on('data', onData);
    sock.on('error', (err) => {
      if (!upgraded && typeof onError === 'function') onError(err);
    });
    return sock;
  }

  _connect() {
    if (!this.shouldRun) {
      return Promise.resolve(this.getState());
    }

    if (this.connectTimeoutTimer) {
      clearTimeout(this.connectTimeoutTimer);
      this.connectTimeoutTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }

    if (this.controlSocket) {
      try {
        this.controlSocket.removeAllListeners();
        this.controlSocket.destroy();
      } catch (_) {}
      this.controlSocket = null;
    }

    this.status = this.retryAttempts > 0 ? 'RECONNECTING' : 'STARTING';
    this.emitChange();

    const isCubirium = this.tunnelProvider === 'cubirium';
    if (isCubirium) {
      this.log(`Connexion au relais Cubirium pour ${this.customDomainPrefix}.${CUBIRIUM_DOMAIN} (port local ${this.localPort})...`);
    } else {
      const targetPort = this.preferredPort || 0;
      const portDesc = targetPort > 0 ? ` (demande port ${targetPort})` : '';
      this.log(`Connexion au relais ${this.relayHost}:${this.relayControlPort} pour le port local ${this.localPort}${portDesc}...`);
    }

    return new Promise((resolve) => {
      let settled = false;
      const finish = (state) => {
        if (!settled) {
          settled = true;
          if (this.connectTimeoutTimer) {
            clearTimeout(this.connectTimeoutTimer);
            this.connectTimeoutTimer = null;
          }
          resolve(state);
        }
      };

      const attachControlHandlers = (control, initialRest = Buffer.alloc(0)) => {
        if (this.connectTimeoutTimer) {
          clearTimeout(this.connectTimeoutTimer);
          this.connectTimeoutTimer = null;
        }
        control.setTimeout(0);
        control.setKeepAlive(true, 10000);
        this.lastActivityTime = Date.now();
        this.log('Liaison de contrôle établie.');

        try {
          if (isCubirium) {
            control.write(JSON.stringify({
              Hello: 0,
              subdomain: this.customDomainPrefix,
              clientId: this.tunnelClientId,
              ownerToken: this.tunnelOwnerToken,
              bedrock: true,
              worldInfo: this.publicWorldInfo || undefined
            }) + '\0');
          } else {
            const helloPayload = { Hello: this.preferredPort || 0 };
            if (this.tunnelAuthToken) {
              helloPayload.auth = this.tunnelAuthToken;
              helloPayload.token = this.tunnelAuthToken;
            }
            control.write(JSON.stringify(helloPayload) + '\0');
          }
        } catch (err) {
          this.log(`Échec d'envoi du message Hello : ${err.message}`);
          finish(this.getState());
          return;
        }

        let rxBuffer = '';
        const processChunk = (chunk) => {
          this.lastActivityTime = Date.now();
          rxBuffer += chunk.toString('utf8');
          const frames = rxBuffer.split('\0');
          rxBuffer = frames.pop();

          for (const frame of frames) {
            const trimmed = frame.trim();
            if (!trimmed) continue;
            try {
              const msg = JSON.parse(trimmed);
              this.handleServerMessage(msg, control, finish);
            } catch (_) {
              this.log(`Message serveur invalide : ${trimmed.slice(0, 120)}`);
            }
          }
        };

        control.on('data', processChunk);
        control.resume();
        if (initialRest && initialRest.length > 0) {
          processChunk(initialRest);
        }
      };

      try {
        let control;
        if (isCubirium) {
          control = this._openUpgradeSocket(
            this.relayHost,
            this.relayControlPort,
            (sock, rest) => attachControlHandlers(sock, rest),
            (err) => {
              this.log(`Erreur de connexion au relais Cubirium : ${err.message}`);
              finish(this.getState());
            }
          );
        } else {
          control = net.connect({
            host: this.relayHost,
            port: this.relayControlPort
          });
          control.setNoDelay(true);
          control.on('connect', () => attachControlHandlers(control));
        }

        this.controlSocket = control;

        this.connectTimeoutTimer = setTimeout(() => {
          this.log('Délai d\'attente de connexion dépassé (10s)');
          try { control.destroy(new Error('Connection timeout')); } catch (_) {}
        }, 10000);

        control.on('error', (err) => {
          this.log(`Erreur du socket de contrôle : ${err.message}`);
          finish(this.getState());
        });

        control.on('close', (hadError) => {
          this.log(`Connexion de contrôle fermée${hadError ? ' avec erreur' : ''}`);
          this.cleanupSockets();
          this.cleanupUdpPeers();
          if (this.watchdogTimer) {
            clearInterval(this.watchdogTimer);
            this.watchdogTimer = null;
          }
          if (this.connectTimeoutTimer) {
            clearTimeout(this.connectTimeoutTimer);
            this.connectTimeoutTimer = null;
          }

          if (this.shouldRun) {
            this.scheduleReconnect();
          } else {
            this.status = 'STOPPED';
            this.bedrockActive = false;
            this.bedrockPort = null;
            this.emitChange();
          }
          finish(this.getState());
        });
      } catch (err) {
        this.log(`Exception lors de la connexion : ${err.message}`);
        if (this.shouldRun) {
          this.scheduleReconnect();
        } else {
          this.status = 'ERROR';
          this.emitChange();
        }
        finish(this.getState());
      }
    });
  }

  handleServerMessage(msg, control, onReady) {
    if (typeof msg === 'string') {
      if (msg === 'Heartbeat' || msg === 'pong') {
        this.lastActivityTime = Date.now();
        return;
      }
      if (msg === 'ping') {
        this.lastActivityTime = Date.now();
        try { control.write(JSON.stringify('pong') + '\0'); } catch (_) {}
        return;
      }
    }

    if (msg && typeof msg === 'object') {
      if (msg.Heartbeat !== undefined || msg.pong) {
        this.lastActivityTime = Date.now();
        return;
      }

      if (msg.ping) {
        this.lastActivityTime = Date.now();
        try { control.write(JSON.stringify({ pong: true }) + '\0'); } catch (_) {}
        return;
      }

      if (msg.UdpIn && this.tunnelProvider === 'cubirium') {
        this.handleIncomingUdp(msg.UdpIn, control);
        return;
      }

      if (msg.Hello !== undefined || msg.port !== undefined) {
        const assignedPort = msg.Hello !== undefined ? msg.Hello : msg.port;
        this.activePort = assignedPort;
        if (this.tunnelProvider === 'cubirium') {
          this.publicAddress = msg.publicAddress || `${this.customDomainPrefix}.${CUBIRIUM_DOMAIN}`;
          this.bedrockActive = Boolean(msg.bedrockActive);
          this.bedrockPort = msg.bedrockPort || null;
        } else {
          this.preferredPort = assignedPort;
          this.publicAddress = `${this.relayHost}:${assignedPort}`;
        }
        this.status = 'RUNNING';
        this.retryAttempts = 0;
        this.saveCachedAddress(this.publicAddress);
        this.log(`Tunnel public prêt et actif : ${this.publicAddress}${this.bedrockActive ? ` (Bedrock UDP ${this.bedrockPort})` : ''}`);
        this.startWatchdog();
        this.emitChange();
        if (typeof onReady === 'function') onReady(this.getState());
        return;
      }

      const connId = msg.Connection || msg.connection || msg.id;
      if (connId) {
        this.spawnProxyStream(connId);
        return;
      }

      const errMsg = msg.Error || msg.error;
      if (errMsg) {
        this.log(`Message d'erreur reçu du relais : ${errMsg}`);
        if (this.tunnelProvider !== 'cubirium' && this.preferredPort) {
          this.preferredPort = null;
        }
        try { control.destroy(); } catch (_) {}
        return;
      }
    }
  }

  handleIncomingUdp(udpIn, control) {
    const peer = String(udpIn.peer || '');
    const b64 = String(udpIn.data || '');
    if (!peer || !b64) return;

    let entry = this.udpPeers.get(peer);
    if (!entry) {
      const sock = dgram.createSocket('udp4');
      entry = { socket: sock, lastSeen: Date.now() };
      this.udpPeers.set(peer, entry);

      sock.on('message', (replyBuf) => {
        entry.lastSeen = Date.now();
        if (control && !control.destroyed) {
          try {
            control.write(JSON.stringify({
              UdpOut: { peer, data: replyBuf.toString('base64') }
            }) + '\0');
          } catch (_) {}
        }
      });
      sock.on('error', () => {
        try { sock.close(); } catch (_) {}
        this.udpPeers.delete(peer);
      });
    }

    entry.lastSeen = Date.now();
    try {
      const raw = Buffer.from(b64, 'base64');
      entry.socket.send(raw, this.localBedrockPort, '127.0.0.1');
    } catch (_) {}

    if (!this.udpCleanupTimer) {
      this.udpCleanupTimer = setInterval(() => {
        const now = Date.now();
        for (const [k, v] of this.udpPeers.entries()) {
          if (now - v.lastSeen > 60000) {
            try { v.socket.close(); } catch (_) {}
            this.udpPeers.delete(k);
          }
        }
        if (this.udpPeers.size === 0 && this.udpCleanupTimer) {
          clearInterval(this.udpCleanupTimer);
          this.udpCleanupTimer = null;
        }
      }, 30000);
      this.udpCleanupTimer.unref();
    }
  }

  cleanupUdpPeers() {
    if (this.udpCleanupTimer) {
      clearInterval(this.udpCleanupTimer);
      this.udpCleanupTimer = null;
    }
    for (const v of this.udpPeers.values()) {
      try { v.socket.close(); } catch (_) {}
    }
    this.udpPeers.clear();
  }

  startWatchdog() {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
    }
    this.lastActivityTime = Date.now();
    let pingTick = 0;
    this.watchdogTimer = setInterval(() => {
      if (this.status !== 'RUNNING' || !this.shouldRun) return;

      const idleMs = Date.now() - this.lastActivityTime;
      pingTick++;
      if (pingTick % 3 === 0) {
        if (this.controlSocket && !this.controlSocket.destroyed) {
          try {
            this.controlSocket.write(JSON.stringify({ ping: true }) + '\0');
          } catch (_) {}
        }
      }

      if (idleMs > 35000) {
        this.log(`Inactivité du relais détectée (${Math.round(idleMs / 1000)}s sans signal). Relance du tunnel...`);
        if (this.controlSocket) {
          try { this.controlSocket.destroy(new Error('Watchdog inactivity timeout')); } catch (_) {}
        }
      }
    }, 5000);
  }

  spawnProxyStream(connId) {
    let relayStream = null;
    let localStream = null;
    let isCleanedUp = false;

    const cleanup = () => {
      if (isCleanedUp) return;
      isCleanedUp = true;
      if (relayStream) {
        this.activeSockets.delete(relayStream);
        try { relayStream.destroy(); } catch (_) {}
      }
      if (localStream) {
        this.activeSockets.delete(localStream);
        try { localStream.destroy(); } catch (_) {}
      }
    };

    const onRelayReady = (sock, initialRest = Buffer.alloc(0)) => {
      localStream = net.connect({
        host: '127.0.0.1',
        port: this.localPort
      });

      this.activeSockets.add(localStream);
      localStream.setNoDelay(true);
      localStream.setKeepAlive(true, 10000);

      localStream.on('connect', () => {
        try {
          const acceptPayload = { Accept: connId };
          if (this.tunnelProvider !== 'cubirium' && this.tunnelAuthToken) {
            acceptPayload.auth = this.tunnelAuthToken;
            acceptPayload.token = this.tunnelAuthToken;
          }
          sock.write(JSON.stringify(acceptPayload) + '\0');
        } catch (_) {
          cleanup();
          return;
        }
        if (initialRest && initialRest.length > 0) {
          localStream.write(initialRest);
        }
        sock.pipe(localStream);
        localStream.pipe(sock);
        sock.resume();
      });

      localStream.on('error', () => cleanup());
      localStream.on('close', () => cleanup());
    };

    try {
      if (this.tunnelProvider === 'cubirium') {
        relayStream = this._openUpgradeSocket(
          this.relayHost,
          this.relayControlPort,
          (sock, rest) => onRelayReady(sock, rest),
          () => cleanup()
        );
      } else {
        relayStream = net.connect({
          host: this.relayHost,
          port: this.relayControlPort
        });
        relayStream.setNoDelay(true);
        relayStream.setKeepAlive(true, 10000);
        relayStream.on('connect', () => onRelayReady(relayStream));
      }

      this.activeSockets.add(relayStream);
      relayStream.on('error', () => cleanup());
      relayStream.on('close', () => cleanup());
    } catch (_) {
      cleanup();
    }
  }

  scheduleReconnect() {
    if (!this.shouldRun) return;

    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }

    this.retryAttempts++;
    this.status = 'RECONNECTING';
    this.emitChange();

    if (this.tunnelProvider !== 'cubirium' && this.retryAttempts >= 3 && this.preferredPort) {
      this.preferredPort = null;
    }

    const delay = Math.min(1500 * Math.pow(1.35, Math.min(this.retryAttempts - 1, 8)), 15000);
    this.log(`Tentative de reconnexion dans ${Math.round(delay / 1000)}s (essai ${this.retryAttempts})...`);

    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.shouldRun) {
        this._connect().catch(() => {});
      }
    }, delay);
  }

  cleanupSockets() {
    for (const socket of this.activeSockets) {
      try { socket.destroy(); } catch (_) {}
    }
    this.activeSockets.clear();
  }

  async stop() {
    this.shouldRun = false;
    this.preferredPort = null;

    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (this.connectTimeoutTimer) {
      clearTimeout(this.connectTimeoutTimer);
      this.connectTimeoutTimer = null;
    }

    this.retryAttempts = 0;
    this.status = 'STOPPED';
    this.publicAddress = (this.tunnelProvider === 'cubirium' && this.customDomainPrefix)
      ? `${this.customDomainPrefix}.${CUBIRIUM_DOMAIN}`
      : null;
    this.activePort = null;
    this.bedrockActive = false;
    this.bedrockPort = null;

    if (this.controlSocket) {
      try {
        this.controlSocket.removeAllListeners();
        this.controlSocket.destroy();
      } catch (_) {}
      this.controlSocket = null;
    }

    this.cleanupSockets();
    this.cleanupUdpPeers();
    this.clearCachedAddress();
    this.log('Tunnel arrêté proprement.');
    this.emitChange();

    return this.getState();
  }

  async restart(forceNewPort = false) {
    this.log(`Redémarrage manuel du tunnel demandé...`);
    if (forceNewPort && this.tunnelProvider !== 'cubirium') {
      this.preferredPort = null;
      this.clearCachedAddress();
    }
    await this.stop();
    this.shouldRun = true;
    return this.start(this.localPort);
  }
}

module.exports = new TunnelService();
