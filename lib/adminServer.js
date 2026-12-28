'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { ensureDir } = require('./logger');
const lineApi = require('./lineApi');

const SESSION_COOKIE_NAME = 'linebot_session';
const MAX_JSON_BODY_BYTES = 1024 * 1024; // 1 MB

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) cookies[key] = decodeURIComponent(value);
  }
  return cookies;
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_JSON_BODY_BYTES) {
        req.destroy();
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        const err = new Error('Invalid JSON');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const originHost = new URL(origin).host;
    return originHost === req.headers.host;
  } catch {
    return false;
  }
}

function isHttpsRequest(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

function buildSessionCookie(token, req, maxAgeSeconds = 60 * 60 * 24 * 7) {
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isHttpsRequest(req)) attrs.push('Secure');
  return attrs.join('; ');
}

function createAdminServer({ rootDir, publicDir, store, botCore, logger, webhookPort }) {
  function getSessionToken(req) {
    const cookies = parseCookies(req.headers.cookie);
    return cookies[SESSION_COOKIE_NAME] || '';
  }

  function isAuthenticated(req) {
    return store.validateSession(getSessionToken(req));
  }

  function requireAuth(req, res) {
    if (!store.hasAdminPassword()) {
      sendJson(res, 403, { ok: false, error: 'กรุณาตั้งค่ารหัสผ่านผู้ดูแลใน Setup Wizard ก่อน' });
      return false;
    }
    if (!isAuthenticated(req)) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      return false;
    }
    return true;
  }

  function serveStatic(req, res, pathname) {
    const safeRel =
      pathname === '/'
        ? 'index.html'
        : pathname === '/gallery' || pathname === '/gallery/'
          ? 'gallery.html'
          : pathname.replace(/^\/+/, '');
    const fullPath = path.resolve(publicDir, safeRel);
    const prefix = path.resolve(publicDir) + path.sep;
    if (!fullPath.startsWith(prefix)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden' });
      return;
    }
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      sendJson(res, 404, { ok: false, error: 'Not found' });
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    const contentType = STATIC_MIME[ext] || 'application/octet-stream';
    const data = fs.readFileSync(fullPath);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': data.length,
      'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'same-origin',
    });
    res.end(data);
  }

  async function handleTestLine(body) {
    const cfg = store.getConfig();
    const token =
      typeof body.channelAccessToken === 'string' && body.channelAccessToken.trim()
        ? body.channelAccessToken.trim()
        : cfg.channelAccessToken;

    if (!token) {
      return { ok: false, error: 'กรุณากรอก Channel Access Token' };
    }

    const info = await lineApi.getBotInfo(token);
    const botInfo = {
      userId: info.userId || '',
      basicId: info.basicId || '',
      displayName: info.displayName || '',
      pictureUrl: info.pictureUrl || '',
      checkedAt: new Date().toISOString(),
    };
    return { ok: true, botInfo };
  }

  function validateSaveDirInput(saveDir) {
    const resolved = path.resolve(rootDir, String(saveDir || '').trim());
    ensureDir(resolved);
    fs.accessSync(resolved, fs.constants.W_OK);
    return resolved;
  }

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = parsedUrl.pathname;
    const method = req.method || 'GET';

    // Basic CSRF origin guard for state-changing requests
    if (['POST', 'PUT', 'DELETE', 'PATCH'].includes(method) && !isSameOrigin(req)) {
      sendJson(res, 403, { ok: false, error: 'Cross-origin request blocked' });
      return;
    }

    try {
      // --- Public read-only gallery routes (no login required, if enabled) ---
      if (pathname.startsWith('/api/public/')) {
        if (store.getConfig().publicGalleryEnabled === false) {
          sendJson(res, 403, { ok: false, error: 'หน้าดูรูปภาพสาธารณะถูกปิดการใช้งานโดยผู้ดูแลระบบ' });
          return;
        }

        if (method === 'GET' && pathname === '/api/public/overview') {
          const ov = botCore.getOverview();
          const groups = botCore.getEnrichedGroups().map((g) => ({
            groupId: g.groupId,
            groupName: g.groupName || '',
            savedCount: g.savedCount,
            failedCount: g.failedCount,
            lastImageAt: g.lastImageAt || null,
          }));
          sendJson(res, 200, {
            ok: true,
            botName: (ov.botInfo && ov.botInfo.displayName) || 'LINE Photo Bot',
            lastImageEventAt: ov.webhook.lastImageEventAt,
            counts: {
              todaySaved: ov.counts.todaySaved,
              totalSaved: ov.counts.totalSaved,
              totalFailed: ov.counts.totalFailed,
              totalIgnored: ov.counts.totalIgnored,
            },
            groups,
          });
          return;
        }

        if (method === 'GET' && pathname === '/api/public/history') {
          const result = botCore.queryHistory({
            groupId: parsedUrl.searchParams.get('groupId') || '',
            status: parsedUrl.searchParams.get('status') || '',
            dateFrom: parsedUrl.searchParams.get('dateFrom') || '',
            dateTo: parsedUrl.searchParams.get('dateTo') || '',
            q: parsedUrl.searchParams.get('q') || '',
            limit: parsedUrl.searchParams.get('limit') || '36',
            offset: parsedUrl.searchParams.get('offset') || '0',
          });
          const sanitizedItems = result.items.map((item) => ({
            messageId: item.messageId,
            type: item.type,
            groupId: item.groupId,
            groupName: item.groupName || '',
            senderName: item.senderName || '',
            timestamp: item.timestamp,
            status: item.status,
            bytes: item.bytes || 0,
            fileExists: Boolean(item.fileExists),
            fileName: item.fileName || '',
          }));
          sendJson(res, 200, {
            ok: true,
            total: result.total,
            limit: result.limit,
            offset: result.offset,
            items: sanitizedItems,
          });
          return;
        }

        if (method === 'GET' && pathname.startsWith('/api/public/media/')) {
          const messageId = decodeURIComponent(pathname.slice('/api/public/media/'.length));
          const entry = store.getHistoryEntry(messageId);
          if (!entry || entry.status !== 'saved' || !entry.relativePath) {
            sendJson(res, 404, { ok: false, error: 'Media not found' });
            return;
          }
          const fullPath = botCore.resolveSafeMediaPath(entry.relativePath);
          if (!fullPath || !fs.existsSync(fullPath)) {
            sendJson(res, 404, { ok: false, error: 'File missing on disk' });
            return;
          }
          const stat = fs.statSync(fullPath);
          const contentType = botCore.getContentTypeFromPath(fullPath, entry.contentType);
          res.writeHead(200, {
            'Content-Type': contentType,
            'Content-Length': stat.size,
            'Cache-Control': 'private, max-age=300',
            'X-Content-Type-Options': 'nosniff',
          });
          fs.createReadStream(fullPath).pipe(res);
          return;
        }

        sendJson(res, 404, { ok: false, error: 'Public API endpoint not found' });
        return;
      }

      // --- Minimal bootstrap status (unauthenticated, no secrets) ---
      if (method === 'GET' && pathname === '/api/status') {
        sendJson(res, 200, {
          ok: true,
          needsSetup: !store.hasAdminPassword(),
          authenticated: isAuthenticated(req),
          webhookPort,
        });
        return;
      }

      // --- First-run Setup Wizard (locked permanently once password is set) ---
      if (method === 'POST' && pathname === '/api/setup') {
        if (store.hasAdminPassword()) {
          sendJson(res, 403, { ok: false, error: 'ระบบถูกตั้งค่าแล้ว กรุณาเข้าสู่ระบบแทน' });
          return;
        }
        const body = await readJsonBody(req);
        const password = String(body.adminPassword || '');
        if (password.length < 6) {
          sendJson(res, 400, { ok: false, error: 'รหัสผ่าน Admin ต้องมีอย่างน้อย 6 ตัวอักษร' });
          return;
        }

        const saveDirInput = String(body.saveDir || store.getConfig().saveDir || './photos').trim();
        try {
          validateSaveDirInput(saveDirInput);
        } catch (err) {
          sendJson(res, 400, {
            ok: false,
            error: `ไม่สามารถใช้งานโฟลเดอร์เก็บรูปได้: ${err.message}`,
          });
          return;
        }

        const patch = {
          saveDir: saveDirInput,
          organizeByMonth:
            typeof body.organizeByMonth === 'boolean'
              ? body.organizeByMonth
              : store.getConfig().organizeByMonth,
          saveVideos:
            typeof body.saveVideos === 'boolean' ? body.saveVideos : store.getConfig().saveVideos,
          publicWebhookUrl: String(body.publicWebhookUrl || '').trim(),
        };
        if (typeof body.channelSecret === 'string' && body.channelSecret.trim()) {
          patch.channelSecret = body.channelSecret.trim();
        }
        if (typeof body.channelAccessToken === 'string' && body.channelAccessToken.trim()) {
          patch.channelAccessToken = body.channelAccessToken.trim();
        }
        if (body.botInfo && typeof body.botInfo === 'object') {
          patch.botInfo = body.botInfo;
        }

        store.updateConfig(patch);
        store.setAdminPassword(password);
        const sessionToken = store.createSession();

        logger.log('INFO', 'Initial setup wizard completed');
        sendJson(
          res,
          200,
          { ok: true, settings: store.getMaskedConfig() },
          { 'Set-Cookie': buildSessionCookie(sessionToken, req) }
        );
        return;
      }

      // --- Login / Logout ---
      if (method === 'POST' && pathname === '/api/auth/login') {
        if (!store.hasAdminPassword()) {
          sendJson(res, 400, { ok: false, error: 'กรุณาตั้งค่าผ่าน Setup Wizard ก่อน' });
          return;
        }
        const body = await readJsonBody(req);
        const ok = store.checkAdminPassword(String(body.password || ''));
        if (!ok) {
          sendJson(res, 401, { ok: false, error: 'รหัสผ่านไม่ถูกต้อง' });
          return;
        }
        const sessionToken = store.createSession();
        sendJson(
          res,
          200,
          { ok: true },
          { 'Set-Cookie': buildSessionCookie(sessionToken, req) }
        );
        return;
      }

      if (method === 'POST' && pathname === '/api/auth/logout') {
        store.destroySession(getSessionToken(req));
        sendJson(
          res,
          200,
          { ok: true },
          { 'Set-Cookie': buildSessionCookie('', req, 0) }
        );
        return;
      }

      // --- Test LINE credentials (allowed during Setup Wizard OR when authenticated) ---
      if (method === 'POST' && pathname === '/api/actions/test-line') {
        if (store.hasAdminPassword() && !isAuthenticated(req)) {
          sendJson(res, 401, { ok: false, error: 'Unauthorized' });
          return;
        }
        const body = await readJsonBody(req);
        try {
          const result = await handleTestLine(body);
          if (!result.ok) {
            sendJson(res, 400, result);
            return;
          }
          // Cache botInfo if testing saved credentials or authenticated
          if (store.hasAdminPassword() && isAuthenticated(req)) {
            if (!body.channelAccessToken || !String(body.channelAccessToken).trim()) {
              store.updateConfig({ botInfo: result.botInfo });
            }
          }
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: `เชื่อมต่อ LINE API ไม่สำเร็จ: ${err.message}` });
        }
        return;
      }

      // --- All routes below require authentication ---
      if (pathname.startsWith('/api/')) {
        if (!requireAuth(req, res)) return;

        if (method === 'GET' && pathname === '/api/overview') {
          sendJson(res, 200, { ...botCore.getOverview(), webhookPort });
          return;
        }

        if (method === 'GET' && pathname === '/api/history') {
          const result = botCore.queryHistory({
            groupId: parsedUrl.searchParams.get('groupId') || '',
            status: parsedUrl.searchParams.get('status') || '',
            dateFrom: parsedUrl.searchParams.get('dateFrom') || '',
            dateTo: parsedUrl.searchParams.get('dateTo') || '',
            q: parsedUrl.searchParams.get('q') || '',
            limit: parsedUrl.searchParams.get('limit') || '50',
            offset: parsedUrl.searchParams.get('offset') || '0',
          });
          sendJson(res, 200, { ok: true, ...result });
          return;
        }

        if (method === 'GET' && pathname.startsWith('/api/media/')) {
          const messageId = decodeURIComponent(pathname.slice('/api/media/'.length));
          const entry = store.getHistoryEntry(messageId);
          if (!entry || entry.status !== 'saved' || !entry.relativePath) {
            sendJson(res, 404, { ok: false, error: 'Media not found' });
            return;
          }
          const fullPath = botCore.resolveSafeMediaPath(entry.relativePath);
          if (!fullPath || !fs.existsSync(fullPath)) {
            sendJson(res, 404, { ok: false, error: 'File missing on disk' });
            return;
          }
          const stat = fs.statSync(fullPath);
          const contentType = botCore.getContentTypeFromPath(fullPath, entry.contentType);
          res.writeHead(200, {
            'Content-Type': contentType,
            'Content-Length': stat.size,
            'Cache-Control': 'private, max-age=3600',
            'X-Content-Type-Options': 'nosniff',
          });
          fs.createReadStream(fullPath).pipe(res);
          return;
        }

        if (method === 'POST' && pathname === '/api/actions/check') {
          const report = await botCore.checkSystem();
          sendJson(res, 200, { ok: true, report });
          return;
        }

        if (method === 'POST' && pathname === '/api/actions/retry') {
          const body = await readJsonBody(req);
          const messageId = body.messageId ? String(body.messageId).trim() : '';
          const result = await botCore.retryFailed(messageId);
          sendJson(res, 200, { ok: true, ...result });
          return;
        }

        if (method === 'POST' && pathname === '/api/actions/sync-groups') {
          const result = await botCore.syncAllGroups();
          sendJson(res, 200, { ok: true, ...result, groups: botCore.getEnrichedGroups() });
          return;
        }

        if (method === 'GET' && pathname === '/api/groups') {
          sendJson(res, 200, {
            ok: true,
            restrictMode: (store.getConfig().allowedGroupIds || []).length > 0,
            groups: botCore.getEnrichedGroups(),
          });
          return;
        }

        if (method === 'PUT' && pathname === '/api/groups/mode') {
          const body = await readJsonBody(req);
          if (body.allowAll === true) {
            store.updateConfig({ allowedGroupIds: [] });
          } else {
            const allIds = store.getAllGroups().map((g) => g.groupId);
            store.updateConfig({ allowedGroupIds: allIds });
          }
          logger.log('INFO', 'Updated group allow mode', { allowAll: Boolean(body.allowAll) });
          sendJson(res, 200, {
            ok: true,
            restrictMode: (store.getConfig().allowedGroupIds || []).length > 0,
            groups: botCore.getEnrichedGroups(),
          });
          return;
        }

        const groupAccessMatch = pathname.match(/^\/api\/groups\/([^/]+)\/access$/);
        if (method === 'PUT' && groupAccessMatch) {
          const groupId = decodeURIComponent(groupAccessMatch[1]);
          const body = await readJsonBody(req);
          const allow = Boolean(body.allowed);

          const cfg = store.getConfig();
          const current = Array.isArray(cfg.allowedGroupIds) ? [...cfg.allowedGroupIds] : [];
          let next;

          if (current.length === 0) {
            // Currently in "allow all" mode
            if (allow) {
              next = [];
            } else {
              // Switch to restrict mode keeping every other known group enabled
              next = store
                .getAllGroups()
                .map((g) => g.groupId)
                .filter((id) => id !== groupId);
            }
          } else {
            const set = new Set(current);
            if (allow) set.add(groupId);
            else set.delete(groupId);
            next = Array.from(set);
          }

          store.updateConfig({ allowedGroupIds: next });
          logger.log('INFO', 'Updated group access', { groupId, allowed: allow });
          sendJson(res, 200, {
            ok: true,
            restrictMode: next.length > 0,
            groups: botCore.getEnrichedGroups(),
          });
          return;
        }

        if (method === 'GET' && pathname === '/api/settings') {
          sendJson(res, 200, { ok: true, settings: store.getMaskedConfig(), webhookPort });
          return;
        }

        if (method === 'PUT' && pathname === '/api/settings') {
          const body = await readJsonBody(req);
          const patch = {};

          if (typeof body.saveDir === 'string' && body.saveDir.trim()) {
            try {
              validateSaveDirInput(body.saveDir.trim());
              patch.saveDir = body.saveDir.trim();
            } catch (err) {
              sendJson(res, 400, {
                ok: false,
                error: `ไม่สามารถใช้งานโฟลเดอร์เก็บรูปได้: ${err.message}`,
              });
              return;
            }
          }
          if (typeof body.channelSecret === 'string' && body.channelSecret.trim()) {
            patch.channelSecret = body.channelSecret.trim();
          }
          if (typeof body.channelAccessToken === 'string' && body.channelAccessToken.trim()) {
            patch.channelAccessToken = body.channelAccessToken.trim();
          }
          if (typeof body.organizeByMonth === 'boolean') {
            patch.organizeByMonth = body.organizeByMonth;
          }
          if (typeof body.saveVideos === 'boolean') {
            patch.saveVideos = body.saveVideos;
          }
          if (typeof body.publicWebhookUrl === 'string') {
            patch.publicWebhookUrl = body.publicWebhookUrl.trim();
          }
          if (typeof body.publicGalleryEnabled === 'boolean') {
            patch.publicGalleryEnabled = body.publicGalleryEnabled;
          }

          // Clear cached botInfo if token changed
          if (patch.channelAccessToken) {
            try {
              const info = await lineApi.getBotInfo(patch.channelAccessToken);
              patch.botInfo = {
                userId: info.userId || '',
                basicId: info.basicId || '',
                displayName: info.displayName || '',
                pictureUrl: info.pictureUrl || '',
                checkedAt: new Date().toISOString(),
              };
            } catch {
              patch.botInfo = null;
            }
          }

          const updated = store.updateConfig(patch);
          logger.log('INFO', 'Updated settings from Admin Dashboard');
          sendJson(res, 200, { ok: true, settings: updated });
          return;
        }

        if (method === 'PUT' && pathname === '/api/settings/password') {
          const body = await readJsonBody(req);
          const currentPassword = String(body.currentPassword || '');
          const newPassword = String(body.newPassword || '');
          if (!store.checkAdminPassword(currentPassword)) {
            sendJson(res, 400, { ok: false, error: 'รหัสผ่านปัจจุบันไม่ถูกต้อง' });
            return;
          }
          if (newPassword.length < 6) {
            sendJson(res, 400, { ok: false, error: 'รหัสผ่านใหม่ต้องมีอย่างน้อย 6 ตัวอักษร' });
            return;
          }
          store.setAdminPassword(newPassword);
          logger.log('INFO', 'Admin password changed');
          sendJson(res, 200, { ok: true });
          return;
        }

        if (method === 'GET' && pathname === '/api/logs') {
          const lines = parsedUrl.searchParams.get('lines') || '150';
          sendJson(res, 200, { ok: true, lines: logger.tail(lines) });
          return;
        }

        sendJson(res, 404, { ok: false, error: 'API endpoint not found' });
        return;
      }

      // --- Static UI files ---
      if (method === 'GET') {
        serveStatic(req, res, pathname);
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      logger.log('ERROR', 'Admin server error', { path: pathname, error: err.message });
      sendJson(res, err.statusCode || 500, { ok: false, error: err.message || 'Internal error' });
    }
  });

  return server;
}

module.exports = { createAdminServer };
