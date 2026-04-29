'use strict';

const {
  createSignInMessage,
  createSignInSigningMessage,
  CURRENT_SERIALIZATION_VERSION,
} = require('@aptos-labs/siwa');

const { humanDelay, withRetry, shortenAddr } = require('./utils');
const { runTasksForMode } = require('./tasks');

// Address kontrak ANS Router (sama dengan yang dipanggil portal.rhuna.io)
const ANS_ROUTER = '0x867ed1f6bf916171b1de3ee92849b8978b7d1b9e0a8cc982a3d19d535dfd9c0c';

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
  // Network-level errors
  const code = err?.code;
  if (code && ['ECONNRESET', 'ECONNABORTED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN'].includes(code)) return true;
  return false;
}

async function fetchSiwaInput(session, logger, retryCfg) {
  return withRetry(
    async () => {
      const resp = await session.rhunaGet('/api/v1/auth/siwa/input');
      const data = resp.data;
      if (!data || typeof data.nonce !== 'string') {
        throw new Error(`Respons input SIWA tidak valid: ${JSON.stringify(data).slice(0, 200)}`);
      }
      return data;
    },
    { ...retryCfg, logger, label: 'GET /auth/siwa/input', shouldRetry: isRetryable },
  );
}

async function ansLookup(session, address, logger) {
  // Mimic perilaku portal: ambil module router lalu panggil view get_primary_name(address)
  try {
    await session.aptosGet(`/v1/accounts/${ANS_ROUTER}/module/router`);
  } catch (err) {
    logger.warn(`ANS module fetch gagal (lanjut): ${describeAxiosError(err)}`);
  }
  try {
    await session.aptosView({
      function: `${ANS_ROUTER}::router::get_primary_name`,
      type_arguments: [],
      arguments: [address],
    });
  } catch (err) {
    logger.warn(`ANS view get_primary_name gagal (lanjut): ${describeAxiosError(err)}`);
  }
}

function buildSiwaInput({ serverInput, address, config }) {
  return {
    domain: serverInput.domain,
    address,
    statement: serverInput.statement,
    uri: `https://${serverInput.domain}`,
    version: config.siwaVersion || '1',
    nonce: serverInput.nonce,
    chainId: config.aptosChainId || 'aptos:mainnet',
  };
}

function signSiwa({ input, account }) {
  const fullMessage = createSignInMessage(input);
  const signingMessage = createSignInSigningMessage(fullMessage);
  const signature = account.privateKey.sign(signingMessage);
  return { fullMessage, signingMessage, signature };
}

function buildSerializedOutput({ input, account, signature }) {
  // Format wire SIWA mengikuti CURRENT_SERIALIZATION_VERSION dari @aptos-labs/siwa.
  return {
    version: CURRENT_SERIALIZATION_VERSION,
    type: 'ed25519',
    signature: signature.bcsToHex().toString(),
    input,
    publicKey: account.publicKey.bcsToHex().toString(),
  };
}

async function verifySiwa(session, output, logger, retryCfg) {
  return withRetry(
    async () => {
      const resp = await session.rhunaPost('/api/v1/auth/siwa/verify', { output });
      const data = resp.data;
      if (!data || data.success !== true || typeof data.token !== 'string') {
        throw new Error(`Verify gagal: ${JSON.stringify(data).slice(0, 400)}`);
      }
      return data;
    },
    { ...retryCfg, logger, label: 'POST /auth/siwa/verify', shouldRetry: isRetryable },
  );
}

async function fetchProfile(session, logger, retryCfg) {
  return withRetry(
    async () => {
      const resp = await session.rhunaGet('/api/v1/pulsar/social-pay/me', { withAuth: true });
      return resp.data;
    },
    { ...retryCfg, logger, label: 'GET /pulsar/social-pay/me', shouldRetry: isRetryable },
  );
}

