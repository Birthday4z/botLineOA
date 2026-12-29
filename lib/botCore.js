'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ensureDir } = require('./logger');
const lineApi = require('./lineApi');
const googleDrive = require('./googleDrive');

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

const EXT_TO_MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.zip': 'application/zip',
  '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed',
  '.json': 'application/json',
};

const FILE_EXT_CATEGORIES = {
  pdf: new Set(['.pdf']),
  word: new Set(['.doc', '.docx', '.odt', '.rtf']),
  excel: new Set(['.xls', '.xlsx', '.ods', '.csv']),
  ppt: new Set(['.ppt', '.pptx', '.odp']),
  archive: new Set(['.zip', '.rar', '.7z', '.tar', '.gz']),
  image: new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic', '.heif', '.bmp', '.svg']),
  video: new Set(['.mp4', '.mov', '.webm', '.avi', '.mkv']),
  text: new Set(['.txt', '.md', '.json', '.xml', '.log']),
};

const DRIVE_CACHE_TTL_MS = 15000;

function matchesFileCategory(fileName, category) {
  if (!category) return true;
  const { ext } = googleDrive.splitNameAndExt(fileName);
  const lowerExt = ext.toLowerCase();
  if (category === 'other') {
    for (const set of Object.values(FILE_EXT_CATEGORIES)) {
      if (set.has(lowerExt)) return false;
    }
    return true;
  }
  const targetSet = FILE_EXT_CATEGORIES[category];
  if (!targetSet) return lowerExt === `.${category.replace(/^\./, '').toLowerCase()}`;
  return targetSet.has(lowerExt);
}

