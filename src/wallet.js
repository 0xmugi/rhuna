'use strict';

const fs = require('fs');

const {
  Account,
  Ed25519PrivateKey,
} = require('@aptos-labs/ts-sdk');

const { isHex, stripHex } = require('./utils');

const MNEMONIC_WORD_COUNTS = new Set([12, 15, 18, 21, 24]);

function readAccountsFile(file) {
  if (!fs.existsSync(file)) {
    throw new Error(`File akun tidak ditemukan: ${file}. Salin accounts.example.txt menjadi accounts.txt lalu isi dengan akunmu.`);
  }
  const raw = fs.readFileSync(file, 'utf8');
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

function parseEntry(entry) {
  const [main, ...rest] = entry.split('|').map((s) => s.trim());
  const customPath = rest.length ? rest.join('|').trim() : null;
  return { main, path: customPath && customPath.length ? customPath : null };
}

function detectKind(value) {
  // AIP-80 prefixed
  if (value.startsWith('ed25519-priv-')) return 'aip80';
  // Hex (with or without 0x)
  if (isHex(value)) {
    const len = stripHex(value).length;
    if (len === 64) return 'priv-hex';
  }
  // Otherwise try mnemonic by counting words
  const words = value.split(/\s+/).filter(Boolean);
  if (MNEMONIC_WORD_COUNTS.has(words.length)) return 'mnemonic';
  return 'unknown';
}

function buildFromPrivateKeyHex(hex) {
  const normalized = hex.startsWith('0x') ? hex : `0x${hex}`;
  // strict=false: accept raw hex (tanpa AIP-80 prefix) tanpa warning
  const privateKey = new Ed25519PrivateKey(normalized, false);
  return Account.fromPrivateKey({ privateKey });
}

function buildFromAip80(value) {
  const hex = value.replace(/^ed25519-priv-/i, '').trim();
  return buildFromPrivateKeyHex(hex);
}

function buildFromMnemonic(mnemonic, derivationPath) {
  return Account.fromDerivationPath({ path: derivationPath, mnemonic });
}

const FALLBACK_DERIVATION_PATH = "m/44'/637'/0'/0'/0'";

function loadAccounts(file, defaultDerivationPath) {
  const lines = readAccountsFile(file);
  if (lines.length === 0) {
    throw new Error(`accounts.txt kosong. Tambah minimal satu private key atau mnemonic.`);
  }
  const fallbackPath = defaultDerivationPath || FALLBACK_DERIVATION_PATH;

  const accounts = [];
  for (let i = 0; i < lines.length; i++) {
    const entry = parseEntry(lines[i]);
    const kind = detectKind(entry.main);
    const lineNumber = i + 1;
    let aptosAccount;
    let kindLabel = kind;

    try {
      if (kind === 'priv-hex') {
        aptosAccount = buildFromPrivateKeyHex(entry.main);
      } else if (kind === 'aip80') {
        aptosAccount = buildFromAip80(entry.main);
      } else if (kind === 'mnemonic') {
        const dpath = entry.path || fallbackPath;
        aptosAccount = buildFromMnemonic(entry.main, dpath);
        kindLabel = `mnemonic(${dpath})`;
      } else {
        throw new Error('format tidak dikenali (bukan hex 64 char, AIP-80, atau mnemonic 12/15/18/21/24 kata)');
      }
    } catch (err) {
      throw new Error(`Baris ${lineNumber} di accounts.txt invalid: ${err.message || err}`);
    }

    accounts.push({
      index: accounts.length,
      lineNumber,
      kind: kindLabel,
      account: aptosAccount,
      address: aptosAccount.accountAddress.toString(),
      publicKey: aptosAccount.publicKey,
      privateKey: aptosAccount.privateKey,
    });
  }

  return accounts;
}

function loadProxies(file) {
  if (!file || !fs.existsSync(file)) return [];
  const raw = fs.readFileSync(file, 'utf8');
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
    .map(normalizeProxy);
}

function normalizeProxy(value) {
  // Already a URL?
  if (/^(http|https|socks4|socks5|socks5h):\/\//i.test(value)) return value;
  // host:port:user:pass
  const parts = value.split(':');
  if (parts.length === 4) {
    const [host, port, user, pass] = parts;
    return `http://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${host}:${port}`;
  }
  // host:port
  if (parts.length === 2) {
    return `http://${parts[0]}:${parts[1]}`;
  }
  // Fallback: prepend http://
  return `http://${value}`;
}

module.exports = {
  loadAccounts,
  loadProxies,
};
