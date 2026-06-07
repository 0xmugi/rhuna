'use strict';

const HEX_RE = /^[0-9a-fA-F]+$/;

function stripHex(value) {
  if (typeof value !== 'string') return value;
  return value.startsWith('0x') || value.startsWith('0X') ? value.slice(2) : value;
}

function isHex(value) {
  if (typeof value !== 'string') return false;
  const v = stripHex(value);
  return v.length > 0 && HEX_RE.test(v);
}

function randomInt(min, max) {
  const lo = Math.ceil(min);
  const hi = Math.floor(max);
  return Math.floor(Math.random() * (hi - lo + 1)) + lo;
}

function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'));
    const t = setTimeout(() => {
      if (signal) signal.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(t);
      reject(new Error('aborted'));
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

async function humanDelay(range) {
  if (!range || typeof range !== 'object') return;
  const min = Math.max(0, Number(range.min) || 0);
  const max = Math.max(min, Number(range.max) || min);
  const ms = randomInt(min, max);
  await sleep(ms);
}

function shortenAddr(addr) {
  if (typeof addr !== 'string') return String(addr);
  if (addr.length <= 14) return addr;
  return `${addr.slice(0, 8)}…${addr.slice(-6)}`;
}

function ts() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const COLORS = {
  reset: '\x1b[0m',
  gray: '\x1b[90m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  bold: '\x1b[1m',
};

function paint(color, text) {
  return `${COLORS[color] || ''}${text}${COLORS.reset}`;
}

function createLogger(tag) {
  const prefix = tag ? `[${tag}]` : '';
  const fmt = (level, color, args) => {
    const head = `${paint('gray', ts())} ${paint(color, level.padEnd(5))} ${paint('cyan', prefix)}`;
    return [head, ...args];
  };
  return {
    info: (...args) => console.log(...fmt('INFO', 'blue', args)),
    ok:   (...args) => console.log(...fmt('OK',   'green', args)),
    warn: (...args) => console.log(...fmt('WARN', 'yellow', args)),
    err:  (...args) => console.log(...fmt('ERR',  'red', args)),
    step: (...args) => console.log(...fmt('STEP', 'magenta', args)),
    raw:  (...args) => console.log(...args),
    child: (subtag) => createLogger(tag ? `${tag} · ${subtag}` : subtag),
  };
}

async function withRetry(fn, { maxAttempts, baseMs, factor, jitterMs, logger, label = 'op', shouldRetry } = {}) {
  const attempts = Math.max(1, maxAttempts || 1);
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      const retryable = typeof shouldRetry === 'function' ? !!shouldRetry(err, attempt) : true;
      if (!retryable || attempt === attempts) break;
      const delay = Math.round((baseMs || 1000) * Math.pow(factor || 2, attempt - 1)) + randomInt(0, jitterMs || 0);
      if (logger) {
        logger.warn(`${label} gagal (attempt ${attempt}/${attempts}): ${err.message || err}. Retry ${delay}ms…`);
      }
      await sleep(delay);
    }
  }
  throw lastErr;
}

module.exports = {
  COLORS,
  createLogger,
  humanDelay,
  isHex,
  paint,
  pick,
  randomInt,
  shortenAddr,
  shuffle,
  sleep,
  stripHex,
  withRetry,
};
