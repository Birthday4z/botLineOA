'use strict';

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const OAUTH_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files';

const WINDOWS_RESERVED_NAMES = new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]);

// Cache access tokens by refresh token hash/prefix in memory
const tokenCache = new Map();

async function fetchWithTimeout(url, options, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function escapeDriveQueryValue(value) {
  return String(value || '').replaceAll('\\', '\\\\').replaceAll("'", "\\'");
}

// Google Drive appProperties enforces max 124 bytes (UTF-8) for key + value combined
function truncateUtf8Bytes(input, maxBytes) {
  const str = String(input || '');
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  let out = '';
  let used = 0;
  for (const ch of str) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (used + size > maxBytes) break;
    out += ch;
    used += size;
  }
  return out;
}

function sanitizeAppProperties(props = {}) {
  const clean = {};
  for (const [key, rawValue] of Object.entries(props)) {
    if (rawValue === undefined || rawValue === null) continue;
    const keyBytes = Buffer.byteLength(key, 'utf8');
    const maxValBytes = Math.max(0, 120 - keyBytes);
    clean[key] = truncateUtf8Bytes(String(rawValue), maxValBytes);
  }
  return clean;
}

function sanitizeFileName(rawName, fallbackId = 'file') {
  let name = String(rawName || '').trim();
  // Strip any directory separators / traversal
  name = name.replaceAll('\\', '/').split('/').pop() || '';
  // Remove control chars and Windows reserved characters (keep Thai/Unicode intact!)
  name = name.replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_');
  // Trim trailing dots/spaces (invalid on Windows)
  name = name.replace(/[. ]+$/g, '').replace(/^[ ]+/g, '');

  if (!name || name === '.' || name === '..') {
    return `file_${String(fallbackId).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'unknown'}`;
  }

  const { base, ext } = splitNameAndExt(name);
  if (WINDOWS_RESERVED_NAMES.has(base.toUpperCase())) {
    name = `_${base}${ext}`;
  }

  // Keep filename reasonable length
  if (name.length > 180) {
    const parts = splitNameAndExt(name);
    const keep = Math.max(10, 180 - parts.ext.length);
    name = `${parts.base.slice(0, keep)}${parts.ext}`;
  }

  return name;
}

function splitNameAndExt(fileName) {
  const str = String(fileName || '');
  const lastDot = str.lastIndexOf('.');
  // Treat leading dot (e.g. ".gitignore") as no extension
  if (lastDot <= 0 || lastDot === str.length - 1) {
    return { base: str, ext: '' };
  }
  const ext = str.slice(lastDot);
  if (ext.length > 16 || /\s/.test(ext)) {
    return { base: str, ext: '' };
  }
  return { base: str.slice(0, lastDot), ext };
}

function pickUniqueFileName(desiredName, existingNamesLower) {
  const clean = sanitizeFileName(desiredName);
  if (!existingNamesLower.has(clean.toLowerCase())) {
    return { fileName: clean, isRenamed: false };
  }

  const { base, ext } = splitNameAndExt(clean);
  for (let i = 1; i <= 9999; i += 1) {
    const candidate = `${base} (${i})${ext}`;
    if (!existingNamesLower.has(candidate.toLowerCase())) {
      return { fileName: candidate, isRenamed: true };
    }
  }

  const fallback = `${base}_${Date.now()}${ext}`;
  return { fileName: fallback, isRenamed: true };
}

function buildAuthUrl({ clientId, redirectUri, state }) {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: DRIVE_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
  });
  if (state) params.set('state', state);
  return `${OAUTH_AUTH_URL}?${params.toString()}`;
}

function extractAuthCode(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  if (raw.startsWith('http://') || raw.startsWith('https://')) {
    try {
      const parsed = new URL(raw);
      return parsed.searchParams.get('code') || '';
    } catch {
      return raw;
    }
  }
  if (raw.includes('code=')) {
    const params = new URLSearchParams(raw.startsWith('?') ? raw.slice(1) : raw);
    return params.get('code') || raw;
  }
  return raw;
}

async function exchangeCodeForTokens({ clientId, clientSecret, code, redirectUri }) {
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    code,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
  });

  const res = await fetchWithTimeout(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error_description || data.error || `OAuth HTTP ${res.status}`);
  }
  return data;
}

async function refreshAccessToken({ clientId, clientSecret, refreshToken }) {
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error('ยังไม่ได้ตั้งค่า Google Drive OAuth ให้ครบ');
  }
  const cacheKey = `${clientId}:${refreshToken.slice(-12)}`;
  const cached = tokenCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt - 60000) {
    return cached.accessToken;
  }

  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });

  const res = await fetchWithTimeout(OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    tokenCache.delete(cacheKey);
    throw new Error(data.error_description || data.error || `OAuth Refresh HTTP ${res.status}`);
  }

  const ttlMs = (Number(data.expires_in) || 3600) * 1000;
  tokenCache.set(cacheKey, {
    accessToken: data.access_token,
    expiresAt: Date.now() + ttlMs,
  });
  return data.access_token;
}

function clearTokenCache() {
  tokenCache.clear();
}

