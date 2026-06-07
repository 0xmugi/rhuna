'use strict';

// Make sure stdout flushes (pm2 buffering workaround).
try { process.stdout._handle?.setBlocking?.(true); } catch (_e) { /* ignore */ }

const fs = require('fs');
const path = require('path');
const TelegramBot = require('node-telegram-bot-api');

const {
  runOnce,
  loadConfig,
  loadAccountsAndProxies,
  computeNextRunMs,
  formatDuration,
} = require('./index');

// ────────────────────────────────────────────────────────────────────────────
// Config (env > tele-config.json)
// ────────────────────────────────────────────────────────────────────────────
const TELE_CONFIG_FILE = path.join(__dirname, 'tele-config.json');

function loadTeleConfig() {
  let fileCfg = {};
  if (fs.existsSync(TELE_CONFIG_FILE)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(TELE_CONFIG_FILE, 'utf8'));
    } catch (e) {
      console.error('[tele-config parse fail]', e.message);
    }
  }
  const token = process.env.TELE_BOT_TOKEN || fileCfg.botToken;
  const ownerId = parseInt(process.env.TELE_OWNER_ID || fileCfg.ownerId, 10);
  if (!token) throw new Error('Missing botToken (set TELE_BOT_TOKEN env or tele-config.json).');
  if (!ownerId || Number.isNaN(ownerId)) throw new Error('Missing ownerId.');
  return { token, ownerId };
}

const { token: BOT_TOKEN, ownerId: OWNER_ID } = loadTeleConfig();
const STATE_FILE = path.join(__dirname, '.tele-state.json');

// ────────────────────────────────────────────────────────────────────────────
// State (in-memory + persisted to disk)
// ────────────────────────────────────────────────────────────────────────────
const state = {
  runStatus: 'idle',           // 'idle' | 'running'
  runMode: null,               // 'new' | 'old'
  loopActive: false,
  loopMode: null,              // 'new' | 'old'
  loopChatId: null,
  loopTimer: null,
  abortController: null,
  nextRunAt: null,
  lastRunAt: null,
  lastSummary: null,
  iter: 0,
};

function persist() {
  const data = {
    loopActive: state.loopActive,
    loopMode: state.loopMode,
    loopChatId: state.loopChatId,
    nextRunAt: state.nextRunAt,
    lastRunAt: state.lastRunAt,
    lastSummary: state.lastSummary,
    iter: state.iter,
  };
  try { fs.writeFileSync(STATE_FILE, JSON.stringify(data, null, 2)); } catch (e) {
    console.error('[persist fail]', e.message);
  }
}

function restore() {
  if (!fs.existsSync(STATE_FILE)) return;
  try {
    const data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    Object.assign(state, data);
  } catch (e) {
    console.error('[restore fail]', e.message);
  }
}

// ────────────────────────────────────────────────────────────────────────────
// Bot
// ────────────────────────────────────────────────────────────────────────────
const bot = new TelegramBot(BOT_TOKEN, { polling: true });
console.log(`[tele-bot] Booting · OWNER_ID=${OWNER_ID}`);

bot.on('polling_error', (err) => console.error('[polling_error]', err?.message || err));

function isAuthorized(userId) {
  return Number(userId) === Number(OWNER_ID);
}

async function send(chatId, text, opts = {}) {
  try {
    return await bot.sendMessage(chatId, text, { parse_mode: 'Markdown', ...opts });
  } catch (e) {
    if (/can't parse entities/i.test(e.message || '')) {
      try {
        const fallback = { ...opts };
        delete fallback.parse_mode;
        return await bot.sendMessage(chatId, text, fallback);
      } catch (_e) { /* ignore */ }
    }
    console.error('[send fail]', e.message);
    return null;
  }
}