async function validateToken(session, token, logger, retryCfg) {
  return withRetry(
    async () => {
      const resp = await session.rhunaPost('/api/v1/auth/validate', { token }, { withAuth: true });
      return resp.data;
    },
    { ...retryCfg, logger, label: 'POST /auth/validate', shouldRetry: isRetryable },
  );
}

async function loginAccount({ session, accountInfo, config, mode, applyRef, logger }) {
  const address = accountInfo.address;
  const delays = config.delays || {};
  const retryCfg = config.retry || {};

  logger.step(`Login ${shortenAddr(address)} via ${session.proxyLabel()}`);

  // 1. Ambil challenge SIWA
  logger.info('Fetch SIWA challenge…');
  const serverInput = await fetchSiwaInput(session, logger, retryCfg);
  logger.info(`Nonce: ${serverInput.nonce} · domain: ${serverInput.domain}`);

  // Pastikan server set cookie session (untuk korelasi /input ↔ /verify)
  const cookieCount = await session.cookieCount();
  if (cookieCount === 0) {
    logger.warn('Server tidak men-set cookie pada /siwa/input → verify mungkin gagal (input_not_found).');
  } else {
    logger.info(`Cookie tersimpan: ${cookieCount}`);
  }

  await humanDelay(delays.afterFetchInputMs);

  // 2. (opsional) ANS lookup untuk mimic perilaku portal
  if (config.doAnsLookup !== false) {
    logger.info('ANS primary-name lookup…');
    await ansLookup(session, address, logger);
    await humanDelay(delays.ansLookupMs);
  }

  // 3. Build & sign SIWA message
  await humanDelay(delays.beforeSignMs);
  const input = buildSiwaInput({ serverInput, address, config });
  const { signature } = signSiwa({ input, account: accountInfo.account });
  const output = buildSerializedOutput({ input, account: accountInfo.account, signature });
  logger.info('Pesan SIWA ditandatangani');

  await humanDelay(delays.afterSignMs);

  // 4. Verify ke server → dapat JWT
  logger.info('Verify signature ke Rhuna…');
  const verifyData = await verifySiwa(session, output, logger, retryCfg);
  session.setToken(verifyData.token);
  logger.ok(`Login OK · token len=${verifyData.token.length}`);

  // 5. (opsional) ambil profile
  let profile = null;
  if (config.fetchProfile !== false) {
    await humanDelay(delays.beforeMeMs);
    try {
      profile = await fetchProfile(session, logger, retryCfg);
      const tw = profile?.twitterMetadata?.username ? `@${profile.twitterMetadata.username}` : null;
      const dc = profile?.discordMetadata?.username ? `discord:${profile.discordMetadata.username}` : null;
      const meta = [tw, dc].filter(Boolean).join(' · ') || 'no socials linked';
      logger.ok(`Profile fetched · ${meta}`);
    } catch (err) {
      logger.warn(`Fetch profile gagal: ${describeAxiosError(err)}`);
    }
  }

  // 6. (opsional) validate token (kayak portal lakuin)
  if (config.callValidate !== false) {
    await humanDelay(delays.beforeValidateMs);
    try {
      const v = await validateToken(session, verifyData.token, logger, retryCfg);
      if (v?.valid) logger.ok('Token validated');
      else logger.warn(`Token validate respons aneh: ${JSON.stringify(v).slice(0, 200)}`);
    } catch (err) {
      logger.warn(`Validate gagal: ${describeAxiosError(err)}`);
    }
  }

  // 7. Run tasks (daily check-in + optional one-time tasks tergantung mode)
  let tasksResult = null;
  if (config.claimDailyCheckin !== false) {
    try {
      tasksResult = await runTasksForMode({ session, config, mode: mode || 'old', applyRef: !!applyRef, logger });
    } catch (err) {
      const msg = describeAxiosError(err);
      logger.err(`Run tasks gagal: ${msg}`);
      tasksResult = { error: msg };
    }
  }

  return {
    token: verifyData.token,
    user: verifyData.user,
    profile,
    tasks: tasksResult,
  };
}

module.exports = {
  loginAccount,
  describeAxiosError,
};
