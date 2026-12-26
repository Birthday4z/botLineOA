'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ensureDir } = require('./logger');
const lineApi = require('./lineApi');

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
};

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

function createBotCore({ rootDir, store, logger }) {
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

      if (sourceId) {
        store.touchGroup(sourceId, sourceType, { lastSeenAt: new Date().toISOString() });
      }

      if (!isImage && !isVideo) {
        stats.ignoredCount += 1;
        continue;
      }

      const eventIso = event.timestamp
        ? new Date(event.timestamp).toISOString()
        : new Date().toISOString();
      stats.lastImageEventAt = eventIso;

      const messageId = event.message.id;

      if (allowedSet.size > 0 && !allowedSet.has(sourceId)) {
        stats.ignoredCount += 1;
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
        enrichGroupIfNeeded(sourceId, sourceType).catch(() => {});
        logger.log('INFO', 'Ignored message from non-allowed source', {
          sourceType,
          sourceId,
          messageId,
        });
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
    if (failedEntries > 0) {
      warnings.push(`มีรูปที่ดาวน์โหลดไม่สำเร็จค้างอยู่ ${failedEntries} รายการ`);
    }
    if (missingFiles > 0) {
      warnings.push(`ไม่พบไฟล์จริงบนดิสก์ ${missingFiles} ไฟล์ (อาจถูกย้ายหรือลบไปแล้ว)`);
    }
    if (emptyFiles > 0) {
      warnings.push(`พบไฟล์ขนาด 0 ไบต์ ${emptyFiles} ไฟล์`);
    }

    const report = {
      checkedAt: new Date().toISOString(),
      ok: warnings.length === 0,
      warnings,
      lineApi: lineApiStatus,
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
      },
      webhook: {
        lastWebhookAt: stats.lastWebhookAt,
        lastImageEventAt: stats.lastImageEventAt,
        queuePending: downloadQueue.length,
        activeDownloads: activeWorkers,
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

    return {
      ok: true,
      uptimeSeconds: Math.floor(process.uptime()),
      startedAt: stats.startedAt,
      isLineConfigured: Boolean(cfg.channelSecret && cfg.channelAccessToken),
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
        duplicateSkipped: stats.duplicateSkipped,
        webhooksReceived: stats.webhooksReceived,
      },
      webhook: {
        lastWebhookAt: stats.lastWebhookAt,
        lastImageEventAt: stats.lastImageEventAt,
        queuePending: downloadQueue.length,
        activeDownloads: activeWorkers,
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
    syncAllGroups,
    getOverview,
    getEnrichedGroups,
    queryHistory,
    resolveSafeMediaPath,
    getContentTypeFromPath,
    getStats: () => ({
      ...stats,
      queuePending: downloadQueue.length,
      activeDownloads: activeWorkers,
    }),
  };
}

module.exports = { createBotCore, buildTargetPath, getDiskInfo };
