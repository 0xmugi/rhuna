'use strict';

const { humanDelay, withRetry } = require('./utils');
const { findQuizAnswer } = require('./quiz-answers');

// ────────────────────────────────────────────────────────────────────────────
// One-time click_link tasks yang dikerjain di mode "akun baru".
// Match by title (regex). Pakai title (bukan taskGuid) supaya tahan kalau ID
// berubah. Order di array = urutan eksekusi.
// ────────────────────────────────────────────────────────────────────────────
const NEW_ACCOUNT_LINK_TASKS = [
  { titleRx: /^Rhuna\s+on\s+Acc\s+Podcast$/i,                       label: 'Rhuna on Acc Podcast' },
  { titleRx: /^Do\s+your\s+first\s+challenges\s+on\s+Spicenet/i,    label: 'Spicenet Portal' },
  { titleRx: /^Follow\s+on\s+LinkedIn$/i,                           label: 'LinkedIn' },
  { titleRx: /^Discover\s+the\s+xMoney\s+Portal$/i,                 label: 'xMoney Portal' },
  { titleRx: /^Discover\s+the\s+Swapper\s+Portal$/i,                label: 'Swapper Portal' },
  { titleRx: /join.*rhuna.*telegram/i,                              label: 'Join Rhuna Telegram' },
  { taskGuid: '642ee463-87a6-4c24-8751-840672cb0ddd', titleRx: /upvote.*rhuna.*producthunt/i, label: 'Upvote Rhuna on ProductHunt' },
];

// ────────────────────────────────────────────────────────────────────────────
// Tasks yang butuh input kode/text (dikirim sebagai extraArguments[0]).
// Beda dari quiz: match by TITLE (bukan description). Cocok buat task tipe
// "verify by code" (masukin kode rahasia yang dikasih di Telegram dll).
// ────────────────────────────────────────────────────────────────────────────
const NEW_ACCOUNT_CODE_TASKS = [
  {
    taskGuid: '82e77321-275e-4b50-98d4-52b809d00fa4',
    titleRx: /chain[\s-]?in.*telegram/i,
    code: 'rhunaevents',
    label: 'Chain-in Telegram',
  },
];

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────
function describeAxiosError(err) {
  if (err && err.response) {
    const { status, data } = err.response;
    let body = '';
    try {
      body = typeof data === 'string' ? data : JSON.stringify(data);
    } catch (_e) {
      body = String(data);
    }
    return `HTTP ${status} ${body?.slice(0, 400) || ''}`.trim();
  }
  return err?.message || String(err);
}

function isRetryable(err) {
  const status = err?.response?.status;
  if (status && status >= 500) return true;
  if (status === 429) return true;
  const code = err?.code;
  if (code && ['ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN'].includes(code)) return true;
  return false;
}

function isCompleted(task) {
  return task?.status === 'SUCCESSFUL';
}

function isCooldown(task) {
  const ends = task?.cooldownEndsAt;
  if (!ends) return false;
  return Number(ends) > Date.now();
}

function findTaskByTarget(tasks, target, claimedGuids) {
  // Prioritas 1: match by taskGuid (paling reliable, gak peduli title berubah).
  if (target.taskGuid) {
    const byGuid = tasks.find(
      (t) => t.taskGuid === target.taskGuid && !claimedGuids?.has(t.taskGuid),
    );
    if (byGuid) return byGuid;
  }
  // Prioritas 2: match by title regex.
  if (target.titleRx) {
    return (
      tasks.find(
        (t) => target.titleRx.test(t.title || '') && !claimedGuids?.has(t.taskGuid),
      ) || null
    );
  }
  return null;
}

function totalPointsReceived(tasks) {
  if (!Array.isArray(tasks)) return 0;
  let sum = 0;
  for (const t of tasks) {
    const p = parseFloat(t?.pointsReceived || 0);
    if (Number.isFinite(p)) sum += p;
  }
  return sum;
}

function tasksStatusPath(campaign) {
  const id = campaign?.id || 'rhuna-portal';
  const group = campaign?.group || '1';
  return `/api/v1/pulsar/challenges/${encodeURIComponent(id)}/tasks-status/${encodeURIComponent(group)}`;
}

async function fetchTasksStatus(session, campaign, logger, retryCfg) {
  const path = tasksStatusPath(campaign);
  return withRetry(
    async () => {
      const resp = await session.rhunaGet(path, { withAuth: true });
      const data = resp.data;
      if (!data || !Array.isArray(data.tasksStatus)) {
        throw new Error(`Format tasks-status tidak valid: ${JSON.stringify(data).slice(0, 200)}`);
      }
      return data.tasksStatus;
    },
    { ...retryCfg, logger, label: `GET ${path}`, shouldRetry: isRetryable },
  );
}

