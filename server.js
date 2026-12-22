'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// ---------------------------------------------------------------------------
// 1. Minimal .env loader (zero external dependencies)
// ---------------------------------------------------------------------------
function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex === -1) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

loadEnvFile(path.join(__dirname, '.env'));

// ---------------------------------------------------------------------------
// 2. Configuration
// ---------------------------------------------------------------------------
const CONFIG = {
  channelSecret: (process.env.LINE_CHANNEL_SECRET || '').trim(),
  channelAccessToken: (process.env.LINE_CHANNEL_ACCESS_TOKEN || '').trim(),
  host: (process.env.HOST || '127.0.0.1').trim(),
  port: Number.parseInt(process.env.PORT || '3000', 10),
  saveDir: path.resolve(__dirname, (process.env.SAVE_DIR || './photos').trim()),
  organizeByMonth: parseBool(process.env.ORGANIZE_BY_MONTH, true),
  saveVideos: parseBool(process.env.SAVE_VIDEOS, false),
  allowedGroupIds: new Set(
    (process.env.ALLOWED_GROUP_IDS || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  ),
  maxWebhookBodyBytes: Number.parseInt(process.env.MAX_WEBHOOK_BODY_BYTES || '5242880', 10),
  logToFile: parseBool(process.env.LOG_TO_FILE, true),
  logDir: path.join(__dirname, 'logs'),
  // Keep temp directory outside SAVE_DIR when possible so Google Photos never sees partial files
  tempDir: resolveTempDir(path.resolve(__dirname, (process.env.SAVE_DIR || './photos').trim())),
  retryDelaysMs: [2000, 5000, 15000],
  dedupeMaxEntries: 10000,
  downloadTimeoutMs: 60000,
};

function parseBool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'y', 'on'].includes(normalized)) return true;
  if (['false', '0', 'no', 'n', 'off'].includes(normalized)) return false;
  return fallback;
}

function resolveTempDir(saveDir) {
  const parent = path.dirname(saveDir);
  if (parent && parent !== saveDir) {
    return path.join(parent, '.line_incoming_tmp');
  }
  return path.join(__dirname, '.incoming');
}

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function validateConfig() {
  const missing = [];
  if (!CONFIG.channelSecret || CONFIG.channelSecret === 'your_channel_secret_here') {
    missing.push('LINE_CHANNEL_SECRET');
  }
  if (
    !CONFIG.channelAccessToken ||
    CONFIG.channelAccessToken === 'your_channel_access_token_here'
  ) {
    missing.push('LINE_CHANNEL_ACCESS_TOKEN');
  }
  if (!Number.isInteger(CONFIG.port) || CONFIG.port <= 0 || CONFIG.port > 65535) {
    throw new Error(`Invalid PORT: ${process.env.PORT}`);
  }
  if (missing.length > 0) {
    throw new Error(
      `Missing required environment variable(s): ${missing.join(', ')}. ` +
        'Copy .env.example to .env and fill in your LINE Messaging API credentials.'
    );
  }
}

// ---------------------------------------------------------------------------
// 3. Logging (console + optional daily file log)
// ---------------------------------------------------------------------------
function formatLocalTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

function log(level, message, meta) {
  const line = meta
    ? `[${formatLocalTimestamp()}] [${level}] ${message} ${JSON.stringify(meta)}`
    : `[${formatLocalTimestamp()}] [${level}] ${message}`;

  if (level === 'ERROR') {
    console.error(line);
  } else {
    console.log(line);
  }

  if (CONFIG.logToFile) {
    try {
      ensureDir(CONFIG.logDir);
      fs.appendFileSync(path.join(CONFIG.logDir, 'bot.log'), `${line}\n`, 'utf8');
    } catch (err) {
      console.error(`[LOG_ERROR] Failed writing log file: ${err.message}`);
    }
  }
}

// ---------------------------------------------------------------------------
// 4. Deduplication & stats
// ---------------------------------------------------------------------------
const stats = {
  startedAt: new Date().toISOString(),
  webhooksReceived: 0,
  eventsQueued: 0,
  savedCount: 0,
  duplicateSkipped: 0,
  ignoredCount: 0,
  failedCount: 0,
};

const processedMessageIds = new Set();

function markMessageSeen(messageId) {
  if (processedMessageIds.has(messageId)) return false;
  if (processedMessageIds.size >= CONFIG.dedupeMaxEntries) {
    const oldest = processedMessageIds.values().next().value;
    processedMessageIds.delete(oldest);
  }
  processedMessageIds.add(messageId);
  return true;
}

// Persist recently saved IDs lightly via scanning target index file so restarts avoid duplicates
const seenIdsFile = path.join(CONFIG.logDir, 'saved_ids.txt');
function loadRecentSavedIds() {
  if (!fs.existsSync(seenIdsFile)) return;
  try {
    const lines = fs.readFileSync(seenIdsFile, 'utf8').split(/\r?\n/).filter(Boolean);
    for (const id of lines.slice(-CONFIG.dedupeMaxEntries)) {
      processedMessageIds.add(id.trim());
    }
    log('INFO', `Loaded ${processedMessageIds.size} previously saved message ID(s)`);
  } catch (err) {
    log('WARN', 'Could not load saved_ids.txt', { error: err.message });
  }
}