async function getAboutUser(accessToken) {
  const res = await fetchWithTimeout(`${DRIVE_API_BASE}/about?fields=user(emailAddress,displayName),storageQuota(limit,usage)`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error?.message || `Drive API HTTP ${res.status}`);
  }
  return data;
}

async function createFolder({ accessToken, name, parentId }) {
  const metadata = {
    name: String(name || 'LINE_Group_Files').trim(),
    mimeType: 'application/vnd.google-apps.folder',
  };
  if (parentId) metadata.parents = [parentId];

  const res = await fetchWithTimeout(`${DRIVE_API_BASE}/files?supportsAllDrives=true&fields=id,name,webViewLink`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify(metadata),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error?.message || `Create folder HTTP ${res.status}`);
  }
  return data;
}

async function getFileMeta({ accessToken, fileId, fields = 'id,name,mimeType,size,parents,appProperties,trashed,webViewLink,createdTime' }) {
  const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=${encodeURIComponent(fields)}`;
  const res = await fetchWithTimeout(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error?.message || `Drive file meta HTTP ${res.status}`);
    err.statusCode = res.status;
    throw err;
  }
  return data;
}

async function listBotFiles({ accessToken, folderId, maxPages = 10 }) {
  const qParts = ['trashed = false', "mimeType != 'application/vnd.google-apps.folder'"];
  if (folderId) {
    qParts.push(`'${escapeDriveQueryValue(folderId)}' in parents`);
  } else {
    qParts.push("appProperties has { key='source' and value='linebot' }");
  }

  const query = qParts.join(' and ');
  const fields = 'nextPageToken,files(id,name,mimeType,size,createdTime,modifiedTime,webViewLink,appProperties,parents)';
  const files = [];
  let pageToken = '';

  for (let page = 0; page < maxPages; page += 1) {
    const params = new URLSearchParams({
      q: query,
      fields,
      pageSize: '200',
      orderBy: 'createdTime desc',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    if (pageToken) params.set('pageToken', pageToken);

    const res = await fetchWithTimeout(`${DRIVE_API_BASE}/files?${params.toString()}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error?.message || `Drive list HTTP ${res.status}`);
    }
    if (Array.isArray(data.files)) files.push(...data.files);
    if (!data.nextPageToken) break;
    pageToken = data.nextPageToken;
  }

  return files;
}

async function listFileNamesInFolder({ accessToken, folderId }) {
  const qParts = ['trashed = false', "mimeType != 'application/vnd.google-apps.folder'"];
  if (folderId) {
    qParts.push(`'${escapeDriveQueryValue(folderId)}' in parents`);
  } else {
    qParts.push("appProperties has { key='source' and value='linebot' }");
  }
  const namesLower = new Set();
  let pageToken = '';

  for (let page = 0; page < 20; page += 1) {
    const params = new URLSearchParams({
      q: qParts.join(' and '),
      fields: 'nextPageToken,files(name)',
      pageSize: '1000',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    if (pageToken) params.set('pageToken', pageToken);

    const res = await fetchWithTimeout(`${DRIVE_API_BASE}/files?${params.toString()}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error?.message || `Drive list names HTTP ${res.status}`);
    }
    for (const f of data.files || []) {
      if (f.name) namesLower.add(String(f.name).toLowerCase());
    }
    if (!data.nextPageToken) break;
    pageToken = data.nextPageToken;
  }

  return namesLower;
}

async function uploadFileMultipart({ accessToken, fileName, mimeType, buffer, folderId, appProperties }) {
  const metadata = {
    name: fileName,
    appProperties: sanitizeAppProperties({ source: 'linebot', ...appProperties }),
  };
  if (folderId) metadata.parents = [folderId];

  const boundary = `linebot_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  const metaPart = Buffer.from(
    `--${boundary}\r\n` +
      'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
      `${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: ${mimeType || 'application/octet-stream'}\r\n\r\n`,
    'utf8'
  );
  const closingPart = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const body = Buffer.concat([metaPart, buffer, closingPart]);

  const params = new URLSearchParams({
    uploadType: 'multipart',
    supportsAllDrives: 'true',
    fields: 'id,name,mimeType,size,createdTime,webViewLink,appProperties,parents',
  });

  const res = await fetchWithTimeout(
    `${DRIVE_UPLOAD_URL}?${params.toString()}`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': `multipart/related; boundary=${boundary}`,
        'Content-Length': String(body.length),
      },
      body,
    },
    120000
  );

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error?.message || `Drive upload HTTP ${res.status}`);
  }
  return data;
}

async function downloadFileStream({ accessToken, fileId }) {
  const url = `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`;
  const res = await fetchWithTimeout(
    url,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
    },
    120000
  );
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(`Drive download HTTP ${res.status}: ${errText.slice(0, 200)}`);
    err.statusCode = res.status;
    throw err;
  }
  return res;
}

module.exports = {
  DRIVE_SCOPE,
  sanitizeFileName,
  splitNameAndExt,
  pickUniqueFileName,
  sanitizeAppProperties,
  buildAuthUrl,
  extractAuthCode,
  exchangeCodeForTokens,
  refreshAccessToken,
  clearTokenCache,
  getAboutUser,
  createFolder,
  getFileMeta,
  listBotFiles,
  listFileNamesInFolder,
  uploadFileMultipart,
  downloadFileStream,
};