function getLocalDayKey(isoOrDate) {
  const d = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const USER_CACHE_TTL_MS = 1000 * 60 * 60 * 24; // 24 hours
const RETRY_DELAYS_MS = [2000, 5000, 15000];
const MAX_CONCURRENCY = 4;

function sanitizeSegment(input) {
  return (
    String(input || 'unknown')
      .replaceAll(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 12) || 'unknown'
  );
}

function resolveTempDir(saveDir, rootDir) {
  const parent = path.dirname(saveDir);
  if (parent && parent !== saveDir) {
    return path.join(parent, '.line_incoming_tmp');
  }
  return path.join(rootDir, '.incoming');
}

function moveFileAtomic(srcPath, destPath) {
  try {
    fs.renameSync(srcPath, destPath);
  } catch (err) {
    if (err.code === 'EXDEV') {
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

function buildTargetPath({ saveDir, organizeByMonth, messageId, sourceId, messageType, contentType, eventTimestamp }) {
  const date = eventTimestamp ? new Date(eventTimestamp) : new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const year = date.getFullYear();
  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  const hour = pad(date.getHours());
  const minute = pad(date.getMinutes());
  const second = pad(date.getSeconds());

  const folder = organizeByMonth ? path.join(saveDir, `${year}-${month}`) : saveDir;
  const mime = (contentType || '').split(';')[0].trim().toLowerCase();
  const ext = MIME_TO_EXT[mime] || (messageType === 'video' ? '.mp4' : '.jpg');
  const safeGroup = sanitizeSegment(sourceId).slice(-8);
  const safeMsgId = sanitizeSegment(messageId);
  const fileName = `${year}${month}${day}_${hour}${minute}${second}_${safeGroup}_${safeMsgId}${ext}`;

  return { folder, fileName, fullPath: path.join(folder, fileName) };
}

function getDiskInfo(targetDir) {
  try {
    let checkPath = targetDir;
    while (!fs.existsSync(checkPath)) {
      const parent = path.dirname(checkPath);
      if (parent === checkPath) break;
      checkPath = parent;
    }
    if (typeof fs.statfsSync !== 'function') return null;
    const stats = fs.statfsSync(checkPath);
    const totalBytes = Number(stats.bsize) * Number(stats.blocks);
    const freeBytes = Number(stats.bsize) * Number(stats.bavail);
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const usedPercent = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0;
    return { path: checkPath, totalBytes, freeBytes, usedBytes, usedPercent };
  } catch {
    return null;
  }
}

function createBotCore({ rootDir, dataDir, store, logger }) {
  const spoolDir = path.join(dataDir || path.join(rootDir, 'data'), 'file_spool');
  const stats = {
    startedAt: new Date().toISOString(),
    webhooksReceived: 0,
    lastWebhookAt: null,
    lastImageEventAt: null,
    eventsQueued: 0,
    savedCount: 0,
    duplicateSkipped: 0,
    ignoredCount: 0,
    failedCount: 0,
  };

  // Seed counters from persisted history on boot
  for (const entry of store.getAllHistory()) {
    if (entry.status === 'saved') stats.savedCount += 1;
    else if (entry.status === 'failed') stats.failedCount += 1;
    else if (entry.status === 'ignored') stats.ignoredCount += 1;
    if (entry.timestamp && (!stats.lastImageEventAt || entry.timestamp > stats.lastImageEventAt)) {
      stats.lastImageEventAt = entry.timestamp;
    }
  }

  const inFlightIds = new Set();
  const downloadQueue = [];
  let activeWorkers = 0;

  // Serialized file upload queue to guarantee collision-free filename handling on Google Drive
  const fileInFlightIds = new Set();
  const reservedFileNamesLower = new Set();
  const fileUploadQueue = [];
  let fileWorkerActive = false;

  // Short cache for Google Drive file listings
  let driveListCache = { fetchedAt: 0, folderId: '', items: [], error: '' };

  function invalidateDriveCache() {
    driveListCache = { fetchedAt: 0, folderId: '', items: [], error: '' };
  }

  function isDriveReady(cfg = store.getConfig()) {
    return Boolean(cfg.googleClientId && cfg.googleClientSecret && cfg.googleRefreshToken);
  }

  async function getDriveAccessToken(cfg = store.getConfig()) {
    return googleDrive.refreshAccessToken({
      clientId: cfg.googleClientId,
      clientSecret: cfg.googleClientSecret,
      refreshToken: cfg.googleRefreshToken,
    });
  }

  function getGroupDisplayName(groupId) {
    const grp = store.getGroup(groupId);
    return grp && grp.groupName ? grp.groupName : '';
  }

  function getUserDisplayName(sourceType, sourceId, userId) {
    if (!userId) return '';
    const cacheKey = sourceType === 'group' ? `${sourceId}:${userId}` : userId;
    const usr = store.getUser(cacheKey);
    return usr && usr.displayName ? usr.displayName : '';
  }

  function saveLocalCopyIfEnabled(buffer, storedFileName, eventTimestamp) {
    const cfg = store.getConfig();
    if (!cfg.keepLocalFileCopy) return '';
    const baseDir = path.resolve(rootDir, String(cfg.filesSaveDir || './files').trim());
    const d = eventTimestamp ? new Date(eventTimestamp) : new Date();
    const folder = cfg.organizeByMonth
      ? path.join(baseDir, `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`)
      : baseDir;
    ensureDir(folder);
    const existing = new Set(
      fs.readdirSync(folder).map((n) => n.toLowerCase())
    );
    const { fileName } = googleDrive.pickUniqueFileName(storedFileName, existing);
    const dest = path.join(folder, fileName);
    const tmp = `${dest}.${Date.now()}.part`;
    fs.writeFileSync(tmp, buffer);
    moveFileAtomic(tmp, dest);
    return dest;
  }

  async function processFileEvent(event, { reuseSpoolOnly = false } = {}) {
    const cfg = store.getConfig();
    const messageId = event.message.id;
    const source = event.source || {};
    const sourceType = source.type || 'unknown';
    const sourceId = source.groupId || source.roomId || source.userId || 'unknown';
    const userId = source.userId || '';
    const eventIso = event.timestamp
      ? new Date(event.timestamp).toISOString()
      : new Date().toISOString();

    const prev = store.getFileRecord(messageId);
    const originalFileName = googleDrive.sanitizeFileName(
      event.message.fileName || (prev && prev.originalFileName) || `file_${messageId}`,
      messageId
    );
    const prevAttempts = prev ? prev.attempts || 0 : 0;
    const maxBytes = Math.max(1, Number(cfg.maxFileSizeMb) || 50) * 1024 * 1024;
    const spoolPath = (prev && prev.localSpoolPath) || path.join(spoolDir, `${sanitizeSegment(messageId)}.bin`);

    let buffer = null;
    let contentType = (prev && prev.contentType) || '';
    let reservedName = '';

    fileInFlightIds.add(messageId);
    try {
      // 1. Read from local spool if available (for retries), otherwise download from LINE
      if (fs.existsSync(spoolPath)) {
        buffer = fs.readFileSync(spoolPath);
      } else if (!reuseSpoolOnly) {
        const downloaded = await lineApi.downloadLineMedia(messageId, cfg.channelAccessToken, 120000);
        buffer = downloaded.buffer;
        contentType = downloaded.contentType || '';
        ensureDir(spoolDir);
        fs.writeFileSync(spoolPath, buffer);
      } else {
        throw new Error('ไม่พบไฟล์ชั่วคราวในเครื่อง และไม่สามารถดาวน์โหลดซ้ำได้');
      }

      if (buffer.length > maxBytes) {
        throw new Error(
          `ไฟล์มีขนาด ${(buffer.length / (1024 * 1024)).toFixed(1)} MB เกินขีดจำกัด ${cfg.maxFileSizeMb || 50} MB`
        );
      }

      const extMime = getContentTypeFromPath(originalFileName, '');
      const mimeType =
        extMime && extMime !== 'application/octet-stream'
          ? extMime
          : (contentType || '').split(';')[0].trim() || 'application/octet-stream';

      // 2. Fetch readable group & sender names before Drive upload so appProperties are rich
      await Promise.allSettled([
        enrichGroupIfNeeded(sourceId, sourceType),
        enrichUserIfNeeded(sourceType, sourceId, userId),
      ]);
      const groupName = getGroupDisplayName(sourceId);
      const senderName = getUserDisplayName(sourceType, sourceId, userId);

      // 3. Ensure Google Drive is configured
      if (!isDriveReady(cfg)) {
        throw new Error('ยังไม่ได้เชื่อมต่อ Google Drive ในหน้าตั้งค่า Admin');
      }

      const accessToken = await getDriveAccessToken(cfg);
      const folderId = cfg.googleDriveFolderId || '';

      // 4. Deduplicate filename against Google Drive folder + in-flight reservations
      const existingNames = await googleDrive.listFileNamesInFolder({ accessToken, folderId });
      for (const name of reservedFileNamesLower) existingNames.add(name);
      const { fileName: storedFileName, isRenamed } = googleDrive.pickUniqueFileName(
        originalFileName,
        existingNames
      );
      reservedName = storedFileName.toLowerCase();
      reservedFileNamesLower.add(reservedName);

      // 5. Upload to Google Drive with metadata in appProperties
      const uploaded = await googleDrive.uploadFileMultipart({
        accessToken,
        fileName: storedFileName,
        mimeType,
        buffer,
        folderId,
        appProperties: {
          messageId,
          groupId: sourceId,
          groupName,
          senderName,
          originalFileName,
          sentAt: eventIso,
        },
      });

      // 6. Optional local archive copy, then remove spool file to save server disk space
      saveLocalCopyIfEnabled(buffer, storedFileName, event.timestamp);
      if (fs.existsSync(spoolPath)) {
        try {
          fs.unlinkSync(spoolPath);
        } catch {
          // Non-fatal
        }
      }

      invalidateDriveCache();

      store.upsertFileRecord({
        messageId,
        type: 'file',
        sourceType,
        groupId: sourceId,
        groupName,
        userId,
        senderName,
        originalFileName,
        storedFileName: uploaded.name || storedFileName,
        isRenamed: Boolean(isRenamed),
        driveFileId: uploaded.id || '',
        webViewLink: uploaded.webViewLink || '',
        mimeType: uploaded.mimeType || mimeType,
        bytes: Number(uploaded.size) || buffer.length,
        timestamp: eventIso,
        status: 'saved',
        attempts: prevAttempts + 1,
        localSpoolPath: '',
        lastError: '',
        savedAt: new Date().toISOString(),
      });

      store.touchGroup(sourceId, sourceType, {
        lastSeenAt: new Date().toISOString(),
      });

      logger.log('INFO', 'Uploaded file to Google Drive', {
        originalFileName,
        storedFileName: uploaded.name || storedFileName,
        isRenamed,
        driveFileId: uploaded.id,
        bytes: buffer.length,
        groupId: sourceId,
      });

      return {
        ok: true,
        messageId,
        originalFileName,
        storedFileName: uploaded.name || storedFileName,
        isRenamed,
        driveFileId: uploaded.id,
      };
    } catch (err) {
      store.upsertFileRecord({
        messageId,
        type: 'file',
        sourceType,
        groupId: sourceId,
        groupName: getGroupDisplayName(sourceId),
        userId,
        senderName: getUserDisplayName(sourceType, sourceId, userId),
        originalFileName,
        storedFileName: (prev && prev.storedFileName) || '',
        isRenamed: Boolean(prev && prev.isRenamed),
        driveFileId: (prev && prev.driveFileId) || '',
        mimeType: contentType || getContentTypeFromPath(originalFileName, 'application/octet-stream'),
        bytes: buffer ? buffer.length : Number(event.message.fileSize) || 0,
        timestamp: eventIso,
        status: 'failed',
        attempts: prevAttempts + 1,
        localSpoolPath: fs.existsSync(spoolPath) ? spoolPath : '',
        lastError: err.message,
        retriedAt: new Date().toISOString(),
      });
      store.touchGroup(sourceId, sourceType, { lastSeenAt: new Date().toISOString() });
      logger.log('ERROR', `Failed to backup file ${originalFileName} (${messageId})`, {
        error: err.message,
        hasLocalSpool: fs.existsSync(spoolPath),
      });
      return { ok: false, messageId, originalFileName, error: err.message };
    } finally {
      if (reservedName) reservedFileNamesLower.delete(reservedName);
      fileInFlightIds.delete(messageId);
    }
  }

  function pumpFileQueue() {
    if (fileWorkerActive || fileUploadQueue.length === 0) return;
    fileWorkerActive = true;
    const nextEvent = fileUploadQueue.shift();
    processFileEvent(nextEvent)
      .catch((err) => {
        logger.log('ERROR', 'Unexpected file worker error', { error: err.message });
      })
      .finally(() => {
        fileWorkerActive = false;
        pumpFileQueue();
      });
  }

  async function retryFailedFiles(messageId) {
    const cfg = store.getConfig();
    if (!isDriveReady(cfg)) {
      throw new Error('ยังไม่ได้เชื่อมต่อ Google Drive ในหน้าตั้งค่า Admin');
    }

    const targets = messageId
      ? [store.getFileRecord(messageId)].filter((e) => e && e.status === 'failed')
      : store.getAllFileRecords().filter((e) => e.status === 'failed');

    const results = [];
    let succeeded = 0;
    let failed = 0;

    for (const entry of targets) {
      if (fileInFlightIds.has(entry.messageId)) continue;
      const syntheticEvent = {
        type: 'message',
        timestamp: entry.timestamp ? new Date(entry.timestamp).getTime() : Date.now(),
        source: {
          type: entry.sourceType || 'group',
          groupId: entry.sourceType === 'group' ? entry.groupId : undefined,
          roomId: entry.sourceType === 'room' ? entry.groupId : undefined,
          userId: entry.userId || undefined,
        },
        message: {
          id: entry.messageId,
          type: 'file',
          fileName: entry.originalFileName || `file_${entry.messageId}`,
          fileSize: entry.bytes || 0,
        },
      };
      const outcome = await processFileEvent(syntheticEvent);
      if (outcome.ok) succeeded += 1;
      else failed += 1;
      results.push(outcome);
    }

    return { attempted: targets.length, succeeded, failed, results };
  }

  async function fetchDriveFilesCached({ forceRefresh = false } = {}) {
    const cfg = store.getConfig();
    if (!isDriveReady(cfg)) {
      return { driveConfigured: false, items: [], cachedAt: null, error: '' };
    }
    const folderId = cfg.googleDriveFolderId || '';
    const isFresh =
      !forceRefresh &&
      driveListCache.folderId === folderId &&
      Date.now() - driveListCache.fetchedAt < DRIVE_CACHE_TTL_MS &&
      !driveListCache.error;

    if (isFresh) {
      return {
        driveConfigured: true,
        items: driveListCache.items,
        cachedAt: new Date(driveListCache.fetchedAt).toISOString(),
        error: '',
      };
    }

    try {
      const accessToken = await getDriveAccessToken(cfg);
      const rawFiles = await googleDrive.listBotFiles({ accessToken, folderId });
      driveListCache = {
        fetchedAt: Date.now(),
        folderId,
        items: rawFiles,
        error: '',
      };
      return {
        driveConfigured: true,
        items: rawFiles,
        cachedAt: new Date(driveListCache.fetchedAt).toISOString(),
        error: '',
      };
    } catch (err) {
      driveListCache = {
        fetchedAt: Date.now(),
        folderId,
        items: [],
        error: err.message,
      };
      return {
        driveConfigured: true,
        items: [],
        cachedAt: null,
        error: err.message,
      };
    }
  }

  async function queryDriveFiles({
    q = '',
    sender = '',
    groupId = '',
    ext = '',
    dateFrom = '',
    dateTo = '',
    status = '',
    limit = 50,
    offset = 0,
    forceRefresh = false,
    publicView = false,
  } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const driveRes = await fetchDriveFilesCached({ forceRefresh });

    const localRecords = store.getAllFileRecords();
    const localByDriveId = new Map();
    for (const rec of localRecords) {
      if (rec.driveFileId) localByDriveId.set(rec.driveFileId, rec);
    }

    const combined = [];
    const seenDriveIds = new Set();

    // 1. Source of truth: live files fetched directly from Google Drive
    for (const df of driveRes.items) {
      seenDriveIds.add(df.id);
      const props = df.appProperties || {};
      const local = localByDriveId.get(df.id) || null;
      const gId = (local && local.groupId) || props.groupId || '';
      const grpName =
        (local && local.groupName) || getGroupDisplayName(gId) || props.groupName || '';
      const sName = (local && local.senderName) || props.senderName || '';
      const origName = (local && local.originalFileName) || props.originalFileName || df.name || '';
      const storedName = df.name || (local && local.storedFileName) || '';
      const sentAt = (local && local.timestamp) || props.sentAt || df.createdTime || '';
      const isRenamed =
        Boolean(local && local.isRenamed) ||
        Boolean(origName && storedName && origName.toLowerCase() !== storedName.toLowerCase());

      const item = {
        messageId: (local && local.messageId) || props.messageId || '',
        driveFileId: df.id,
        originalFileName: origName,
        storedFileName: storedName,
        isRenamed,
        mimeType: df.mimeType || (local && local.mimeType) || 'application/octet-stream',
        bytes: Number(df.size) || (local && local.bytes) || 0,
        groupId: gId,
        groupName: grpName,
        senderName: sName,
        timestamp: sentAt,
        status: 'saved',
      };
      if (!publicView) {
        item.webViewLink = df.webViewLink || (local && local.webViewLink) || '';
        item.attempts = local ? local.attempts || 1 : 1;
        item.hasLocalSpool = false;
        item.lastError = '';
      }
      combined.push(item);
    }

    // 2. Include failed/ignored local records (and saved records only if Drive listing errored)
    for (const rec of localRecords) {
      if (rec.status === 'saved' && (!driveRes.error || seenDriveIds.has(rec.driveFileId))) {
        continue;
      }
      const grpName = rec.groupName || getGroupDisplayName(rec.groupId) || '';
      const item = {
        messageId: rec.messageId,
        driveFileId: rec.driveFileId || '',
        originalFileName: rec.originalFileName || rec.storedFileName || rec.messageId,
        storedFileName: rec.storedFileName || '',
        isRenamed: Boolean(rec.isRenamed),
        mimeType: rec.mimeType || 'application/octet-stream',
        bytes: Number(rec.bytes) || 0,
        groupId: rec.groupId || '',
        groupName: grpName,
        senderName: rec.senderName || '',
        timestamp: rec.timestamp || rec.recordedAt || '',
        status: rec.status || 'failed',
      };
      if (!publicView) {
        item.webViewLink = rec.webViewLink || '';
        item.attempts = rec.attempts || 0;
        item.hasLocalSpool = Boolean(rec.localSpoolPath && fs.existsSync(rec.localSpoolPath));
        item.lastError = rec.lastError || '';
      }
      combined.push(item);
    }

    // Sort newest first
    combined.sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));

    // Build summary & filter facet options
    const todayKey = getLocalDayKey(new Date());
    let totalSaved = 0;
    let todaySaved = 0;
    let totalFailed = 0;
    let totalIgnored = 0;
    let lastFileAt = null;
    const groupMap = new Map();
    const senderSet = new Set();

    for (const item of combined) {
      if (item.status === 'saved') {
        totalSaved += 1;
        if (getLocalDayKey(item.timestamp) === todayKey) todaySaved += 1;
      } else if (item.status === 'failed') {
        totalFailed += 1;
      } else if (item.status === 'ignored') {
        totalIgnored += 1;
      }
      if (item.timestamp && (!lastFileAt || item.timestamp > lastFileAt)) {
        lastFileAt = item.timestamp;
      }
      if (item.groupId && !groupMap.has(item.groupId)) {
        groupMap.set(item.groupId, {
          groupId: item.groupId,
          groupName: item.groupName || '',
        });
      }
      if (item.senderName) senderSet.add(item.senderName);
    }

    // Apply filters
    const qLower = String(q || '').trim().toLowerCase();
    const senderLower = String(sender || '').trim().toLowerCase();
    const filtered = combined.filter((item) => {
      if (groupId && item.groupId !== groupId) return false;
      if (status && item.status !== status) return false;
      if (ext && !matchesFileCategory(item.storedFileName || item.originalFileName, ext)) {
        return false;
      }
      if (dateFrom || dateTo) {
        const dayKey = getLocalDayKey(item.timestamp);
        if (dateFrom && dayKey < dateFrom) return false;
        if (dateTo && dayKey > dateTo) return false;
      }
      if (senderLower) {
        const sn = String(item.senderName || '').toLowerCase();
        if (!sn.includes(senderLower)) return false;
      }
      if (qLower) {
        const hay = [item.storedFileName, item.originalFileName, item.groupName, item.senderName]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(qLower)) return false;
      }
      return true;
    });

    return {
      driveConfigured: driveRes.driveConfigured,
      driveError: driveRes.error || '',
      cachedAt: driveRes.cachedAt,
      summary: { totalSaved, todaySaved, totalFailed, totalIgnored, lastFileAt },
      groups: Array.from(groupMap.values()),
      senders: Array.from(senderSet).sort((a, b) => a.localeCompare(b, 'th')),
      total: filtered.length,
      limit: safeLimit,
      offset: safeOffset,
      items: filtered.slice(safeOffset, safeOffset + safeLimit),
    };
  }

  async function verifyAndGetDriveDownload(driveFileId) {
    const cfg = store.getConfig();
    if (!isDriveReady(cfg)) {
      const err = new Error('ยังไม่ได้เชื่อมต่อ Google Drive');
      err.statusCode = 503;
      throw err;
    }
    const accessToken = await getDriveAccessToken(cfg);
    const meta = await googleDrive.getFileMeta({ accessToken, fileId: driveFileId });
    if (meta.trashed) {
      const err = new Error('ไฟล์นี้ถูกลบไปแล้ว');
      err.statusCode = 404;
      throw err;
    }

    const folderId = cfg.googleDriveFolderId || '';
    const isBotFile = meta.appProperties && meta.appProperties.source === 'linebot';
    const isInBotFolder = folderId && Array.isArray(meta.parents) && meta.parents.includes(folderId);
    const isInLocalRecords = Boolean(store.getFileRecordByDriveId(driveFileId));
    if (!isBotFile && !isInBotFolder && !isInLocalRecords) {
      const err = new Error('ไม่อนุญาตให้เข้าถึงไฟล์นี้นอกโฟลเดอร์ระบบ');
      err.statusCode = 403;
      throw err;
    }

    const streamRes = await googleDrive.downloadFileStream({ accessToken, fileId: driveFileId });
    return { meta, streamRes };
  }

  function resolveSafeMediaPath(relativePath) {
    if (!relativePath) return null;
    const saveDir = path.resolve(store.getResolvedSaveDir());
    const fullPath = path.resolve(saveDir, relativePath);
    const prefix = saveDir.endsWith(path.sep) ? saveDir : saveDir + path.sep;
    if (!fullPath.startsWith(prefix)) return null;
    return fullPath;
  }

  function checkFileExists(entry) {
    if (!entry || entry.status !== 'saved' || !entry.relativePath) return false;
    const fullPath = resolveSafeMediaPath(entry.relativePath);
    if (!fullPath) return false;
    try {
      const st = fs.statSync(fullPath);
      return st.isFile() && st.size > 0;
    } catch {
      return false;
    }
  }

  async function enrichGroupIfNeeded(sourceId, sourceType) {
    if (!sourceId || sourceType !== 'group') return;
    const cfg = store.getConfig();
    if (!cfg.channelAccessToken) return;
    const existing = store.getGroup(sourceId);
    const stale =
      !existing ||
      !existing.summarySyncedAt ||
      Date.now() - new Date(existing.summarySyncedAt).getTime() > USER_CACHE_TTL_MS;
    if (!stale) return;
    await syncGroupById(sourceId);
  }

  async function enrichUserIfNeeded(sourceType, sourceId, userId) {
    if (!userId) return;
    const cfg = store.getConfig();
    if (!cfg.channelAccessToken) return;
    const cacheKey = sourceType === 'group' ? `${sourceId}:${userId}` : userId;
    const existing = store.getUser(cacheKey);
    if (
      existing &&
      existing.fetchedAt &&
      Date.now() - new Date(existing.fetchedAt).getTime() < USER_CACHE_TTL_MS
    ) {
      return;
    }
    try {
      const profile =
        sourceType === 'group' && sourceId
          ? await lineApi.getGroupMemberProfile(sourceId, userId, cfg.channelAccessToken)
          : await lineApi.getUserProfile(userId, cfg.channelAccessToken);
      store.setUser(cacheKey, {
        userId,
        groupId: sourceId || '',
        displayName: profile.displayName || '',
        pictureUrl: profile.pictureUrl || '',
      });
    } catch {
      // Best-effort only (member may have left group or privacy blocked)
    }
  }

  async function syncGroupById(groupId) {
    const cfg = store.getConfig();
    if (!cfg.channelAccessToken) {
      throw new Error('ยังไม่ได้ตั้งค่า LINE Channel Access Token');
    }
    const existing = store.getGroup(groupId);
    if (existing && existing.sourceType && existing.sourceType !== 'group') {
      return existing;
    }
    try {
      const summary = await lineApi.getGroupSummary(groupId, cfg.channelAccessToken);
      let memberCount = existing ? existing.memberCount : null;
      try {
        const countRes = await lineApi.getGroupMemberCount(groupId, cfg.channelAccessToken);
        if (typeof countRes.count === 'number') memberCount = countRes.count;
      } catch {
        // Optional endpoint failure should not fail summary sync
      }
      return store.touchGroup(groupId, 'group', {
        groupName: summary.groupName || '',
        pictureUrl: summary.pictureUrl || '',
        memberCount,
        summarySyncedAt: new Date().toISOString(),
        syncError: '',
      });
    } catch (err) {
      store.touchGroup(groupId, 'group', {
        summarySyncedAt: new Date().toISOString(),
        syncError: err.message,
      });
      throw err;
    }
  }

  async function syncAllGroups() {
    const allGroups = store.getAllGroups().filter((g) => g.sourceType === 'group');
    const results = [];
    let synced = 0;
    let failed = 0;
    for (const g of allGroups) {
      try {
        const updated = await syncGroupById(g.groupId);
        synced += 1;
        results.push({ groupId: g.groupId, ok: true, groupName: updated.groupName });
      } catch (err) {
        failed += 1;
        results.push({ groupId: g.groupId, ok: false, error: err.message });
      }
    }
    logger.log('INFO', 'Synced group names', { total: allGroups.length, synced, failed });
    return { total: allGroups.length, synced, failed, results };
  }

  async function downloadAndSave(event, { maxAttempts = RETRY_DELAYS_MS.length + 1 } = {}) {
    const cfg = store.getConfig();
    const messageId = event.message.id;
    const messageType = event.message.type;
    const source = event.source || {};
    const sourceType = source.type || 'unknown';
    const sourceId = source.groupId || source.roomId || source.userId || 'unknown';
    const userId = source.userId || '';
    const eventIso = event.timestamp
      ? new Date(event.timestamp).toISOString()
      : new Date().toISOString();

    const prevEntry = store.getHistoryEntry(messageId);
    const wasFailed = Boolean(prevEntry && prevEntry.status === 'failed');
    const prevAttempts = prevEntry ? prevEntry.attempts || 0 : 0;

    inFlightIds.add(messageId);
    let lastError = null;
    let attemptCount = 0;

    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        attemptCount = attempt;
        try {
          const { buffer, contentType } = await lineApi.downloadLineMedia(
            messageId,
            cfg.channelAccessToken
          );

          const saveDir = store.getResolvedSaveDir();
          const tempDir = resolveTempDir(saveDir, rootDir);
          const { folder, fileName, fullPath } = buildTargetPath({
            saveDir,
            organizeByMonth: cfg.organizeByMonth,
            messageId,
            sourceId,
            messageType,
            contentType,
            eventTimestamp: event.timestamp,
          });

          ensureDir(tempDir);
          ensureDir(folder);

          const tempPath = path.join(tempDir, `${messageId}_${Date.now()}.part`);
          fs.writeFileSync(tempPath, buffer);
          moveFileAtomic(tempPath, fullPath);

          const relativePath = path.relative(saveDir, fullPath).replaceAll('\\', '/');
          store.upsertHistory({
            messageId,
            type: messageType,
            sourceType,
            groupId: sourceId,
            userId,
            timestamp: eventIso,
            status: 'saved',
            fileName,
            relativePath,
            bytes: buffer.length,
            contentType,
            attempts: prevAttempts + attempt,
            lastError: '',
            savedAt: new Date().toISOString(),
          });

          store.touchGroup(sourceId, sourceType, {
            lastSeenAt: new Date().toISOString(),
            lastImageAt: eventIso,
          });

          if (wasFailed) {
            stats.failedCount = Math.max(0, stats.failedCount - 1);
          }
          stats.savedCount += 1;

          logger.log('INFO', `Saved ${messageType}`, {
            file: relativePath,
            bytes: buffer.length,
            contentType,
            sourceType,
            sourceId,
          });

          // Fetch readable group & sender names asynchronously without blocking queue
          enrichGroupIfNeeded(sourceId, sourceType).catch(() => {});
          enrichUserIfNeeded(sourceType, sourceId, userId).catch(() => {});

          return { ok: true, messageId, fileName, relativePath, bytes: buffer.length };
        } catch (err) {
          lastError = err;
          const status = err.statusCode;
          const isRetryable = !status || status >= 500 || status === 429;
          if (!isRetryable || attempt === maxAttempts) break;
          const delay = RETRY_DELAYS_MS[attempt - 1] || 5000;
          logger.log('WARN', `Retrying download for ${messageId} (attempt ${attempt}/${maxAttempts})`, {
            delayMs: delay,
            error: err.message,
          });
          await sleep(delay);
        }
      }

      if (!wasFailed) stats.failedCount += 1;
      store.upsertHistory({
        messageId,
        type: messageType,
        sourceType,
        groupId: sourceId,
        userId,
        timestamp: eventIso,
        status: 'failed',
        attempts: prevAttempts + attemptCount,
        lastError: lastError ? lastError.message : 'Unknown error',
        retriedAt: new Date().toISOString(),
      });
      store.touchGroup(sourceId, sourceType, { lastSeenAt: new Date().toISOString() });

      logger.log('ERROR', `Failed to save ${messageType} ${messageId}`, {
        sourceId,
        error: lastError ? lastError.message : 'Unknown error',
      });

      return {
        ok: false,
        messageId,
        error: lastError ? lastError.message : 'Unknown error',
      };
    } finally {
      inFlightIds.delete(messageId);
    }
  }

  function pumpQueue() {
    while (activeWorkers < MAX_CONCURRENCY && downloadQueue.length > 0) {
      const nextEvent = downloadQueue.shift();
      activeWorkers += 1;
      downloadAndSave(nextEvent)
        .catch((err) => {
          logger.log('ERROR', 'Unexpected worker error', { error: err.message });
        })
        .finally(() => {
          activeWorkers -= 1;
          pumpQueue();
        });
    }
  }

  function handleWebhookEvents(events) {
    stats.webhooksReceived += 1;
    stats.lastWebhookAt = new Date().toISOString();

    const cfg = store.getConfig();
    const allowedSet = new Set(cfg.allowedGroupIds || []);

    for (const event of events) {
      if (!event) continue;
      const source = event.source || {};
      const sourceType = source.type || 'unknown';
      const sourceId = source.groupId || source.roomId || source.userId || '';

      if (event.type === 'join') {
        store.touchGroup(sourceId, sourceType, { lastSeenAt: new Date().toISOString() });
        enrichGroupIfNeeded(sourceId, sourceType).catch(() => {});
        logger.log('INFO', 'Bot joined chat', { sourceType, sourceId });
        continue;
      }

      if (event.type !== 'message' || !event.message) continue;

      const msgType = event.message.type;
      const isImage = msgType === 'image';
      const isVideo = msgType === 'video' && Boolean(cfg.saveVideos);
      const isFile = msgType === 'file' && cfg.saveFilesEnabled !== false;

      if (sourceId) {
        store.touchGroup(sourceId, sourceType, { lastSeenAt: new Date().toISOString() });
      }

      if (!isImage && !isVideo && !isFile) {
        stats.ignoredCount += 1;
        continue;
      }

      const eventIso = event.timestamp
        ? new Date(event.timestamp).toISOString()
        : new Date().toISOString();
      if (isImage || isVideo) {
        stats.lastImageEventAt = eventIso;
      }

      const messageId = event.message.id;

      if (allowedSet.size > 0 && !allowedSet.has(sourceId)) {
        stats.ignoredCount += 1;
        if (isFile) {
          store.upsertFileRecord({
            messageId,
            type: 'file',
            sourceType,
            groupId: sourceId,
            groupName: getGroupDisplayName(sourceId),
            userId: source.userId || '',
            senderName: getUserDisplayName(sourceType, sourceId, source.userId || ''),
            originalFileName: googleDrive.sanitizeFileName(event.message.fileName || `file_${messageId}`, messageId),
            timestamp: eventIso,
            bytes: Number(event.message.fileSize) || 0,
            status: 'ignored',
            lastError: 'กลุ่มนี้ถูกปิดการรับไฟล์/รูปภาพ',
          });
        } else {
          store.upsertHistory({
            messageId,
            type: msgType,
            sourceType,
            groupId: sourceId,
            userId: source.userId || '',
            timestamp: eventIso,
            status: 'ignored',
            lastError: 'กลุ่มนี้ถูกปิดการรับรูปภาพ',
          });
        }
        enrichGroupIfNeeded(sourceId, sourceType).catch(() => {});
        logger.log('INFO', 'Ignored message from non-allowed source', {
          sourceType,
          sourceId,
          messageId,
          msgType,
        });
        continue;
      }

      if (isFile) {
        if (store.hasSavedFileMessage(messageId) || fileInFlightIds.has(messageId)) {
          stats.duplicateSkipped += 1;
          logger.log('INFO', 'Skipped duplicate file message', { messageId });
          continue;
        }
        fileInFlightIds.add(messageId);
        fileUploadQueue.push(event);
        stats.eventsQueued += 1;
        pumpFileQueue();
        continue;
      }

      if (store.hasSavedMessage(messageId) || inFlightIds.has(messageId)) {
        stats.duplicateSkipped += 1;
        logger.log('INFO', 'Skipped duplicate message', { messageId });
        continue;
      }

      inFlightIds.add(messageId);
      downloadQueue.push(event);
      stats.eventsQueued += 1;
    }

    pumpQueue();
  }

  async function retryFailed(messageId) {
    const cfg = store.getConfig();
    if (!cfg.channelAccessToken) {
      throw new Error('ยังไม่ได้ตั้งค่า LINE Channel Access Token');
    }

    const targets = messageId
      ? [store.getHistoryEntry(messageId)].filter((e) => e && e.status === 'failed')
      : store.getAllHistory().filter((e) => e.status === 'failed');

    const results = [];
    let succeeded = 0;
    let failed = 0;

    for (const entry of targets) {
      if (inFlightIds.has(entry.messageId)) continue;
      const syntheticEvent = {
        type: 'message',
        timestamp: entry.timestamp ? new Date(entry.timestamp).getTime() : Date.now(),
        source: {
          type: entry.sourceType || 'group',
          groupId: entry.sourceType === 'group' ? entry.groupId : undefined,
          roomId: entry.sourceType === 'room' ? entry.groupId : undefined,
          userId: entry.userId || undefined,
        },
        message: {
          id: entry.messageId,
          type: entry.type || 'image',
        },
      };
      const outcome = await downloadAndSave(syntheticEvent, { maxAttempts: 1 });
      if (outcome.ok) succeeded += 1;
      else failed += 1;
      results.push(outcome);
    }

    return { attempted: targets.length, succeeded, failed, results };
  }

  async function checkSystem() {
    const cfg = store.getConfig();
    const saveDir = store.getResolvedSaveDir();
    const warnings = [];

    // 1. Check LINE API connection
    let lineApiStatus = { ok: false, error: 'ยังไม่ได้ตั้งค่า Channel Access Token', botInfo: null };
    if (cfg.channelAccessToken) {
      try {
        const info = await lineApi.getBotInfo(cfg.channelAccessToken);
        const botInfo = {
          userId: info.userId || '',
          basicId: info.basicId || '',
          displayName: info.displayName || '',
          pictureUrl: info.pictureUrl || '',
          checkedAt: new Date().toISOString(),
        };
        store.updateConfig({ botInfo });
        lineApiStatus = { ok: true, error: '', botInfo };
      } catch (err) {
        lineApiStatus = { ok: false, error: err.message, botInfo: null };
        warnings.push(`เชื่อมต่อ LINE API ไม่ได้: ${err.message}`);
      }
    } else {
      warnings.push('ยังไม่ได้ตั้งค่า LINE Channel Access Token');
    }

    if (!cfg.channelSecret) {
      warnings.push('ยังไม่ได้ตั้งค่า LINE Channel Secret');
    }

    // 2. Check save directory accessibility & disk space
    let saveDirExists = fs.existsSync(saveDir);
    let saveDirWritable = false;
    try {
      ensureDir(saveDir);
      saveDirExists = true;
      fs.accessSync(saveDir, fs.constants.W_OK);
      saveDirWritable = true;
    } catch (err) {
      warnings.push(`ไม่สามารถเขียนไฟล์ลงโฟลเดอร์ ${saveDir}: ${err.message}`);
    }

    const disk = getDiskInfo(saveDir);
    if (disk && disk.totalBytes > 0) {
      const freePct = (disk.freeBytes / disk.totalBytes) * 100;
      if (freePct < 10) {
        warnings.push(`พื้นที่ว่างดิสก์เหลือน้อย (${freePct.toFixed(1)}%)`);
      }
    }

    // 3. Scan saved media integrity
    const allHistory = store.getAllHistory();
    let totalSavedEntries = 0;
    let missingFiles = 0;
    let emptyFiles = 0;
    let totalBytes = 0;
    const missingSamples = [];

    for (const entry of allHistory) {
      if (entry.status !== 'saved') continue;
      totalSavedEntries += 1;
      const fullPath = resolveSafeMediaPath(entry.relativePath);
      if (!fullPath || !fs.existsSync(fullPath)) {
        missingFiles += 1;
        if (missingSamples.length < 5) missingSamples.push(entry.relativePath || entry.fileName);
        continue;
      }
      try {
        const st = fs.statSync(fullPath);
        if (st.size === 0) emptyFiles += 1;
        else totalBytes += st.size;
      } catch {
        missingFiles += 1;
      }
    }

    const failedEntries = allHistory.filter((e) => e.status === 'failed').length;
    const failedFiles = store.getAllFileRecords().filter((f) => f.status === 'failed').length;
    if (failedEntries > 0) {
      warnings.push(`มีรูปที่ดาวน์โหลดไม่สำเร็จค้างอยู่ ${failedEntries} รายการ`);
    }
    if (failedFiles > 0) {
      warnings.push(`มีไฟล์ที่อัปโหลดขึ้น Google Drive ไม่สำเร็จค้างอยู่ ${failedFiles} รายการ`);
    }
    if (missingFiles > 0) {
      warnings.push(`ไม่พบไฟล์จริงบนดิสก์ ${missingFiles} ไฟล์ (อาจถูกย้ายหรือลบไปแล้ว)`);
    }
    if (emptyFiles > 0) {
      warnings.push(`พบไฟล์ขนาด 0 ไบต์ ${emptyFiles} ไฟล์`);
    }

    let driveStatus = { ok: false, configured: isDriveReady(cfg), email: cfg.googleUserEmail || '', error: '' };
    if (isDriveReady(cfg)) {
      try {
        const token = await getDriveAccessToken(cfg);
        const about = await googleDrive.getAboutUser(token);
        driveStatus = {
          ok: true,
          configured: true,
          email: about.user?.emailAddress || cfg.googleUserEmail || '',
          error: '',
        };
      } catch (err) {
        driveStatus.error = err.message;
        warnings.push(`เชื่อมต่อ Google Drive ไม่ได้: ${err.message}`);
      }
    }

    const report = {
      checkedAt: new Date().toISOString(),
      ok: warnings.length === 0,
      warnings,
      lineApi: lineApiStatus,
      googleDrive: driveStatus,
      storage: {
        saveDir,
        exists: saveDirExists,
        writable: saveDirWritable,
        disk,
      },
      integrity: {
        totalSavedEntries,
        missingFiles,
        emptyFiles,
        totalBytes,
        missingSamples,
        failedEntries,
        failedFiles,
      },
      webhook: {
        lastWebhookAt: stats.lastWebhookAt,
        lastImageEventAt: stats.lastImageEventAt,
        queuePending: downloadQueue.length + fileUploadQueue.length,
        activeDownloads: activeWorkers + (fileWorkerActive ? 1 : 0),
      },
    };

    logger.log('INFO', 'System health check executed', {
      ok: report.ok,
      warnings: warnings.length,
      missingFiles,
      failedEntries,
    });

    return report;
  }

  function getOverview() {
    const cfg = store.getConfig();
    const allHistory = store.getAllHistory();
    const now = new Date();
    const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

    let todaySaved = 0;
    let totalSaved = 0;
    let totalFailed = 0;
    let totalIgnored = 0;

    for (const entry of allHistory) {
      if (entry.status === 'saved') {
        totalSaved += 1;
        const d = new Date(entry.timestamp || entry.recordedAt);
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        if (key === todayKey) todaySaved += 1;
      } else if (entry.status === 'failed') {
        totalFailed += 1;
      } else if (entry.status === 'ignored') {
        totalIgnored += 1;
      }
    }

    const saveDir = store.getResolvedSaveDir();
    const allFiles = store.getAllFileRecords();
    const totalFilesSaved = allFiles.filter((f) => f.status === 'saved').length;
    const totalFilesFailed = allFiles.filter((f) => f.status === 'failed').length;

    return {
      ok: true,
      uptimeSeconds: Math.floor(process.uptime()),
      startedAt: stats.startedAt,
      isLineConfigured: Boolean(cfg.channelSecret && cfg.channelAccessToken),
      isDriveConfigured: isDriveReady(cfg),
      googleUserEmail: cfg.googleUserEmail || '',
      googleDriveFolderName: cfg.googleDriveFolderName || '',
      saveFilesEnabled: cfg.saveFilesEnabled !== false,
      botInfo: cfg.botInfo || null,
      publicWebhookUrl: cfg.publicWebhookUrl || '',
      saveDir,
      organizeByMonth: Boolean(cfg.organizeByMonth),
      saveVideos: Boolean(cfg.saveVideos),
      groupCount: store.getAllGroups().length,
      counts: {
        todaySaved,
        totalSaved,
        totalFailed,
        totalIgnored,
        totalFilesSaved,
        totalFilesFailed,
        duplicateSkipped: stats.duplicateSkipped,
        webhooksReceived: stats.webhooksReceived,
      },
      webhook: {
        lastWebhookAt: stats.lastWebhookAt,
        lastImageEventAt: stats.lastImageEventAt,
        queuePending: downloadQueue.length + fileUploadQueue.length,
        activeDownloads: activeWorkers + (fileWorkerActive ? 1 : 0),
      },
      disk: getDiskInfo(saveDir),
    };
  }

  function getEnrichedGroups() {
    const cfg = store.getConfig();
    const allowedList = cfg.allowedGroupIds || [];
    const allowedSet = new Set(allowedList);
    const restrictMode = allowedSet.size > 0;

    const countsByGroup = new Map();
    for (const entry of store.getAllHistory()) {
      const gid = entry.groupId || 'unknown';
      if (!countsByGroup.has(gid)) {
        countsByGroup.set(gid, { saved: 0, failed: 0, ignored: 0, lastImageAt: null });
      }
      const c = countsByGroup.get(gid);
      if (entry.status === 'saved') c.saved += 1;
      else if (entry.status === 'failed') c.failed += 1;
      else if (entry.status === 'ignored') c.ignored += 1;
      if (entry.timestamp && (!c.lastImageAt || entry.timestamp > c.lastImageAt)) {
        c.lastImageAt = entry.timestamp;
      }
    }

    return store
      .getAllGroups()
      .map((g) => {
        const c = countsByGroup.get(g.groupId) || { saved: 0, failed: 0, ignored: 0, lastImageAt: null };
        return {
          ...g,
          savedCount: c.saved,
          failedCount: c.failed,
          ignoredCount: c.ignored,
          lastImageAt: c.lastImageAt || g.lastImageAt,
          allowed: restrictMode ? allowedSet.has(g.groupId) : true,
          restrictMode,
        };
      })
      .sort((a, b) => {
        const ta = a.lastImageAt || a.lastSeenAt || '';
        const tb = b.lastImageAt || b.lastSeenAt || '';
        return tb.localeCompare(ta);
      });
  }

  function enrichHistoryEntry(entry) {
    const grp = store.getGroup(entry.groupId);
    const userKey = entry.sourceType === 'group' ? `${entry.groupId}:${entry.userId}` : entry.userId;
    const usr = entry.userId ? store.getUser(userKey) : null;
    return {
      ...entry,
      groupName: grp && grp.groupName ? grp.groupName : '',
      senderName: usr && usr.displayName ? usr.displayName : '',
      fileExists: checkFileExists(entry),
    };
  }

  function queryHistory({ groupId, status, dateFrom, dateTo, q, limit = 50, offset = 0 } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    const safeOffset = Math.max(0, Number(offset) || 0);
    const needle = String(q || '').trim().toLowerCase();

    const filtered = [];
    for (const entry of store.getAllHistory()) {
      if (groupId && entry.groupId !== groupId) continue;
      if (status && entry.status !== status) continue;

      if (dateFrom || dateTo) {
        const d = new Date(entry.timestamp || entry.recordedAt);
        const dayStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        if (dateFrom && dayStr < dateFrom) continue;
        if (dateTo && dayStr > dateTo) continue;
      }

      const enriched = enrichHistoryEntry(entry);
      if (needle) {
        const hay = [
          enriched.fileName,
          enriched.groupName,
          enriched.groupId,
          enriched.senderName,
          enriched.messageId,
          enriched.lastError,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(needle)) continue;
      }

      filtered.push(enriched);
    }

    return {
      total: filtered.length,
      limit: safeLimit,
      offset: safeOffset,
      items: filtered.slice(safeOffset, safeOffset + safeLimit),
    };
  }

  function getContentTypeFromPath(filePath, fallback) {
    const ext = path.extname(filePath).toLowerCase();
    return EXT_TO_MIME[ext] || fallback || 'application/octet-stream';
  }

  return {
    handleWebhookEvents,
    checkSystem,
    retryFailed,
    retryFailedFiles,
    queryDriveFiles,
    verifyAndGetDriveDownload,
    invalidateDriveCache,
    syncAllGroups,
    getOverview,
    getEnrichedGroups,
    queryHistory,
    resolveSafeMediaPath,
    getContentTypeFromPath,
    getStats: () => ({
      ...stats,
      queuePending: downloadQueue.length + fileUploadQueue.length,
      activeDownloads: activeWorkers + (fileWorkerActive ? 1 : 0),
    }),
  };
}

module.exports = { createBotCore, buildTargetPath, getDiskInfo };