async function editMessage(chatId, messageId, text, opts = {}) {
  try {
    return await bot.editMessageText(text, {
      chat_id: chatId,
      message_id: messageId,
      parse_mode: 'Markdown',
      ...opts,
    });
  } catch (e) {
    if (!/message is not modified/i.test(e.message || '')) {
      // ignore rate-limit and modify-noop spam, log others
      if (!/Too Many Requests/i.test(e.message || '')) {
        console.error('[edit fail]', e.message);
      }
    }
    return null;
  }
}

function statusEmoji() {
  if (state.runStatus === 'running') return '🟡 Running';
  if (state.loopActive) return '🟢 Loop active';
  return '⚪ Idle';
}

function buildMenu() {
  const buttons = [];
  if (state.runStatus === 'idle' && !state.loopActive) {
    buttons.push([
      { text: '▶️ Run BARU (sekali)', callback_data: 'run_new' },
      { text: '▶️ Run LAMA (sekali)', callback_data: 'run_old' },
    ]);
    buttons.push([
      { text: '🔄 Loop BARU (daily)', callback_data: 'loop_new' },
      { text: '🔄 Loop LAMA (daily)', callback_data: 'loop_old' },
    ]);
  }
  if (state.runStatus === 'running') {
    buttons.push([{ text: '🛑 Stop Run', callback_data: 'stop_run' }]);
  }
  if (state.loopActive && state.runStatus === 'idle') {
    buttons.push([{ text: '🛑 Stop Loop', callback_data: 'stop_loop' }]);
  }
  if (state.loopActive && state.runStatus === 'running') {
    buttons.push([{ text: '🛑 Stop Loop (after run)', callback_data: 'stop_loop' }]);
  }
  buttons.push([
    { text: '📊 Status', callback_data: 'status' },
    { text: '📜 Last Summary', callback_data: 'last_summary' },
  ]);
  return { reply_markup: { inline_keyboard: buttons } };
}

function statusText() {
  let s = `*Rhuna Daily Bot*\n${statusEmoji()}\n`;
  if (state.runStatus === 'running') {
    s += `Mode aktif: ${state.runMode === 'new' ? 'AKUN BARU' : 'AKUN LAMA'}\n`;
  }
  if (state.loopActive) {
    s += `Loop: *${state.loopMode === 'new' ? 'AKUN BARU' : 'AKUN LAMA'}* · iter #${state.iter}\n`;
    if (state.nextRunAt && state.runStatus === 'idle') {
      const ms = state.nextRunAt - Date.now();
      if (ms > 0) s += `Next run: in *${formatDuration(ms)}*\n`;
      else s += `Next run: now\n`;
    }
  }
  if (state.lastRunAt) {
    const ago = formatDuration(Date.now() - state.lastRunAt);
    s += `Last run: ${ago} ago\n`;
  }
  return s;
}

