'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');

const { RhunaSession, pickProfile } = require('./src/client');
const { loadAccounts, loadProxies } = require('./src/wallet');
const { loginAccount, describeAxiosError } = require('./src/login');
const {
  createLogger,
  humanDelay,
  shortenAddr,
  shuffle,
  sleep,
  paint,
} = require('./src/utils');

const ROOT = __dirname;
const ACCOUNTS_FILE = path.join(ROOT, 'accounts.txt');
const PROXIES_FILE = path.join(ROOT, 'proxies.txt');
const CONFIG_FILE = path.join(ROOT, 'config.json');

function loadConfig() {
  if (!fs.existsSync(CONFIG_FILE)) {
    throw new Error(`config.json tidak ditemukan di ${CONFIG_FILE}`);
  }
  return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
}

function banner() {
  const lines = [
    '────────────────────────────────────────────',
    ' Rhuna Daily Login Bot · SIWA (Aptos Mainnet)',
    '────────────────────────────────────────────',
  ];
  for (const l of lines) console.log(paint('cyan', l));
}

function parseModeFromArgv(argv) {
  for (const arg of argv) {
    if (arg.startsWith('--mode=')) {
      const v = arg.slice('--mode='.length).toLowerCase();
      if (v === 'new' || v === 'baru') return 'new';
      if (v === 'old' || v === 'lama') return 'old';
    }
  }
  return null;
}

function parseRunModeFromArgv(argv) {
  for (const arg of argv) {
    if (arg === '--loop') return 'loop';
    if (arg === '--once') return 'once';
    if (arg.startsWith('--run=')) {
      const v = arg.slice('--run='.length).toLowerCase();
      if (v === 'loop' || v === 'once') return v;
    }
  }
  return null;
}

async function askLine(prompt) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ans = await new Promise((resolve) => {
    rl.question(prompt, (a) => {
      rl.close();
      resolve((a || '').trim());
    });
  });
  return ans;
}

async function pickMode(config) {
  const cliMode = parseModeFromArgv(process.argv);
  if (cliMode) {
    console.log(paint('cyan', `\n  Mode: ${cliMode === 'new' ? 'AKUN BARU' : 'AKUN LAMA'} (dari --mode=${cliMode})`));
    return cliMode;
  }

  const refCode = config.referral?.code || '(none)';
  const maxRef = config.referral?.maxAccounts ?? 10;

  console.log();
  console.log(paint('cyan', '═══════════════════════════════════════════════════'));
  console.log(paint('cyan', '  Pilih mode menjalankan bot:'));
  console.log(paint('cyan', '═══════════════════════════════════════════════════'));
  console.log();
  console.log('  ' + paint('green', '1) AKUN BARU') + paint('gray', '  — apply referral + kerjain semua task one-time:'));
  console.log(paint('gray', `       · Apply referral code: ${paint('white', refCode)}`));
  console.log(paint('gray', `       · ${paint('yellow', `Max ${maxRef} akun pertama`)} yang apply referral, sisanya skip`));
  console.log(paint('gray', '       · Daily Check-in (+20)'));
  console.log(paint('gray', '       · Quiz Q1–Q5 (+10 each)'));
  console.log(paint('gray', '       · Rhuna on Acc Podcast (+50)'));
  console.log(paint('gray', '       · Spicenet Portal (+30)'));
  console.log(paint('gray', '       · LinkedIn Follow (+30)'));
  console.log(paint('gray', '       · xMoney Portal (+50)'));
  console.log(paint('gray', '       · Swapper Portal (+30)'));
  console.log(paint('gray', '       · Join Rhuna Telegram (claim)'));
  console.log(paint('gray', '       · Chain-in Telegram (input kode "rhunaevents")'));
  console.log();
  console.log('  ' + paint('yellow', '2) AKUN LAMA') + paint('gray', '  — cuma Daily Check-in (+20)'));
  console.log();

  const answer = await askLine(paint('cyan', '  Pilihan [1/2]: '));
  console.log();
  if (answer === '1' || /^(baru|new)$/i.test(answer)) return 'new';
  if (answer === '2' || /^(lama|old)$/i.test(answer)) return 'old';
  console.log(paint('yellow', '  Pilihan tidak dikenali → default ke AKUN LAMA'));
  console.log();
  return 'old';
}

