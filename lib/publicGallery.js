'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');

const PUBLIC_STATIC_ALLOWLIST = new Map([
  ['/', { file: 'gallery.html', contentType: 'text/html; charset=utf-8', cache: 'no-store' }],
  ['/gallery', { file: 'gallery.html', contentType: 'text/html; charset=utf-8', cache: 'no-store' }],
  ['/gallery/', { file: 'gallery.html', contentType: 'text/html; charset=utf-8', cache: 'no-store' }],
  ['/styles.css', { file: 'styles.css', contentType: 'text/css; charset=utf-8', cache: 'public, max-age=300' }],
  ['/gallery.js', { file: 'gallery.js', contentType: 'application/javascript; charset=utf-8', cache: 'public, max-age=300' }],
]);

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow',
  });
  res.end(body);
}

function encodeContentDispositionFilename(fileName) {
  const safeName = String(fileName || 'download').replace(/[\r\n"]/g, '_');
  const asciiFallback = safeName.replace(/[^\x20-\x7e]/g, '_') || 'download';
  const utf8Encoded = encodeURIComponent(safeName)
    .replaceAll("'", '%27')
    .replaceAll('(', '%28')
    .replaceAll(')', '%29')
    .replaceAll('*', '%2A');
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`;
}

async function streamDriveFileDownload(res, driveFileId, botCore) {
  const { meta, streamRes } = await botCore.verifyAndGetDriveDownload(driveFileId);
  const headers = {
    'Content-Type': meta.mimeType || 'application/octet-stream',
    'Content-Disposition': encodeContentDispositionFilename(meta.name || driveFileId),
    'Cache-Control': 'private, max-age=300',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow',
  };
  if (meta.size) headers['Content-Length'] = String(meta.size);
  res.writeHead(200, headers);
  if (streamRes.body) {
    Readable.fromWeb(streamRes.body).pipe(res);
  } else {
    const buf = Buffer.from(await streamRes.arrayBuffer());
    res.end(buf);
  }
}

async function handlePublicApi(req, res, pathname, parsedUrl, { store, botCore }) {
  if (!pathname.startsWith('/api/public/')) return false;

  if (store.getConfig().publicGalleryEnabled === false) {
    sendJson(res, 403, { ok: false, error: 'หน้าดูไฟล์และรูปภาพสาธารณะถูกปิดการใช้งานโดยผู้ดูแลระบบ' });
    return true;
  }

  const method = req.method || 'GET';

  if (method === 'GET' && pathname === '/api/public/drive-files') {
    const result = await botCore.queryDriveFiles({
      q: parsedUrl.searchParams.get('q') || '',
      sender: parsedUrl.searchParams.get('sender') || '',
      groupId: parsedUrl.searchParams.get('groupId') || '',
      ext: parsedUrl.searchParams.get('ext') || '',
      dateFrom: parsedUrl.searchParams.get('dateFrom') || '',
      dateTo: parsedUrl.searchParams.get('dateTo') || '',
      status: parsedUrl.searchParams.get('status') || '',
      limit: parsedUrl.searchParams.get('limit') || '50',
      offset: parsedUrl.searchParams.get('offset') || '0',
      forceRefresh: parsedUrl.searchParams.get('refresh') === '1',
      publicView: true,
    });
    sendJson(res, 200, { ok: true, ...result });
    return true;
  }

  const dlMatch = pathname.match(/^\/api\/public\/drive-files\/([^/]+)\/download$/);
  if (method === 'GET' && dlMatch) {
    const driveFileId = decodeURIComponent(dlMatch[1]);
    try {
      await streamDriveFileDownload(res, driveFileId, botCore);
    } catch (err) {
      sendJson(res, err.statusCode || 502, { ok: false, error: err.message || 'Download failed' });
    }
    return true;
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
    return true;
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
    return true;
  }

  if (method === 'GET' && pathname.startsWith('/api/public/media/')) {
    const messageId = decodeURIComponent(pathname.slice('/api/public/media/'.length));
    const entry = store.getHistoryEntry(messageId);
    if (!entry || entry.status !== 'saved' || !entry.relativePath) {
      sendJson(res, 404, { ok: false, error: 'Media not found' });
      return true;
    }
    const fullPath = botCore.resolveSafeMediaPath(entry.relativePath);
    if (!fullPath || !fs.existsSync(fullPath)) {
      sendJson(res, 404, { ok: false, error: 'File missing on disk' });
      return true;
    }
    const stat = fs.statSync(fullPath);
    const contentType = botCore.getContentTypeFromPath(fullPath, entry.contentType);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': stat.size,
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow',
    });
    fs.createReadStream(fullPath).pipe(res);
    return true;
  }

  sendJson(res, 404, { ok: false, error: 'Public API endpoint not found' });
  return true;
}

function createPublicGalleryServer({ publicDir, store, botCore, logger }) {
  return http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = parsedUrl.pathname;
    const method = req.method || 'GET';

    try {
      if (await handlePublicApi(req, res, pathname, parsedUrl, { store, botCore })) {
        return;
      }

      if (method === 'GET' && pathname === '/health') {
        sendJson(res, 200, {
          ok: true,
          publicGalleryEnabled: store.getConfig().publicGalleryEnabled !== false,
        });
        return;
      }

      if (method === 'GET' && PUBLIC_STATIC_ALLOWLIST.has(pathname)) {
        const entry = PUBLIC_STATIC_ALLOWLIST.get(pathname);
        const fullPath = path.resolve(publicDir, entry.file);
        const prefix = path.resolve(publicDir) + path.sep;
        if (!fullPath.startsWith(prefix) || !fs.existsSync(fullPath)) {
          sendJson(res, 404, { ok: false, error: 'Not found' });
          return;
        }
        const data = fs.readFileSync(fullPath);
        res.writeHead(200, {
          'Content-Type': entry.contentType,
          'Content-Length': data.length,
          'Cache-Control': entry.cache,
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'same-origin',
          'X-Robots-Tag': 'noindex, nofollow',
        });
        res.end(data);
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      logger.log('ERROR', 'Public gallery server error', { path: pathname, error: err.message });
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: 'Internal error' });
      }
    }
  });
}

module.exports = { handlePublicApi, createPublicGalleryServer, streamDriveFileDownload };