function recordSavedId(messageId) {
  try {
    ensureDir(CONFIG.logDir);
    fs.appendFileSync(seenIdsFile, `${messageId}\n`, 'utf8');
  } catch (err) {
    log('WARN', 'Could not append saved_ids.txt', { error: err.message });
  }
}

// ---------------------------------------------------------------------------
// 5. LINE signature verification
// ---------------------------------------------------------------------------
function verifyLineSignature(rawBody, signatureHeader) {
  if (!signatureHeader || typeof signatureHeader !== 'string') return false;
  const expected = crypto
    .createHmac('sha256', CONFIG.channelSecret)
    .update(rawBody)
    .digest('base64');

  const expectedBuf = Buffer.from(expected, 'utf8');
  const receivedBuf = Buffer.from(signatureHeader.trim(), 'utf8');
  if (expectedBuf.length !== receivedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, receivedBuf);
}

// ---------------------------------------------------------------------------
// 6. Media download & atomic save
// ---------------------------------------------------------------------------
const MIME_TO_EXT = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
};

function sanitizeSegment(input) {
  return String(input || 'unknown')
    .replaceAll(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 12) || 'unknown';
}

function buildTargetPath(messageId, sourceId, messageType, contentType, eventTimestamp) {
  const date = eventTimestamp ? new Date(eventTimestamp) : new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const year = date.getFullYear();
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const hour = pad(date.getHours());
  const minute = pad(date.getMinutes());
  const second = pad(date.getSeconds());

  const folder = CONFIG.organizeByMonth
    ? path.join(CONFIG.saveDir, `${year}-${month}`)
    : CONFIG.saveDir;

  const mime = (contentType || '').split(';')[0].trim().toLowerCase();
  const ext = MIME_TO_EXT[mime] || (messageType === 'video' ? '.mp4' : '.jpg');

  const safeGroup = sanitizeSegment(sourceId).slice(-8);
  const safeMsgId = sanitizeSegment(messageId);
  const fileName = `${year}${month}${day}_${hour}${minute}${second}_${safeGroup}_${safeMsgId}${ext}`;

  return { folder, fileName, fullPath: path.join(folder, fileName) };
}