// ────────────────────────────────────────────────────────────────────────────
// Run logic
// ────────────────────────────────────────────────────────────────────────────
function escapeMd(s) {
  // Escape only the chars that break Markdown legacy parser
  return String(s || '').replace(/([_*`\[])/g, '\\$1');
}

function shortAddr(addr) {
  if (!addr) return '?';
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

function formatTaskMini(t) {
  if (!t) return '';
  const parts = [];
  if (t.daily?.ok) parts.push('d');
  if ((t.codes || []).some((c) => c.ok)) parts.push(`c${t.codes.filter((c) => c.ok).length}`);
  if ((t.quiz || []).some((q) => q.ok)) parts.push(`q${t.quiz.filter((q) => q.ok).length}`);
  if ((t.links || []).some((l) => l.ok)) parts.push(`l${t.links.filter((l) => l.ok).length}`);
  if (t.referral?.ok) parts.push('r');
  return parts.length ? `[${parts.join('+')}]` : '';
}

function formatRunSummary(results, mode, elapsed) {
  const modeLabel = mode === 'new' ? 'AKUN BARU' : 'AKUN LAMA';
  const total = results.success + results.failed;
  let s = `${results.aborted ? '🛑' : '✅'} *Run selesai* · *${modeLabel}*\n`;
  s += `Durasi: ${elapsed} · Akun: ${total}\n`;
  s += `Sukses: ✓${results.success}${results.failed > 0 ? ` · Gagal: ✗${results.failed}` : ''}\n`;
  s += `Total earned: *+${(results.totalDelta || 0).toFixed(0)} pts*\n`;

  if (results.failed > 0) {
    const failList = results.details.filter((d) => !d.ok).slice(0, 5);
    s += `\n*Gagal:*\n`;
    for (const d of failList) {
      s += `• ${shortAddr(d.address)} — ${escapeMd((d.error || '').slice(0, 80))}\n`;
    }
    if (results.failed > 5) s += `… dan ${results.failed - 5} lagi.\n`;
  }
  return s;
}

function createSimpleLogger() {
  // Pass-through ke stdout (yang dimakan pm2 logs).
  return {
    info: (...a) => console.log('[info]', ...a),
    ok: (...a) => console.log('[ok]', ...a),
    warn: (...a) => console.warn('[warn]', ...a),
    err: (...a) => console.error('[err]', ...a),
    step: (...a) => console.log('[step]', ...a),
    raw: (...a) => console.log(...a),
  };
}

async function executeRun(chatId, mode) {
  if (state.runStatus === 'running') {
    return send(chatId, '⚠️ Sudah ada run aktif. Tunggu selesai atau Stop dulu.', buildMenu());
  }
  state.runStatus = 'running';
  state.runMode = mode;
  state.abortController = new AbortController();
  persist();

  let config;
  let accounts;
  let proxies;
  try {
    config = loadConfig();
    ({ accounts, proxies } = loadAccountsAndProxies(config));
  } catch (e) {
    state.runStatus = 'idle';
    state.runMode = null;
    state.abortController = null;
    persist();
    return send(chatId, `❌ Gagal load config/accounts: ${e.message}`, buildMenu());
  }

  const startTime = Date.now();
  const modeLabel = mode === 'new' ? 'AKUN BARU' : 'AKUN LAMA';

  const progMsg = await send(
    chatId,
    `▶ *Run dimulai* · *${modeLabel}*\n` +
    `Akun: ${accounts.length} · Proxy: ${proxies.length}\n` +
    `\nMenunggu account pertama…`,
  );

  let lastEditAt = 0;
  let lines = [];
  let okCount = 0;
  let failCount = 0;
  let totalDelta = 0;

  const onProgress = async (event) => {
    if (event.type === 'account_done') {
      const { index, total, address, detail } = event;
      let line;
      if (detail.ok) {
        okCount++;
        const t = detail.tasks;
        const before = Number.isFinite(t?.pointsBefore) ? t.pointsBefore : 0;
        const after = Number.isFinite(t?.pointsAfter) ? t.pointsAfter : before;
        const delta = after - before;
        if (Number.isFinite(delta)) totalDelta += delta;
        const taskNote = formatTaskMini(t);
        line = `${String(index + 1).padStart(3)}/${total} ✓ ${shortAddr(address)} +${(delta || 0).toFixed(0)} ${taskNote}`;
      } else {
        failCount++;
        const errShort = (detail.error || '').slice(0, 32);
        line = `${String(index + 1).padStart(3)}/${total} ✗ ${shortAddr(address)} ${errShort}`;
      }
      lines.push(line);
      if (lines.length > 10) lines = lines.slice(-10);

      // Throttle edit ke ~1 per 2 detik biar gak spam Telegram API.
      const now = Date.now();
      if (now - lastEditAt > 2000) {
        lastEditAt = now;
        const elapsed = formatDuration(now - startTime);
        const text =
          `▶ *Run* · *${modeLabel}* · ${elapsed}\n` +
          `Progress: ${index + 1}/${total} · ✓${okCount} ✗${failCount} · *+${totalDelta.toFixed(0)} pts*\n\n` +
          '```\n' + lines.join('\n') + '\n```';
        if (progMsg?.message_id) {
          await editMessage(chatId, progMsg.message_id, text);
        }
      }
    } else if (event.type === 'aborted') {
      if (progMsg?.message_id) {
        await editMessage(
          chatId,
          progMsg.message_id,
          `🛑 *Run dihentikan* di ${event.index}/${event.total}\n` +
          `✓${okCount} ✗${failCount} · *+${totalDelta.toFixed(0)} pts*`,
        );
      }
    }
  };

  let results;
  try {
    results = await runOnce({
      mode,
      accounts,
      proxies,
      config,
      log: createSimpleLogger(),
      onProgress,
      abortSignal: state.abortController.signal,
    });
  } catch (err) {
    state.runStatus = 'idle';
    state.runMode = null;
    state.abortController = null;
    persist();
    console.error('[executeRun fatal]', err);
    return send(chatId, `❌ Run error: ${err.message || err}`, buildMenu());
  }

  state.runStatus = 'idle';
  state.runMode = null;
  state.abortController = null;
  state.lastRunAt = Date.now();

  const elapsed = formatDuration(Date.now() - startTime);
  const summary = formatRunSummary(results, mode, elapsed);
  state.lastSummary = summary;
  persist();

  // Replace progress message dengan summary (final).
  if (progMsg?.message_id) {
    await editMessage(chatId, progMsg.message_id, summary);
  } else {
    await send(chatId, summary);
  }

  return results;
}

// ────────────────────────────────────────────────────────────────────────────
// Loop
// ────────────────────────────────────────────────────────────────────────────
async function startLoop(chatId, mode) {
  if (state.loopActive) return send(chatId, '⚠️ Loop sudah aktif.', buildMenu());
  state.loopActive = true;
  state.loopMode = mode;
  state.loopChatId = chatId;
  state.iter = 0;
  persist();
  await send(
    chatId,
    `🔄 *Loop dimulai* · ${mode === 'new' ? 'AKUN BARU' : 'AKUN LAMA'}\nIterasi pertama jalan sekarang.`,
    buildMenu(),
  );
  loopIteration();
}

async function loopIteration() {
  if (!state.loopActive) return;
  state.iter += 1;
  persist();

  const chatId = state.loopChatId;
  const mode = state.loopMode;

  try {
    await executeRun(chatId, mode);
  } catch (err) {
    console.error('[loop iter fatal]', err);
    await send(chatId, `❌ Loop iter #${state.iter} fatal: ${err.message || err}`);
  }

  if (!state.loopActive) return;

  let waitMs;
  try {
    const config = loadConfig();
    waitMs = computeNextRunMs(config.loop || {});
  } catch (_e) {
    waitMs = 24 * 60 * 60 * 1000; // fallback 24h
  }
  state.nextRunAt = Date.now() + waitMs;
  persist();

  await send(
    chatId,
    `✨ *Iter #${state.iter} done*\nNext run in *${formatDuration(waitMs)}*\n(≈ ${new Date(state.nextRunAt).toISOString()})`,
    buildMenu(),
  );

  state.loopTimer = setTimeout(loopIteration, waitMs);
}

function stopLoop(chatId) {
  if (!state.loopActive) return send(chatId, '⚪ Loop tidak aktif.', buildMenu());
  state.loopActive = false;
  if (state.loopTimer) { clearTimeout(state.loopTimer); state.loopTimer = null; }
  state.nextRunAt = null;
  if (state.abortController) state.abortController.abort();
  persist();
  return send(chatId, '🛑 *Loop dihentikan.*', buildMenu());
}

function stopRun(chatId) {
  if (state.runStatus !== 'running') return send(chatId, '⚪ Tidak ada run aktif.', buildMenu());
  if (state.abortController) state.abortController.abort();
  return send(chatId, '🛑 Stop signal terkirim. Akan stop setelah akun current selesai.');
}

// ────────────────────────────────────────────────────────────────────────────
// Handlers
// ────────────────────────────────────────────────────────────────────────────
bot.on('message', async (msg) => {
  if (!isAuthorized(msg.from?.id)) {
    console.log(`[unauthorized] from=${msg.from?.id} text=${msg.text}`);
    return;
  }
  const chatId = msg.chat.id;
  const text = (msg.text || '').trim();
  if (text === '/start' || text === '/menu' || text === '/help') {
    await send(chatId, statusText(), buildMenu());
  } else if (text === '/status') {
    await send(chatId, statusText());
  } else if (text === '/runnew') {
    executeRun(chatId, 'new').catch((e) => console.error(e));
  } else if (text === '/runold') {
    executeRun(chatId, 'old').catch((e) => console.error(e));
  } else if (text === '/loopnew') {
    startLoop(chatId, 'new').catch((e) => console.error(e));
  } else if (text === '/loopold') {
    startLoop(chatId, 'old').catch((e) => console.error(e));
  } else if (text === '/stoploop') {
    stopLoop(chatId);
  } else if (text === '/stoprun') {
    stopRun(chatId);
  } else if (text === '/lastsummary') {
    await send(chatId, state.lastSummary || '_Belum ada summary._');
  }
});

bot.on('callback_query', async (q) => {
  if (!isAuthorized(q.from?.id)) {
    return bot.answerCallbackQuery(q.id, { text: '❌ Unauthorized' });
  }
  const chatId = q.message.chat.id;
  const data = q.data;
  await bot.answerCallbackQuery(q.id);
  if (data === 'run_new') executeRun(chatId, 'new').catch((e) => console.error(e));
  else if (data === 'run_old') executeRun(chatId, 'old').catch((e) => console.error(e));
  else if (data === 'loop_new') startLoop(chatId, 'new').catch((e) => console.error(e));
  else if (data === 'loop_old') startLoop(chatId, 'old').catch((e) => console.error(e));
  else if (data === 'stop_loop') stopLoop(chatId);
  else if (data === 'stop_run') stopRun(chatId);
  else if (data === 'status') send(chatId, statusText(), buildMenu());
  else if (data === 'last_summary') send(chatId, state.lastSummary || '_Belum ada summary._');
});

// ────────────────────────────────────────────────────────────────────────────
// Boot — restore loop kalau sebelumnya aktif (misalnya bot di-restart pm2).
// ────────────────────────────────────────────────────────────────────────────
restore();

if (state.loopActive && state.loopMode && state.loopChatId) {
  console.log('[restore] Resuming loop:', state.loopMode);
  const now = Date.now();
  if (state.nextRunAt && state.nextRunAt > now) {
    const waitMs = state.nextRunAt - now;
    console.log(`[restore] Next iter in ${formatDuration(waitMs)}`);
    state.loopTimer = setTimeout(loopIteration, waitMs);
    bot.sendMessage(
      state.loopChatId,
      `🔄 Bot di-restart. Loop *${state.loopMode === 'new' ? 'AKUN BARU' : 'AKUN LAMA'}* lanjut.\nNext iter in *${formatDuration(waitMs)}*.`,
      { parse_mode: 'Markdown' },
    ).catch(() => {});
  } else {
    console.log('[restore] Next run was in past, running now');
    setImmediate(loopIteration);
  }
} else {
  bot.sendMessage(OWNER_ID, '✅ *Rhuna Daily Bot* online. Ketik /start untuk menu.', { parse_mode: 'Markdown' })
    .catch((err) => console.error('[init msg fail]', err.message));
}

console.log('[tele-bot] Ready. Awaiting commands…');

// Handle shutdown gracefully.
function shutdown(signal) {
  console.log(`[shutdown] ${signal}`);
  if (state.abortController) state.abortController.abort();
  if (state.loopTimer) clearTimeout(state.loopTimer);
  persist();
  bot.stopPolling().finally(() => process.exit(0));
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