async function postDoTask(session, body, logger, retryCfg) {
  return withRetry(
    async () => {
      const resp = await session.rhunaPost('/api/v1/pulsar/challenges/do-task', body, { withAuth: true });
      return resp.data;
    },
    { ...retryCfg, logger, label: 'POST /challenges/do-task', shouldRetry: isRetryable },
  );
}

function createReferralPath(campaign) {
  const id = campaign?.id || 'rhuna-portal';
  const group = campaign?.group || '1';
  return `/api/v1/pulsar/challenges/${encodeURIComponent(id)}/create-referral/${encodeURIComponent(group)}`;
}

async function applyReferral({ session, config, logger }) {
  const code = config.referral?.code;
  if (!code) {
    logger.info('Referral skip (config.referral.code kosong).');
    return { skipped: true, reason: 'no_code' };
  }

  const path = createReferralPath(config.campaign);
  await humanDelay(config.delays?.beforeReferralMs);
  logger.info(`Apply referral code: ${code}`);

  try {
    const resp = await session.rhunaPost(path, { referralCode: code }, { withAuth: true });
    // Server returns plain `true` (status 201) on success.
    if (resp.data === true || resp?.status === 201) {
      logger.ok(`Referral applied (${code})`);
      return { ok: true, code };
    }
    // Treat anything else as ambiguous but non-fatal.
    const body = typeof resp.data === 'string' ? resp.data : JSON.stringify(resp.data);
    logger.warn(`Referral respons aneh: ${body?.slice(0, 150)}`);
    return { ok: false, code, response: resp.data };
  } catch (err) {
    const status = err?.response?.status;
    const msg = describeAxiosError(err);
    // Common scenarios: 400/409 = sudah pernah apply, atau referral code limit reached.
    if (status === 400 || status === 409) {
      logger.warn(`Referral tidak berlaku (${msg}). Mungkin sudah ter-apply / max reached.`);
      return { skipped: true, code, reason: 'already_or_full', error: msg };
    }
    logger.err(`Referral gagal: ${msg}`);
    return { ok: false, code, error: msg };
  }
}

function isOkResponse(resp) {
  return !!resp && (resp.status === true || resp.state === 'SUCCESSFUL');
}

function findDailyCheckinTask(tasks) {
  return tasks.find(
    (t) => t.taskName === 'recurring_task' && /daily.*check.*in/i.test(t.title || ''),
  ) || null;
}

// ────────────────────────────────────────────────────────────────────────────
// Claim handlers
// ────────────────────────────────────────────────────────────────────────────
async function claimDailyCheckin({ session, tasks, config, logger }) {
  const task = findDailyCheckinTask(tasks);
  if (!task) {
    logger.warn('Daily Check-in task tidak ditemukan, skip.');
    return { skipped: true, reason: 'task_not_found' };
  }

  const raw = task.extraArguments?.[0];
  let parsed = {};
  try { parsed = raw ? JSON.parse(raw) : {}; } catch (_e) { /* ignore */ }
  const checkedIn = !!parsed.hasCheckedInToday;
  const streak = parsed.currentStreak;

  if (checkedIn) {
    return { skipped: true, reason: 'already_checked_in', state: parsed };
  }
  logger.info(`Daily Check-in · streak=${streak ?? '?'} · checkedInToday=${checkedIn}`);

  await humanDelay(config.delays?.beforeCheckinClaimMs);
  const body = { taskGuid: task.taskGuid, extraArguments: raw ? [raw] : [] };
  const resp = await postDoTask(session, body, logger, config.retry || {});
  if (isOkResponse(resp)) {
    const points = resp.points || task.points || '?';
    logger.ok(`Daily check-in CLAIMED · +${points} pts`);
    return { ok: true, points, response: resp };
  }
  logger.warn(`Daily check-in respons aneh: ${JSON.stringify(resp).slice(0, 200)}`);
  return { ok: false, response: resp };
}