async function pickRunMode(config) {
  const cliRunMode = parseRunModeFromArgv(process.argv);
  if (cliRunMode) {
    console.log(paint('cyan', `  Run mode: ${cliRunMode.toUpperCase()} (dari CLI flag)`));
    return cliRunMode;
  }

  const startH = config.loop?.utcWindowStartHour ?? 0;
  const endH = config.loop?.utcWindowEndHour ?? 4;
  const startWib = (startH + 7) % 24;
  const endWib = (endH + 7) % 24;
  const fmt = (h) => String(h).padStart(2, '0') + ':00';

  console.log(paint('cyan', '═══════════════════════════════════════════════════'));
  console.log(paint('cyan', '  Looping?'));
  console.log(paint('cyan', '═══════════════════════════════════════════════════'));
  console.log();
  console.log('  ' + paint('green', '1) SEKALI RUN') + paint('gray', ' — jalanin sekarang lalu exit.'));
  console.log('  ' + paint('green', '2) LOOP DAILY') + paint('gray', ` — jalanin sekarang, lalu tiap hari random antara`));
  console.log(paint('gray', `       ${fmt(startH)}–${fmt(endH)} UTC (${fmt(startWib)}–${fmt(endWib)} WIB) (daily reset jam 00:00 UTC).`));
  console.log();

  const answer = await askLine(paint('cyan', '  Pilihan [1/2]: '));
  console.log();
  if (answer === '1' || /^(once|sekali)$/i.test(answer)) return 'once';
  if (answer === '2' || /^(loop|daily)$/i.test(answer)) return 'loop';
  console.log(paint('yellow', '  Pilihan tidak dikenali → default ke SEKALI RUN'));
  console.log();
  return 'once';
}

function computeNextRunMs(loopCfg) {
  const startH = Number.isFinite(loopCfg?.utcWindowStartHour) ? loopCfg.utcWindowStartHour : 0;
  const endH = Number.isFinite(loopCfg?.utcWindowEndHour) ? loopCfg.utcWindowEndHour : 4;
  const safeEnd = Math.max(startH + 0.1, endH);
  const now = new Date();
  // next UTC midnight after now
  const nextMidnight = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
    0, 0, 0, 0,
  );
  const windowMs = (safeEnd - startH) * 3600 * 1000;
  const offsetMs = Math.floor(Math.random() * windowMs);
  const target = nextMidnight + (startH * 3600 * 1000) + offsetMs;
  return Math.max(0, target - Date.now());
}

