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
    botInfo: rawConfig.botInfo || null,
    updatedAt: rawConfig.updatedAt || null,
  };

  let history = readJson(historyPath, []);
  if (!Array.isArray(history)) history = [];

  const groups = readJson(groupsPath, {});
  const users = readJson(usersPath, {});
  const sessions = new Map();

  let historyWriteTimer = null;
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
    if (patch.botInfo !== undefined) {
      config.botInfo = patch.botInfo;
    }
    saveConfigNow();
    return getMaskedConfig();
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
    touchGroup,
    getGroup,
    getAllGroups,
    getUser,
    setUser,
    flushAll,
  };
}

module.exports = { createStore, maskSecret, isPlaceholder };
