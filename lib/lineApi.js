'use strict';

const crypto = require('node:crypto');

function verifyLineSignature(rawBody, signatureHeader, channelSecret) {
  if (!channelSecret || !signatureHeader || typeof signatureHeader !== 'string') return false;
  const expected = crypto
    .createHmac('sha256', channelSecret)
    .update(rawBody)
    .digest('base64');

  const expectedBuf = Buffer.from(expected, 'utf8');
  const receivedBuf = Buffer.from(signatureHeader.trim(), 'utf8');
  if (expectedBuf.length !== receivedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, receivedBuf);
}

async function fetchWithTimeout(url, options, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function downloadLineMedia(messageId, accessToken, timeoutMs = 60000) {
  const url = `https://api-data.line.me/v2/bot/message/${encodeURIComponent(messageId)}/content`;
  const response = await fetchWithTimeout(
    url,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
    },
    timeoutMs
  );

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
}

async function getJsonLineApi(url, accessToken) {
  const response = await fetchWithTimeout(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    const err = new Error(`HTTP ${response.status}: ${errorText.slice(0, 200)}`);
    err.statusCode = response.status;
    throw err;
  }
  return response.json();
}

async function getBotInfo(accessToken) {
  if (!accessToken) throw new Error('LINE_CHANNEL_ACCESS_TOKEN is empty');
  return getJsonLineApi('https://api.line.me/v2/bot/info', accessToken);
}

async function getGroupSummary(groupId, accessToken) {
  return getJsonLineApi(
    `https://api.line.me/v2/bot/group/${encodeURIComponent(groupId)}/summary`,
    accessToken
  );
}

async function getGroupMemberCount(groupId, accessToken) {
  return getJsonLineApi(
    `https://api.line.me/v2/bot/group/${encodeURIComponent(groupId)}/members/count`,
    accessToken
  );
}

async function getGroupMemberProfile(groupId, userId, accessToken) {
  return getJsonLineApi(
    `https://api.line.me/v2/bot/group/${encodeURIComponent(groupId)}/member/${encodeURIComponent(userId)}`,
    accessToken
  );
}

async function getUserProfile(userId, accessToken) {
  return getJsonLineApi(
    `https://api.line.me/v2/bot/profile/${encodeURIComponent(userId)}`,
    accessToken
  );
}

module.exports = {
  verifyLineSignature,
  downloadLineMedia,
  getBotInfo,
  getGroupSummary,
  getGroupMemberCount,
  getGroupMemberProfile,
  getUserProfile,
};