function moveFileAtomic(srcPath, destPath) {
  try {
    fs.renameSync(srcPath, destPath);
  } catch (err) {
    if (err.code === 'EXDEV') {
      // Cross-drive fallback (e.g., SAVE_DIR is root drive or different disk)
      const siblingTmp = `${destPath}.part`;
      fs.copyFileSync(srcPath, siblingTmp);
      fs.renameSync(siblingTmp, destPath);
      fs.unlinkSync(srcPath);
      return;
    }
    throw err;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function downloadLineMedia(messageId) {
  const url = `https://api-data.line.me/v2/bot/message/${encodeURIComponent(messageId)}/content`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONFIG.downloadTimeoutMs);

  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${CONFIG.channelAccessToken}`,
      },
      signal: controller.signal,
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      const error = new Error(
        `LINE API HTTP ${response.status} ${response.statusText}: ${errorText.slice(0, 200)}`
      );
      error.statusCode = response.status;
      throw error;
    }

    const contentType = response.headers.get('content-type') || '';
    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    if (buffer.length === 0) {
      throw new Error('Downloaded media buffer is empty');
    }
    return { buffer, contentType };
  } finally {
    clearTimeout(timer);
  }
}

async function saveEventMedia(event) {
  const messageId = event.message.id;
  const messageType = event.message.type;
  const source = event.source || {};
  const sourceId = source.groupId || source.roomId || source.userId || 'unknown';

  const maxAttempts = CONFIG.retryDelaysMs.length + 1;
  let lastError;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const { buffer, contentType } = await downloadLineMedia(messageId);
      const { folder, fileName, fullPath } = buildTargetPath(
        messageId,
        sourceId,
        messageType,
        contentType,
        event.timestamp
      );

      ensureDir(CONFIG.tempDir);
      ensureDir(folder);

      const tempPath = path.join(CONFIG.tempDir, `${messageId}_${Date.now()}.part`);
      fs.writeFileSync(tempPath, buffer);
      moveFileAtomic(tempPath, fullPath);

      stats.savedCount += 1;
      recordSavedId(messageId);

      log('INFO', `Saved ${messageType}`, {
        file: path.relative(CONFIG.saveDir, fullPath) || fileName,
        bytes: buffer.length,
        contentType,
        sourceType: source.type || 'unknown',
        sourceId,
      });
      return;
    } catch (err) {
      lastError = err;
      const status = err.statusCode;
      // Do not retry permanent 4xx errors except 429 rate-limit
      const isRetryable = !status || status >= 500 || status === 429;
      if (!isRetryable || attempt === maxAttempts) break;

      const delay = CONFIG.retryDelaysMs[attempt - 1];
      log('WARN', `Retrying download for ${messageId} (attempt ${attempt}/${maxAttempts})`, {
        delayMs: delay,
        error: err.message,
      });
      await sleep(delay);
    }
  }

  stats.failedCount += 1;
  // Allow future redelivery attempts if download failed permanently now
  processedMessageIds.delete(messageId);
  log('ERROR', `Failed to save ${messageType} ${messageId}`, {
    sourceId,
    error: lastError ? lastError.message : 'Unknown error',
  });
}

// Simple bounded concurrency queue so large photo bursts download smoothly
const downloadQueue = [];
let activeWorkers = 0;
const MAX_CONCURRENCY = 4;

function enqueueMediaEvent(event) {
  downloadQueue.push(event);
  stats.eventsQueued += 1;
  pumpQueue();
}

function pumpQueue() {
  while (activeWorkers < MAX_CONCURRENCY && downloadQueue.length > 0) {
    const nextEvent = downloadQueue.shift();
    activeWorkers += 1;
    saveEventMedia(nextEvent)
      .catch((err) => {
        log('ERROR', 'Unexpected worker error', { error: err.message });
      })
      .finally(() => {
        activeWorkers -= 1;
        pumpQueue();
      });
  }
}

// ---------------------------------------------------------------------------
// 7. Webhook event routing
// ---------------------------------------------------------------------------
function shouldHandleEvent(event) {
  if (!event || event.type !== 'message' || !event.message) return false;

  const msgType = event.message.type;
  const isImage = msgType === 'image';
  const isVideo = msgType === 'video' && CONFIG.saveVideos;
  if (!isImage && !isVideo) {
    stats.ignoredCount += 1;
    return false;
  }

  const source = event.source || {};
  const sourceId = source.groupId || source.roomId || source.userId || '';

  if (CONFIG.allowedGroupIds.size > 0 && !CONFIG.allowedGroupIds.has(sourceId)) {
    stats.ignoredCount += 1;
    log('INFO', 'Ignored message from non-allowed source', {
      sourceType: source.type || 'unknown',
      sourceId,
      messageId: event.message.id,
    });
    return false;
  }

  if (!markMessageSeen(event.message.id)) {
    stats.duplicateSkipped += 1;
    log('INFO', 'Skipped duplicate message', { messageId: event.message.id });
    return false;
  }

  return true;
}

// ---------------------------------------------------------------------------
// 8. HTTP Server
// ---------------------------------------------------------------------------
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
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const urlPath = (req.url || '/').split('?')[0];

  if (req.method === 'GET' && urlPath === '/health') {
    sendJson(res, 200, {
      ok: true,
      uptimeSeconds: Math.floor(process.uptime()),
      queuePending: downloadQueue.length,
      activeDownloads: activeWorkers,
      ...stats,
    });
    return;
  }

  if (req.method === 'POST' && urlPath === '/webhook') {
    stats.webhooksReceived += 1;
    let rawBody;
    try {
      rawBody = await readRawBody(req, CONFIG.maxWebhookBodyBytes);
    } catch (err) {
      sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
      return;
    }

    const signature = req.headers['x-line-signature'];
    if (!verifyLineSignature(rawBody, signature)) {
      log('WARN', 'Rejected webhook with invalid X-Line-Signature', {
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

    // Respond 200 immediately so LINE does not time out during bursts of photos
    sendJson(res, 200, { ok: true });

    const events = Array.isArray(payload.events) ? payload.events : [];
    for (const event of events) {
      if (event && event.type === 'join') {
        const src = event.source || {};
        log('INFO', 'Bot joined chat', {
          sourceType: src.type || 'unknown',
          sourceId: src.groupId || src.roomId || src.userId || 'unknown',
        });
        continue;
      }
      if (shouldHandleEvent(event)) {
        enqueueMediaEvent(event);
      }
    }
    return;
  }

  sendJson(res, 404, { ok: false, error: 'Not found' });
});

function main() {
  validateConfig();
  ensureDir(CONFIG.saveDir);
  ensureDir(CONFIG.tempDir);
  loadRecentSavedIds();

  server.listen(CONFIG.port, CONFIG.host, () => {
    log('INFO', `LINE Photo Bot started on http://${CONFIG.host}:${CONFIG.port}`);
    log('INFO', `Webhook endpoint: http://${CONFIG.host}:${CONFIG.port}/webhook`);
    log('INFO', `Health endpoint:  http://${CONFIG.host}:${CONFIG.port}/health`);
    log('INFO', `Saving media to:  ${CONFIG.saveDir}`);
    log(
      'INFO',
      `Options: organizeByMonth=${CONFIG.organizeByMonth}, saveVideos=${CONFIG.saveVideos}, allowedGroups=${
        CONFIG.allowedGroupIds.size === 0 ? 'ALL' : CONFIG.allowedGroupIds.size
      }`
    );
  });
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`[FATAL] ${err.message}`);
    process.exit(1);
  }
}

module.exports = { verifyLineSignature, buildTargetPath, parseBool };