async function claimQuizTasks({ session, tasks, config, logger, claimedGuids }) {
  const quizTasks = tasks
    .filter((t) => t.taskName === 'quiz' && t.isEnabled !== false)
    .sort((a, b) => (a.displayOrder ?? 0) - (b.displayOrder ?? 0));

  if (quizTasks.length === 0) {
    logger.info('Tidak ada quiz aktif.');
    return [];
  }

  const results = [];
  for (const task of quizTasks) {
    const label = task.title || task.taskGuid?.slice(0, 8) || 'quiz';
    if (isCompleted(task)) {
      results.push({ title: task.title, taskGuid: task.taskGuid, skipped: true, reason: 'already_done' });
      continue;
    }
    if (isCooldown(task)) {
      const sec = Math.ceil((task.cooldownEndsAt - Date.now()) / 1000);
      logger.warn(`Quiz "${label}" cooldown ${sec}s, skip.`);
      results.push({ title: task.title, taskGuid: task.taskGuid, skipped: true, reason: 'cooldown' });
      continue;
    }
    const answer = findQuizAnswer(task);
    if (!answer) {
      logger.warn(`Quiz "${label}" tidak ada jawaban di kamus, skip.`);
      results.push({ title: task.title, taskGuid: task.taskGuid, skipped: true, reason: 'no_answer' });
      continue;
    }

    await humanDelay(config.delays?.beforeQuizClaimMs);
    logger.info(`Quiz "${label}" → "${answer}"`);
    try {
      const body = { taskGuid: task.taskGuid, extraArguments: [answer] };
      const resp = await postDoTask(session, body, logger, config.retry || {});
      if (isOkResponse(resp)) {
        const points = resp.points || task.points || '?';
        logger.ok(`Quiz "${label}" CLAIMED · +${points} pts`);
        results.push({ title: task.title, taskGuid: task.taskGuid, ok: true, points, response: resp });
        if (claimedGuids) claimedGuids.add(task.taskGuid);
      } else {
        logger.warn(`Quiz "${label}" respons: ${JSON.stringify(resp).slice(0, 150)}`);
        results.push({ title: task.title, taskGuid: task.taskGuid, ok: false, response: resp });
      }
    } catch (err) {
      const msg = describeAxiosError(err);
      logger.err(`Quiz "${label}" gagal: ${msg}`);
      results.push({ title: task.title, taskGuid: task.taskGuid, ok: false, error: msg });
    }
  }
  return results;
}

async function claimCodeTasks({ session, tasks, config, logger, claimedGuids }) {
  const targetTasks = [];
  for (const target of NEW_ACCOUNT_CODE_TASKS) {
    const found = findTaskByTarget(tasks, target, claimedGuids);
    if (found) targetTasks.push({ task: found, code: target.code, label: target.label });
    else logger.warn(`Code task "${target.label}" tidak ditemukan di tasks-status.`);
  }
  if (targetTasks.length === 0) return [];

  const results = [];
  for (const { task, code, label } of targetTasks) {
    const displayLabel = task.title || label;
    if (isCompleted(task)) {
      results.push({ title: task.title, taskGuid: task.taskGuid, skipped: true, reason: 'already_done' });
      continue;
    }
    if (isCooldown(task)) {
      const sec = Math.ceil((task.cooldownEndsAt - Date.now()) / 1000);
      logger.warn(`Code "${displayLabel}" cooldown ${sec}s, skip.`);
      results.push({ title: task.title, taskGuid: task.taskGuid, skipped: true, reason: 'cooldown' });
      continue;
    }

    await humanDelay(config.delays?.beforeCodeClaimMs);
    logger.info(`Code "${displayLabel}" → "${code}"`);
    try {
      const body = { taskGuid: task.taskGuid, extraArguments: [code] };
      const resp = await postDoTask(session, body, logger, config.retry || {});
      if (isOkResponse(resp)) {
        const points = resp.points || task.points || '?';
        logger.ok(`Code "${displayLabel}" CLAIMED · +${points} pts`);
        results.push({ title: task.title, taskGuid: task.taskGuid, ok: true, points, response: resp });
        if (claimedGuids) claimedGuids.add(task.taskGuid);
      } else {
        logger.warn(`Code "${displayLabel}" respons: ${JSON.stringify(resp).slice(0, 150)}`);
        results.push({ title: task.title, taskGuid: task.taskGuid, ok: false, response: resp });
      }
    } catch (err) {
      const msg = describeAxiosError(err);
      logger.err(`Code "${displayLabel}" gagal: ${msg}`);
      results.push({ title: task.title, taskGuid: task.taskGuid, ok: false, error: msg });
    }
  }
  return results;
}