function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${h}h ${m}m ${s}s`;
}

function formatTaskSummary(tasks) {
  if (!tasks) return '';
  if (tasks.error) return `  ${paint('red', `[tasks err: ${tasks.error.slice(0, 60)}]`)}`;
  const parts = [];
  if (typeof tasks.pointsBefore === 'number' && typeof tasks.pointsAfter === 'number') {
    const delta = tasks.pointsAfter - tasks.pointsBefore;
    parts.push(paint('white', `${tasks.pointsBefore.toFixed(0)}→${tasks.pointsAfter.toFixed(0)} (${delta >= 0 ? '+' : ''}${delta.toFixed(0)})`));
  }
  const d = tasks.daily;
  if (d) {
    if (d.ok) parts.push(paint('cyan', `daily ✓`));
    else if (d.skipped) parts.push(paint('gray', `daily↷`));
    else parts.push(paint('yellow', 'daily?'));
  }
  const quizArr = tasks.quiz || [];
  if (quizArr.length) {
    const ok = quizArr.filter((q) => q.ok).length;
    const skip = quizArr.filter((q) => q.skipped).length;
    parts.push(paint('cyan', `quiz ${ok}✓/${skip}↷/${quizArr.length}`));
  }
  const codeArr = tasks.codes || [];
  if (codeArr.length) {
    const ok = codeArr.filter((c) => c.ok).length;
    const skip = codeArr.filter((c) => c.skipped).length;
    parts.push(paint('cyan', `code ${ok}✓/${skip}↷/${codeArr.length}`));
  }
  const linkArr = tasks.links || [];
  if (linkArr.length) {
    const ok = linkArr.filter((l) => l.ok).length;
    const skip = linkArr.filter((l) => l.skipped).length;
    parts.push(paint('cyan', `link ${ok}✓/${skip}↷/${linkArr.length}`));
  }
  if (tasks.referral) {
    if (tasks.referral.ok) parts.push(paint('magenta', 'ref ✓'));
    else if (tasks.referral.skipped) parts.push(paint('gray', `ref↷(${tasks.referral.reason})`));
    else parts.push(paint('yellow', 'ref?'));
  }
  return parts.length ? `  [${parts.join(' · ')}]` : '';
}

function printAccountHeader(i, total, address, proxyLabel, applyRef) {
  const sep = '═'.repeat(72);
  console.log();
  console.log(paint('cyan', sep));
  const refTag = applyRef ? paint('magenta', '  [REFERRAL]') : '';
  console.log(paint('cyan', `  Account ${i + 1}/${total}  ·  ${shortenAddr(address)}  ·  proxy: ${proxyLabel}`) + refTag);
  console.log(paint('cyan', sep));
}

function printAccountFooter(detail) {
  const sep = '─'.repeat(72);
  if (!detail.ok) {
    console.log(paint('red', `   ✗ Login gagal: ${detail.error}`));
    console.log(paint('gray', sep));
    return;
  }
  const t = detail.tasks;
  console.log();
  console.log(paint('cyan', '   ───── Hasil ─────'));
  if (t && typeof t.pointsBefore === 'number' && typeof t.pointsAfter === 'number') {
    const delta = t.pointsAfter - t.pointsBefore;
    const arrow = `${paint('yellow', t.pointsBefore.toFixed(0))} → ${paint('green', t.pointsAfter.toFixed(0))}`;
    const deltaStr = delta >= 0 ? paint('green', `+${delta.toFixed(0)}`) : paint('red', `${delta.toFixed(0)}`);
    console.log(`   Points  : ${arrow}  (${deltaStr})`);
  }
  if (t?.referral) {
    let refStr;
    if (t.referral.ok) refStr = paint('green', `✓ applied (${t.referral.code})`);
    else if (t.referral.skipped) refStr = paint('gray', `↷ ${t.referral.reason}`);
    else refStr = paint('yellow', `? ${t.referral.error || 'unknown'}`);
    console.log(`   Referral: ${refStr}`);
  }
  if (t?.daily) {
    let dStr;
    if (t.daily.ok) dStr = paint('green', `✓ +${t.daily.points || '?'} pts`);
    else if (t.daily.skipped) dStr = paint('gray', `↷ ${t.daily.reason}`);
    else dStr = paint('yellow', '? failed');
    console.log(`   Daily   : ${dStr}`);
  }
  if (t?.quiz?.length) {
    const ok = t.quiz.filter((q) => q.ok).length;
    const skip = t.quiz.filter((q) => q.skipped).length;
    const fail = t.quiz.length - ok - skip;
    console.log(`   Quiz    : ${paint('green', ok + ' ✓')} / ${paint('gray', skip + ' ↷')}${fail ? ' / ' + paint('red', fail + ' ✗') : ''} of ${t.quiz.length}`);
  }
  if (t?.codes?.length) {
    const ok = t.codes.filter((c) => c.ok).length;
    const skip = t.codes.filter((c) => c.skipped).length;
    const fail = t.codes.length - ok - skip;
    console.log(`   Codes   : ${paint('green', ok + ' ✓')} / ${paint('gray', skip + ' ↷')}${fail ? ' / ' + paint('red', fail + ' ✗') : ''} of ${t.codes.length}`);
  }
  if (t?.links?.length) {
    const ok = t.links.filter((l) => l.ok).length;
    const skip = t.links.filter((l) => l.skipped).length;
    const fail = t.links.length - ok - skip;
    console.log(`   Links   : ${paint('green', ok + ' ✓')} / ${paint('gray', skip + ' ↷')}${fail ? ' / ' + paint('red', fail + ' ✗') : ''} of ${t.links.length}`);
  }
  console.log(paint('gray', sep));
}

async function runOnce({ mode, accounts, proxies, config, log, onProgress, abortSignal }) {
  const order = config.shuffleAccounts ? shuffle(accounts) : accounts.slice();
  const refCode = config.referral?.code;
  const maxRef = Number.isFinite(config.referral?.maxAccounts) ? config.referral.maxAccounts : 10;

  const results = { success: 0, failed: 0, details: [], aborted: false };

  await onProgress?.({ type: 'run_start', mode, total: order.length, hasReferral: !!refCode, maxRef });

  for (let i = 0; i < order.length; i++) {
    if (abortSignal?.aborted) {
      results.aborted = true;
      await onProgress?.({ type: 'aborted', index: i, total: order.length });
      break;
    }

    const accountInfo = order[i];
    const proxy = proxies.length ? proxies[i % proxies.length] : null;
    const applyRef = mode === 'new' && !!refCode && i < maxRef;

    const tag = `${i + 1}/${order.length} ${shortenAddr(accountInfo.address)}`;
    const logger = createLogger(tag);
    const session = new RhunaSession({ config, proxy, profile: pickProfile() });

    printAccountHeader(i, order.length, accountInfo.address, session.proxyLabel(), applyRef);
    await onProgress?.({
      type: 'account_start',
      index: i,
      total: order.length,
      address: accountInfo.address,
      proxyLabel: session.proxyLabel(),
      applyRef,
    });

    logger.info(`Kind: ${accountInfo.kind}`);
    if (mode === 'new' && refCode && i >= maxRef) {
      logger.warn(`Referral skip: akun ke-${i + 1} sudah lewat batas ${maxRef}.`);
    }

    let detail;
    try {
      const res = await loginAccount({
        session,
        accountInfo,
        config,
        mode,
        applyRef,
        logger,
      });
      results.success += 1;
      detail = {
        address: accountInfo.address,
        ok: true,
        token: res.token,
        tasks: res.tasks,
      };
    } catch (err) {
      results.failed += 1;
      const msg = describeAxiosError(err);
      detail = { address: accountInfo.address, ok: false, error: msg };
      logger.err(`Login gagal: ${msg}`);
    }
    results.details.push(detail);
    printAccountFooter(detail);
    await onProgress?.({ type: 'account_done', index: i, total: order.length, address: accountInfo.address, detail });

    if (i < order.length - 1) {
      if (abortSignal?.aborted) {
        results.aborted = true;
        await onProgress?.({ type: 'aborted', index: i + 1, total: order.length });
        break;
      }
      const range = config.delays?.betweenAccountsMs;
      if (range && (range.min || range.max)) {
        const ms = Math.floor((range.min + range.max) / 2);
        log.info(`Cooldown ke akun berikutnya ~${Math.round(ms / 1000)}s…`);
        try {
          await humanDelayAbortable(range, abortSignal);
        } catch (_e) {
          results.aborted = true;
          await onProgress?.({ type: 'aborted', index: i + 1, total: order.length });
          break;
        }
      }
    }
  }

  console.log();
  log.raw(paint('cyan', '════════════ Ringkasan Run ════════════'));
  log.ok(`Sukses : ${results.success}`);
  if (results.failed > 0) log.err(`Gagal  : ${results.failed}`);
  else log.info(`Gagal  : 0`);

  // Total points earned across all accounts (sum delta).
  let totalDelta = 0;
  for (const d of results.details) {
    if (d.ok && d.tasks && typeof d.tasks.pointsBefore === 'number' && typeof d.tasks.pointsAfter === 'number') {
      totalDelta += d.tasks.pointsAfter - d.tasks.pointsBefore;
    }
  }
  log.info(`Total earned this run: ${paint('green', `+${totalDelta.toFixed(0)} pts`)}`);
  console.log();

  for (const d of results.details) {
    if (d.ok) {
      const suffix = formatTaskSummary(d.tasks);
      log.raw(`  ${paint('green', '✓')} ${shortenAddr(d.address)}${suffix}`);
    } else {
      log.raw(`  ${paint('red', '✗')} ${shortenAddr(d.address)} → ${d.error}`);
    }
  }
  results.totalDelta = totalDelta;
  await onProgress?.({ type: 'run_done', results });
  return results;
}

// Cooldown wrapper yang abort-aware.
async function humanDelayAbortable(range, signal) {
  if (!range || typeof range !== 'object') return;
  const min = Math.max(0, Number(range.min) || 0);
  const max = Math.max(min, Number(range.max) || min);
  const ms = min + Math.floor(Math.random() * (max - min + 1));
  await sleep(ms, signal);
}

function loadAccountsAndProxies(config) {
  const accounts = loadAccounts(ACCOUNTS_FILE, config.defaultDerivationPath);
  const proxies = loadProxies(PROXIES_FILE);
  return { accounts, proxies };
}

async function main() {
  banner();
  const log = createLogger('main');

  const config = loadConfig();
  const accounts = loadAccounts(ACCOUNTS_FILE, config.defaultDerivationPath);
  const proxies = loadProxies(PROXIES_FILE);

  log.info(`Loaded ${accounts.length} akun · ${proxies.length} proxy`);
  if (proxies.length === 0) log.warn('Tidak ada proxy → semua request lewat IP lokal.');

  const mode = await pickMode(config);
  log.info(`Mode aktif: ${mode === 'new' ? paint('green', 'AKUN BARU') : paint('yellow', 'AKUN LAMA')}`);

  const runMode = await pickRunMode(config);
  log.info(`Run mode  : ${runMode === 'loop' ? paint('green', 'LOOP DAILY') : paint('yellow', 'SEKALI RUN')}`);

  if (runMode === 'once') {
    await runOnce({ mode, accounts, proxies, config, log });
    return;
  }

  // Loop daily mode
  let iter = 0;
  while (true) {
    iter += 1;
    console.log();
    log.step(paint('green', `▶ Iteration #${iter} — ${new Date().toISOString()}`));
    try {
      await runOnce({ mode, accounts, proxies, config, log });
    } catch (err) {
      log.err(`Iteration #${iter} fatal: ${err?.stack || err?.message || err}`);
    }
    const waitMs = computeNextRunMs(config.loop || {});
    const targetIso = new Date(Date.now() + waitMs).toISOString();
    console.log();
    log.info(`✨ Selesai iteration #${iter}. Next run in ${paint('cyan', formatDuration(waitMs))} (≈ ${targetIso}).`);
    log.info(paint('gray', '   (Ctrl+C buat stop loop)'));
    await sleep(waitMs);
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(paint('red', `\nFatal: ${err.stack || err.message || err}`));
    process.exit(1);
  });
}

module.exports = {
  runOnce,
  loadConfig,
  loadAccountsAndProxies,
  computeNextRunMs,
  formatDuration,
  formatTaskSummary,
};
