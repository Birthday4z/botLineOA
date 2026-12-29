'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ensureDir } = require('./logger');

const MAX_HISTORY_ENTRIES = 5000;
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days

function atomicWriteJson(filePath, data) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    fs.copyFileSync(tmpPath, filePath);
    fs.unlinkSync(tmpPath);
    if (err && err.code !== 'EPERM' && err.code !== 'EXDEV') {
      // Fallback succeeded, nothing further needed
    }
  }
}

function readJson(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hashHex] = parts;
  if (!salt || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(String(password), salt, expected.length);
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

function maskSecret(value) {
  const s = String(value || '');
  if (!s) return '';
  if (s.length <= 4) return '••••';
  return `••••••••${s.slice(-4)}`;
}

function isPlaceholder(value) {
  const v = String(value || '').trim();
  return !v || v === 'your_channel_secret_here' || v === 'your_channel_access_token_here';
}

function createStore({ rootDir, dataDir, envDefaults, logger }) {
  ensureDir(dataDir);

  const configPath = path.join(dataDir, 'config.json');
  const historyPath = path.join(dataDir, 'history.json');
  const filesPath = path.join(dataDir, 'files.json');
  const groupsPath = path.join(dataDir, 'groups.json');
  const usersPath = path.join(dataDir, 'users.json');

  const rawConfig = readJson(configPath, {});
  const config = {
    adminPasswordHash: rawConfig.adminPasswordHash || '',
    channelSecret:
      rawConfig.channelSecret !== undefined
        ? rawConfig.channelSecret
        : isPlaceholder(envDefaults.channelSecret)
          ? ''
          : envDefaults.channelSecret,
    channelAccessToken:
      rawConfig.channelAccessToken !== undefined
        ? rawConfig.channelAccessToken
        : isPlaceholder(envDefaults.channelAccessToken)
          ? ''
          : envDefaults.channelAccessToken,
    saveDir: rawConfig.saveDir || envDefaults.saveDir || './photos',
    organizeByMonth:
      typeof rawConfig.organizeByMonth === 'boolean'
        ? rawConfig.organizeByMonth
        : envDefaults.organizeByMonth,
    saveVideos:
      typeof rawConfig.saveVideos === 'boolean'
        ? rawConfig.saveVideos
        : envDefaults.saveVideos,
    allowedGroupIds: Array.isArray(rawConfig.allowedGroupIds)
      ? rawConfig.allowedGroupIds
      : envDefaults.allowedGroupIds,
    publicWebhookUrl: rawConfig.publicWebhookUrl || '',
    publicGalleryEnabled:
      typeof rawConfig.publicGalleryEnabled === 'boolean'
        ? rawConfig.publicGalleryEnabled
        : true,
    saveFilesEnabled:
      typeof rawConfig.saveFilesEnabled === 'boolean'
        ? rawConfig.saveFilesEnabled
        : envDefaults.saveFilesEnabled !== undefined
          ? Boolean(envDefaults.saveFilesEnabled)
          : true,
    keepLocalFileCopy:
      typeof rawConfig.keepLocalFileCopy === 'boolean'
        ? rawConfig.keepLocalFileCopy
        : false,
    filesSaveDir: rawConfig.filesSaveDir || envDefaults.filesSaveDir || './files',
    maxFileSizeMb:
      Number.isFinite(Number(rawConfig.maxFileSizeMb)) && Number(rawConfig.maxFileSizeMb) > 0
        ? Number(rawConfig.maxFileSizeMb)
        : 50,
    googleClientId: rawConfig.googleClientId || envDefaults.googleClientId || '',
    googleClientSecret: rawConfig.googleClientSecret || envDefaults.googleClientSecret || '',
    googleRefreshToken: rawConfig.googleRefreshToken || envDefaults.googleRefreshToken || '',
    googleDriveFolderId: rawConfig.googleDriveFolderId || envDefaults.googleDriveFolderId || '',
    googleDriveFolderName: rawConfig.googleDriveFolderName || '',
    googleUserEmail: rawConfig.googleUserEmail || '',
    botInfo: rawConfig.botInfo || null,
    updatedAt: rawConfig.updatedAt || null,
  };

  let history = readJson(historyPath, []);
  if (!Array.isArray(history)) history = [];

  let filesHistory = readJson(filesPath, []);
  if (!Array.isArray(filesHistory)) filesHistory = [];

  const groups = readJson(groupsPath, {});
  const users = readJson(usersPath, {});
  const sessions = new Map();

  let historyWriteTimer = null;
  let filesWriteTimer = null;
  let groupsWriteTimer = null;
  let usersWriteTimer = null;

  function scheduleWrite(kind) {
    if (kind === 'history') {
      if (historyWriteTimer) return;
      historyWriteTimer = setTimeout(() => {
        historyWriteTimer = null;
        try {
          atomicWriteJson(historyPath, history);
        } catch (err) {
          logger.log('ERROR', 'Failed writing history.json', { error: err.message });
        }
      }, 250);
    } else if (kind === 'files') {
      if (filesWriteTimer) return;
      filesWriteTimer = setTimeout(() => {
        filesWriteTimer = null;
        try {
          atomicWriteJson(filesPath, filesHistory);
        } catch (err) {
          logger.log('ERROR', 'Failed writing files.json', { error: err.message });
        }
      }, 250);
    } else if (kind === 'groups') {
      if (groupsWriteTimer) return;
      groupsWriteTimer = setTimeout(() => {
        groupsWriteTimer = null;
        try {
          atomicWriteJson(groupsPath, groups);
        } catch (err) {
          logger.log('ERROR', 'Failed writing groups.json', { error: err.message });
        }
      }, 250);
    } else if (kind === 'users') {
      if (usersWriteTimer) return;
      usersWriteTimer = setTimeout(() => {
        usersWriteTimer = null;
        try {
          atomicWriteJson(usersPath, users);
        } catch (err) {
          logger.log('ERROR', 'Failed writing users.json', { error: err.message });
        }
      }, 250);
    }
  }

  function flushAll() {
    if (historyWriteTimer) {
      clearTimeout(historyWriteTimer);
      historyWriteTimer = null;
      atomicWriteJson(historyPath, history);
    }
    if (filesWriteTimer) {
      clearTimeout(filesWriteTimer);
      filesWriteTimer = null;
      atomicWriteJson(filesPath, filesHistory);
    }
    if (groupsWriteTimer) {
      clearTimeout(groupsWriteTimer);
      groupsWriteTimer = null;
      atomicWriteJson(groupsPath, groups);
    }
    if (usersWriteTimer) {
      clearTimeout(usersWriteTimer);
      usersWriteTimer = null;
      atomicWriteJson(usersPath, users);
    }
  }

  function saveConfigNow() {
    config.updatedAt = new Date().toISOString();
    atomicWriteJson(configPath, config);
  }

  function getConfig() {
    return config;
  }

  function getResolvedSaveDir() {
    return path.resolve(rootDir, String(config.saveDir || './photos').trim());
  }

  function getMaskedConfig() {
    return {
      hasAdminPassword: Boolean(config.adminPasswordHash),
      hasChannelSecret: Boolean(config.channelSecret),
      channelSecretMasked: maskSecret(config.channelSecret),
      hasChannelAccessToken: Boolean(config.channelAccessToken),
      channelAccessTokenMasked: maskSecret(config.channelAccessToken),
      saveDir: config.saveDir,
      resolvedSaveDir: getResolvedSaveDir(),
      organizeByMonth: Boolean(config.organizeByMonth),
      saveVideos: Boolean(config.saveVideos),
      allowedGroupIds: Array.isArray(config.allowedGroupIds) ? config.allowedGroupIds : [],
      publicWebhookUrl: config.publicWebhookUrl || '',
      publicGalleryEnabled: config.publicGalleryEnabled !== false,
      saveFilesEnabled: config.saveFilesEnabled !== false,
      keepLocalFileCopy: Boolean(config.keepLocalFileCopy),
      filesSaveDir: config.filesSaveDir || './files',
      maxFileSizeMb: Number(config.maxFileSizeMb) || 50,
      googleClientId: config.googleClientId || '',
      hasGoogleClientSecret: Boolean(config.googleClientSecret),
      googleClientSecretMasked: maskSecret(config.googleClientSecret),
      hasGoogleRefreshToken: Boolean(config.googleRefreshToken),
      googleDriveFolderId: config.googleDriveFolderId || '',
      googleDriveFolderName: config.googleDriveFolderName || '',
      googleUserEmail: config.googleUserEmail || '',
      isDriveConfigured: Boolean(
        config.googleClientId && config.googleClientSecret && config.googleRefreshToken
      ),
      botInfo: config.botInfo || null,
      updatedAt: config.updatedAt || null,
      isLineConfigured: Boolean(config.channelSecret && config.channelAccessToken),
    };
  }

  function updateConfig(patch) {
    if (typeof patch.channelSecret === 'string' && patch.channelSecret.trim() !== '') {
      config.channelSecret = patch.channelSecret.trim();
    }
    if (
      typeof patch.channelAccessToken === 'string' &&
      patch.channelAccessToken.trim() !== ''
    ) {
      config.channelAccessToken = patch.channelAccessToken.trim();
    }
    if (typeof patch.saveDir === 'string' && patch.saveDir.trim() !== '') {
      config.saveDir = patch.saveDir.trim();
    }
    if (typeof patch.organizeByMonth === 'boolean') {
      config.organizeByMonth = patch.organizeByMonth;
    }
    if (typeof patch.saveVideos === 'boolean') {
      config.saveVideos = patch.saveVideos;
    }
    if (Array.isArray(patch.allowedGroupIds)) {
      config.allowedGroupIds = Array.from(
        new Set(patch.allowedGroupIds.map((id) => String(id).trim()).filter(Boolean))
      );
    }
    if (typeof patch.publicWebhookUrl === 'string') {
      config.publicWebhookUrl = patch.publicWebhookUrl.trim();
    }
    if (typeof patch.publicGalleryEnabled === 'boolean') {
      config.publicGalleryEnabled = patch.publicGalleryEnabled;
    }
    if (typeof patch.saveFilesEnabled === 'boolean') {
      config.saveFilesEnabled = patch.saveFilesEnabled;
    }
    if (typeof patch.keepLocalFileCopy === 'boolean') {
      config.keepLocalFileCopy = patch.keepLocalFileCopy;
    }
    if (typeof patch.filesSaveDir === 'string' && patch.filesSaveDir.trim() !== '') {
      config.filesSaveDir = patch.filesSaveDir.trim();
    }
    if (patch.maxFileSizeMb !== undefined) {
      const n = Number(patch.maxFileSizeMb);
      if (Number.isFinite(n) && n >= 1 && n <= 500) {
        config.maxFileSizeMb = Math.round(n);
      }
    }
    if (typeof patch.googleClientId === 'string') {
      config.googleClientId = patch.googleClientId.trim();
    }
    if (typeof patch.googleClientSecret === 'string' && patch.googleClientSecret.trim() !== '') {
      config.googleClientSecret = patch.googleClientSecret.trim();
    }
    if (patch.googleRefreshToken === null) {
      config.googleRefreshToken = '';
    } else if (
      typeof patch.googleRefreshToken === 'string' &&
      patch.googleRefreshToken.trim() !== ''
    ) {
      config.googleRefreshToken = patch.googleRefreshToken.trim();
    }
    if (typeof patch.googleDriveFolderId === 'string') {
      config.googleDriveFolderId = patch.googleDriveFolderId.trim();
    }
    if (typeof patch.googleDriveFolderName === 'string') {
      config.googleDriveFolderName = patch.googleDriveFolderName.trim();
    }
    if (typeof patch.googleUserEmail === 'string') {
      config.googleUserEmail = patch.googleUserEmail.trim();
    }
    if (patch.botInfo !== undefined) {
      config.botInfo = patch.botInfo;
    }
    saveConfigNow();
    return getMaskedConfig();
  }

  function exportConfig({ includeAdminPassword = false } = {}) {
    const settings = {
      channelSecret: config.channelSecret || '',
      channelAccessToken: config.channelAccessToken || '',
      saveDir: config.saveDir || './photos',
      organizeByMonth: Boolean(config.organizeByMonth),
      saveVideos: Boolean(config.saveVideos),
      allowedGroupIds: Array.isArray(config.allowedGroupIds) ? [...config.allowedGroupIds] : [],
      publicWebhookUrl: config.publicWebhookUrl || '',
      publicGalleryEnabled: config.publicGalleryEnabled !== false,
      saveFilesEnabled: config.saveFilesEnabled !== false,
      keepLocalFileCopy: Boolean(config.keepLocalFileCopy),
      filesSaveDir: config.filesSaveDir || './files',
      maxFileSizeMb: Number(config.maxFileSizeMb) || 50,
      googleClientId: config.googleClientId || '',
      googleClientSecret: config.googleClientSecret || '',
      googleRefreshToken: config.googleRefreshToken || '',
      googleDriveFolderId: config.googleDriveFolderId || '',
      googleDriveFolderName: config.googleDriveFolderName || '',
      googleUserEmail: config.googleUserEmail || '',
      botInfo: config.botInfo || null,
    };
    if (includeAdminPassword && config.adminPasswordHash) {
      settings.adminPasswordHash = config.adminPasswordHash;
    }
    return {
      app: 'botLineOA',
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      includesAdminPassword: Boolean(includeAdminPassword && config.adminPasswordHash),
      settings,
    };
  }

  function importConfig(rawPayload, { importAdminPassword = false } = {}) {
    if (!rawPayload || typeof rawPayload !== 'object') {
      throw new Error('รูปแบบไฟล์ไม่ถูกต้อง (ต้องเป็น JSON object)');
    }
    const src =
      rawPayload.settings && typeof rawPayload.settings === 'object'
        ? rawPayload.settings
        : rawPayload;

    const appliedKeys = [];
    const apply = (key, value) => {
      config[key] = value;
      appliedKeys.push(key);
    };

    const stringKeys = [
      'channelSecret',
      'channelAccessToken',
      'saveDir',
      'publicWebhookUrl',
      'filesSaveDir',
      'googleClientId',
      'googleClientSecret',
      'googleRefreshToken',
      'googleDriveFolderId',
      'googleDriveFolderName',
      'googleUserEmail',
    ];
    for (const k of stringKeys) {
      if (typeof src[k] === 'string' && src[k].trim() !== '') {
        apply(k, src[k].trim());
      } else if (
        src[k] === '' &&
        ['publicWebhookUrl', 'googleDriveFolderId', 'googleDriveFolderName', 'googleUserEmail'].includes(k)
      ) {
        apply(k, '');
      }
    }

    const boolKeys = [
      'organizeByMonth',
      'saveVideos',
      'publicGalleryEnabled',
      'saveFilesEnabled',
      'keepLocalFileCopy',
    ];
    for (const k of boolKeys) {
      if (typeof src[k] === 'boolean') {
        apply(k, src[k]);
      }
    }

    if (Array.isArray(src.allowedGroupIds)) {
      apply(
        'allowedGroupIds',
        Array.from(new Set(src.allowedGroupIds.map((id) => String(id).trim()).filter(Boolean)))
      );
    }

    if (src.maxFileSizeMb !== undefined) {
      const n = Number(src.maxFileSizeMb);
      if (Number.isFinite(n) && n >= 1 && n <= 500) {
        apply('maxFileSizeMb', Math.round(n));
      }
    }

    if (src.botInfo && typeof src.botInfo === 'object') {
      apply('botInfo', src.botInfo);
    }

    if (
      importAdminPassword &&
      typeof src.adminPasswordHash === 'string' &&
      src.adminPasswordHash.startsWith('scrypt:')
    ) {
      apply('adminPasswordHash', src.adminPasswordHash);
    }

    if (appliedKeys.length === 0) {
      throw new Error('ไม่พบค่าการตั้งค่าที่รองรับในไฟล์ JSON นี้');
    }

    saveConfigNow();
    return { appliedKeys, settings: getMaskedConfig() };
  }

  function setAdminPassword(password) {
    config.adminPasswordHash = hashPassword(password);
    saveConfigNow();
  }

  function hasAdminPassword() {
    return Boolean(config.adminPasswordHash);
  }

  function checkAdminPassword(password) {
    return verifyPassword(password, config.adminPasswordHash);
  }

  function createSession() {
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, { expiresAt: Date.now() + SESSION_TTL_MS });
    return token;
  }

  function validateSession(token) {
    if (!token) return false;
    const entry = sessions.get(token);
    if (!entry) return false;
    if (Date.now() > entry.expiresAt) {
      sessions.delete(token);
      return false;
    }
    entry.expiresAt = Date.now() + SESSION_TTL_MS;
    return true;
  }

  function destroySession(token) {
    if (token) sessions.delete(token);
  }

  // History helpers
  const historyById = new Map();
  for (const item of history) {
    if (item && item.messageId) historyById.set(item.messageId, item);
  }

  function upsertHistory(record) {
    const existing = historyById.get(record.messageId);
    if (existing) {
      Object.assign(existing, record);
      scheduleWrite('history');
      return existing;
    }
    const entry = {
      ...record,
      recordedAt: record.recordedAt || new Date().toISOString(),
    };
    history.unshift(entry);
    historyById.set(entry.messageId, entry);
    if (history.length > MAX_HISTORY_ENTRIES) {
      const removed = history.splice(MAX_HISTORY_ENTRIES);
      for (const old of removed) {
        if (old && old.messageId) historyById.delete(old.messageId);
      }
    }
    scheduleWrite('history');
    return entry;
  }

  function getHistoryEntry(messageId) {
    return historyById.get(messageId) || null;
  }

  function getAllHistory() {
    return history;
  }

  function hasSavedMessage(messageId) {
    const entry = historyById.get(messageId);
    return Boolean(entry && entry.status === 'saved');
  }

  // File (Google Drive) history helpers
  const filesById = new Map();
  for (const item of filesHistory) {
    if (item && item.messageId) filesById.set(item.messageId, item);
  }

  function upsertFileRecord(record) {
    const existing = filesById.get(record.messageId);
    if (existing) {
      Object.assign(existing, record);
      scheduleWrite('files');
      return existing;
    }
    const entry = {
      ...record,
      recordedAt: record.recordedAt || new Date().toISOString(),
    };
    filesHistory.unshift(entry);
    filesById.set(entry.messageId, entry);
    if (filesHistory.length > MAX_HISTORY_ENTRIES) {
      const removed = filesHistory.splice(MAX_HISTORY_ENTRIES);
      for (const old of removed) {
        if (old && old.messageId) filesById.delete(old.messageId);
      }
    }
    scheduleWrite('files');
    return entry;
  }

  function getFileRecord(messageId) {
    return filesById.get(messageId) || null;
  }

  function getFileRecordByDriveId(driveFileId) {
    if (!driveFileId) return null;
    return filesHistory.find((f) => f && f.driveFileId === driveFileId) || null;
  }

  function getAllFileRecords() {
    return filesHistory;
  }

  function hasSavedFileMessage(messageId) {
    const entry = filesById.get(messageId);
    return Boolean(entry && entry.status === 'saved');
  }

  // Group helpers
  function touchGroup(sourceId, sourceType, patch = {}) {
    if (!sourceId) return null;
    if (!groups[sourceId]) {
      groups[sourceId] = {
        groupId: sourceId,
        sourceType: sourceType || 'group',
        groupName: '',
        pictureUrl: '',
        memberCount: null,
        lastSeenAt: null,
        lastImageAt: null,
        summarySyncedAt: null,
        syncError: '',
      };
    }
    Object.assign(groups[sourceId], patch, {
      sourceType: sourceType || groups[sourceId].sourceType || 'group',
    });
    scheduleWrite('groups');
    return groups[sourceId];
  }

  function getGroup(groupId) {
    return groups[groupId] || null;
  }

  function getAllGroups() {
    return Object.values(groups);
  }

  // User cache helpers
  function getUser(cacheKey) {
    return users[cacheKey] || null;
  }

  function setUser(cacheKey, profile) {
    users[cacheKey] = {
      ...profile,
      fetchedAt: new Date().toISOString(),
    };
    scheduleWrite('users');
    return users[cacheKey];
  }

  return {
    getConfig,
    getResolvedSaveDir,
    getMaskedConfig,
    updateConfig,
    exportConfig,
    importConfig,
    setAdminPassword,
    hasAdminPassword,
    checkAdminPassword,
    createSession,
    validateSession,
    destroySession,
    upsertHistory,
    getHistoryEntry,
    getAllHistory,
    hasSavedMessage,
    upsertFileRecord,
    getFileRecord,
    getFileRecordByDriveId,
    getAllFileRecords,
    hasSavedFileMessage,
    touchGroup,
    getGroup,
    getAllGroups,
    getUser,
    setUser,
    flushAll,
  };
}

module.exports = { createStore, maskSecret, isPlaceholder };