async function claimLinkTasks({ session, tasks, config, logger, claimedGuids }) {
  const targetTasks = [];
  for (const target of NEW_ACCOUNT_LINK_TASKS) {
    // Match by taskGuid (priority) atau title regex — taskName-agnostic.
    const found = findTaskByTarget(tasks, target, claimedGuids);
    if (found) targetTasks.push({ task: found, label: target.label });
    else logger.warn(`Link task "${target.label}" tidak ditemukan di tasks-status.`);
  }
  if (targetTasks.length === 0) return [];

  const results = [];
  for (const { task, label } of targetTasks) {
    const displayLabel = task.title || label;
    if (isCompleted(task)) {
      results.push({ title: task.title, taskGuid: task.taskGuid, skipped: true, reason: 'already_done' });
      continue;
    }
    if (isCooldown(task)) {
      const sec = Math.ceil((task.cooldownEndsAt - Date.now()) / 1000);
      logger.warn(`Link "${displayLabel}" cooldown ${sec}s, skip.`);
      results.push({ title: task.title, taskGuid: task.taskGuid, skipped: true, reason: 'cooldown' });
      continue;
    }

    await humanDelay(config.delays?.beforeLinkClaimMs);
    logger.info(`Link "${displayLabel}" claim…`);
    try {
      const body = { taskGuid: task.taskGuid, extraArguments: [] };
      const resp = await postDoTask(session, body, logger, config.retry || {});
      if (isOkResponse(resp)) {
        const points = resp.points || task.points || '?';
        logger.ok(`Link "${displayLabel}" CLAIMED · +${points} pts`);
        results.push({ title: task.title, taskGuid: task.taskGuid, ok: true, points, response: resp });
        if (claimedGuids) claimedGuids.add(task.taskGuid);
      } else {
        logger.warn(`Link "${displayLabel}" respons: ${JSON.stringify(resp).slice(0, 150)}`);
        results.push({ title: task.title, taskGuid: task.taskGuid, ok: false, response: resp });
      }
    } catch (err) {
      const msg = describeAxiosError(err);
      logger.err(`Link "${displayLabel}" gagal: ${msg}`);
      results.push({ title: task.title, taskGuid: task.taskGuid, ok: false, error: msg });
    }
  }
  return results;
}

// ────────────────────────────────────────────────────────────────────────────
// Master entry point
// ────────────────────────────────────────────────────────────────────────────
async function runTasksForMode({
  session,
  config,
  mode,
  applyRef,
  logger,
}) {
  const result = {
    mode,
    daily: null,
    quiz: [],
    codes: [],
    links: [],
    referral: null,
    pointsBefore: null,
    pointsAfter: null,
  };

  // Track taskGuid yang sudah berhasil di-claim, biar gak ke-claim 2x kalau
  // ada overlap antar kategori (jaga-jaga kalau title regex match di lebih
  // dari satu list).
  const claimedGuids = new Set();

  // 0. Apply referral code dulu kalau diminta (sebelum fetch tasks-status,
  //    siapa tau ada bonus task yang muncul).
  if (mode === 'new' && applyRef) {
    result.referral = await applyReferral({ session, config, logger });
  }

  // 1. Fetch tasks-status → hitung pointsBefore.
  await humanDelay(config.delays?.beforeTasksStatusMs);
  logger.info('Fetch tasks-status…');
  const tasks = await fetchTasksStatus(session, config.campaign, logger, config.retry || {});
  result.pointsBefore = totalPointsReceived(tasks);
  logger.info(`Points sekarang: ${result.pointsBefore.toFixed(0)}`);

  // 2. Daily check-in (kedua mode).
  result.daily = await claimDailyCheckin({ session, tasks, config, logger });

  // 3. Quiz + code + click_link cuma di mode new.
  if (mode === 'new') {
    logger.step('Mode AKUN BARU → kerjain quiz + code + click_link tasks');
    result.quiz = await claimQuizTasks({ session, tasks, config, logger, claimedGuids });
    result.codes = await claimCodeTasks({ session, tasks, config, logger, claimedGuids });
    result.links = await claimLinkTasks({ session, tasks, config, logger, claimedGuids });
  } else {
    logger.info('Mode AKUN LAMA → cuma daily check-in.');
  }

  // 4. Re-fetch tasks-status untuk pointsAfter (cuma kalau ada claim sukses).
  const anyClaimed =
    result.daily?.ok ||
    (result.quiz || []).some((q) => q.ok) ||
    (result.codes || []).some((c) => c.ok) ||
    (result.links || []).some((l) => l.ok) ||
    result.referral?.ok;

  if (anyClaimed) {
    try {
      await humanDelay(config.delays?.afterClaimsRefetchMs);
      const fresh = await fetchTasksStatus(session, config.campaign, logger, config.retry || {});
      result.pointsAfter = totalPointsReceived(fresh);
    } catch (err) {
      logger.warn(`Gagal refetch tasks-status untuk pointsAfter: ${describeAxiosError(err)}`);
      result.pointsAfter = result.pointsBefore;
    }
  } else {
    result.pointsAfter = result.pointsBefore;
  }

  return result;
}

module.exports = {
  runTasksForMode,
  applyReferral,
  fetchTasksStatus,
  findDailyCheckinTask,
  totalPointsReceived,
  describeAxiosError,
  NEW_ACCOUNT_LINK_TASKS,
  NEW_ACCOUNT_CODE_TASKS,
};
