'use strict';

const http = require('node:http');
const path = require('node:path');
const { loadEnvFile, parseBool } = require('./lib/env');
const { createLogger, ensureDir } = require('./lib/logger');
const { createStore } = require('./lib/store');
const { verifyLineSignature } = require('./lib/lineApi');
const { createBotCore } = require('./lib/botCore');
const { createAdminServer } = require('./lib/adminServer');
const { createPublicGalleryServer } = require('./lib/publicGallery');

loadEnvFile(path.join(__dirname, '.env'));

const ROOT_DIR = __dirname;
const DATA_DIR = path.resolve(ROOT_DIR, (process.env.DATA_DIR || './data').trim());
const LOG_DIR = path.resolve(ROOT_DIR, (process.env.LOG_DIR || './logs').trim());
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

const SERVER_CONFIG = {
  host: (process.env.HOST || '127.0.0.1').trim(),
  port: Number.parseInt(process.env.PORT || '3000', 10),
  adminHost: (process.env.ADMIN_HOST || '127.0.0.1').trim(),
  adminPort: Number.parseInt(process.env.ADMIN_PORT || '3001', 10),
  enableAdmin: parseBool(process.env.ENABLE_ADMIN, true),
  publicHost: (process.env.PUBLIC_HOST || '127.0.0.1').trim(),
  publicPort: Number.parseInt(process.env.PUBLIC_PORT || '3002', 10),
  enablePublicPort: parseBool(process.env.ENABLE_PUBLIC_PORT, true),
  maxWebhookBodyBytes: Number.parseInt(process.env.MAX_WEBHOOK_BODY_BYTES || '5242880', 10),
  logToFile: parseBool(process.env.LOG_TO_FILE, true),
};

function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function createWebhookServer({ store, botCore, logger }) {
  return http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];

    if (req.method === 'GET' && urlPath === '/health') {
      const cfg = store.getConfig();
      sendJson(res, 200, {
        ok: true,
        configured: Boolean(cfg.channelSecret && cfg.channelAccessToken),
        uptimeSeconds: Math.floor(process.uptime()),
        ...botCore.getStats(),
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/webhook') {
      const cfg = store.getConfig();
      if (!cfg.channelSecret || !cfg.channelAccessToken) {
        logger.log('WARN', 'Received webhook before LINE credentials were configured');
        sendJson(res, 503, { ok: false, error: 'Bot not configured yet' });
        return;
      }

      let rawBody;
      try {
        rawBody = await readRawBody(req, SERVER_CONFIG.maxWebhookBodyBytes);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        return;
      }

      const signature = req.headers['x-line-signature'];
      if (!verifyLineSignature(rawBody, signature, cfg.channelSecret)) {
        logger.log('WARN', 'Rejected webhook with invalid X-Line-Signature', {
          remoteAddress: req.socket.remoteAddress,
        });
        sendJson(res, 401, { ok: false, error: 'Invalid signature' });
        return;
      }

      let payload;
      try {
        payload = JSON.parse(rawBody.toString('utf8'));
      } catch {
        sendJson(res, 400, { ok: false, error: 'Invalid JSON' });
        return;
      }

      // Respond 200 immediately so LINE does not time out during photo bursts
      sendJson(res, 200, { ok: true });

      const events = Array.isArray(payload.events) ? payload.events : [];
      botCore.handleWebhookEvents(events);
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found' });
  });
}

function main() {
  ensureDir(DATA_DIR);
  ensureDir(LOG_DIR);

  const logger = createLogger({ logDir: LOG_DIR, logToFile: SERVER_CONFIG.logToFile });

  const envDefaults = {
    channelSecret: (process.env.LINE_CHANNEL_SECRET || '').trim(),
    channelAccessToken: (process.env.LINE_CHANNEL_ACCESS_TOKEN || '').trim(),
    saveDir: (process.env.SAVE_DIR || './photos').trim(),
    organizeByMonth: parseBool(process.env.ORGANIZE_BY_MONTH, true),
    saveVideos: parseBool(process.env.SAVE_VIDEOS, false),
    allowedGroupIds: (process.env.ALLOWED_GROUP_IDS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    saveFilesEnabled: parseBool(process.env.SAVE_FILES_ENABLED, true),
    filesSaveDir: (process.env.FILES_SAVE_DIR || './files').trim(),
    googleClientId: (process.env.GOOGLE_CLIENT_ID || '').trim(),
    googleClientSecret: (process.env.GOOGLE_CLIENT_SECRET || '').trim(),
    googleRefreshToken: (process.env.GOOGLE_REFRESH_TOKEN || '').trim(),
    googleDriveFolderId: (process.env.GOOGLE_DRIVE_FOLDER_ID || '').trim(),
  };

  const store = createStore({ rootDir: ROOT_DIR, dataDir: DATA_DIR, envDefaults, logger });
  const botCore = createBotCore({ rootDir: ROOT_DIR, dataDir: DATA_DIR, store, logger });
  const webhookServer = createWebhookServer({ store, botCore, logger });

  const adminServer = SERVER_CONFIG.enableAdmin
    ? createAdminServer({
        rootDir: ROOT_DIR,
        publicDir: PUBLIC_DIR,
        store,
        botCore,
        logger,
        webhookPort: SERVER_CONFIG.port,
      })
    : null;

  const publicServer = SERVER_CONFIG.enablePublicPort
    ? createPublicGalleryServer({
        publicDir: PUBLIC_DIR,
        store,
        botCore,
        logger,
      })
    : null;

  webhookServer.listen(SERVER_CONFIG.port, SERVER_CONFIG.host, () => {
    logger.log(
      'INFO',
      `Webhook server started on http://${SERVER_CONFIG.host}:${SERVER_CONFIG.port}/webhook`
    );
    const cfg = store.getConfig();
    if (!cfg.channelSecret || !cfg.channelAccessToken) {
      logger.log(
        'WARN',
        'LINE credentials not configured yet — open the Admin Setup Wizard to finish configuration.'
      );
    }
  });

  if (adminServer) {
    adminServer.listen(SERVER_CONFIG.adminPort, SERVER_CONFIG.adminHost, () => {
      logger.log(
        'INFO',
        `Admin Dashboard started on http://${SERVER_CONFIG.adminHost}:${SERVER_CONFIG.adminPort}`
      );
    });
  }

  if (publicServer) {
    publicServer.listen(SERVER_CONFIG.publicPort, SERVER_CONFIG.publicHost, () => {
      logger.log(
        'INFO',
        `Public Gallery started on http://${SERVER_CONFIG.publicHost}:${SERVER_CONFIG.publicPort}`
      );
    });
  }

  function shutdown(signal) {
    logger.log('INFO', `Shutting down (${signal})...`);
    store.flushAll();
    webhookServer.close();
    if (adminServer) adminServer.close();
    if (publicServer) publicServer.close();
    setTimeout(() => process.exit(0), 500).unref();
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`[FATAL] ${err.message}`);
    process.exit(1);
  }
}

module.exports = { verifyLineSignature };
