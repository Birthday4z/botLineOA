'use strict';

const fs = require('node:fs');
const path = require('node:path');

function formatLocalTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function createLogger({ logDir, logToFile = true }) {
  const logFile = path.join(logDir, 'bot.log');

  function log(level, message, meta) {
    const line = meta
      ? `[${formatLocalTimestamp()}] [${level}] ${message} ${JSON.stringify(meta)}`
      : `[${formatLocalTimestamp()}] [${level}] ${message}`;

    if (level === 'ERROR') {
      console.error(line);
    } else {
      console.log(line);
    }

    if (logToFile) {
      try {
        ensureDir(logDir);
        fs.appendFileSync(logFile, `${line}\n`, 'utf8');
      } catch (err) {
        console.error(`[LOG_ERROR] Failed writing log file: ${err.message}`);
      }
    }
  }

  function tail(maxLines = 150) {
    const safeLimit = Math.max(1, Math.min(500, Number(maxLines) || 150));
    if (!fs.existsSync(logFile)) return [];
    try {
      const content = fs.readFileSync(logFile, 'utf8');
      const lines = content.split(/\r?\n/).filter((l) => l.length > 0);
      return lines.slice(-safeLimit);
    } catch {
      return [];
    }
  }

  return { log, tail, logFile };
}

module.exports = { createLogger, formatLocalTimestamp, ensureDir };
