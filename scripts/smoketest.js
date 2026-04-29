'use strict';

// Smoke test offline: tanpa hit jaringan.
// 1. Bangun Account dari hex priv key dan dari mnemonic
// 2. Bangun SIWA input + sign
// 3. Verify sendiri pakai @aptos-labs/siwa untuk pastikan format wire valid
//
// Jalankan: node scripts/smoketest.js

const {
  createSignInMessage,
  createSignInSigningMessage,
  deserializeSignInOutput,
  verifySignInSignature,
  verifySignInMessage,
  CURRENT_SERIALIZATION_VERSION,
} = require('@aptos-labs/siwa');

const { Account, Ed25519PrivateKey } = require('@aptos-labs/ts-sdk');

const TEST_PRIV_HEX = '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const TEST_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const APTOS_PATH = "m/44'/637'/0'/0'/0'";

function buildAccountFromHex(hex) {
  return Account.fromPrivateKey({
    privateKey: new Ed25519PrivateKey(hex, false),
  });
}

function buildAccountFromMnemonic(mnemonic) {
  return Account.fromDerivationPath({ path: APTOS_PATH, mnemonic });
}

function buildSiwa(serverInput, address) {
  return {
    domain: serverInput.domain,
    address,
    statement: serverInput.statement,
    uri: `https://${serverInput.domain}`,
    version: '1',
    nonce: serverInput.nonce,
    chainId: 'aptos:mainnet',
  };
}

async function runForAccount(label, account) {
  console.log(`\n=== ${label} ===`);
  console.log('address    :', account.accountAddress.toString());
  console.log('publicKey  :', account.publicKey.toString());

  const serverInput = {
    nonce: 'rpDEk1NZEB2ewIGs',
    domain: 'portal.rhuna.io',
    statement: 'Sign in to get access to this application PulsarWohoo',
  };
  const input = buildSiwa(serverInput, account.accountAddress.toString());
  const fullMessage = createSignInMessage(input);
  const signingMessage = createSignInSigningMessage(fullMessage);
  const signature = account.privateKey.sign(signingMessage);

  const output = {
    version: CURRENT_SERIALIZATION_VERSION,
    type: 'ed25519',
    signature: signature.bcsToHex().toString(),
    input,
    publicKey: account.publicKey.bcsToHex().toString(),
  };

  console.log('--- Human readable message ---');
  console.log(fullMessage);
  console.log('--- Wire output ---');
  console.log(JSON.stringify(output, null, 2));

  // Verify via @aptos-labs/siwa (sama persis kayak yang akan dilakukan server)
  const deserialized = await deserializeSignInOutput(output);
  const sigCheck = await verifySignInSignature(deserialized);
  if (!sigCheck.valid) throw new Error(`Signature invalid: ${JSON.stringify(sigCheck)}`);
  console.log('signature  : VALID');

  const msgCheck = await verifySignInMessage({
    input: deserialized.input,
    expected: serverInput, // Server hanya simpan nonce/domain/statement → input merge OK
    publicKey: deserialized.publicKey,
  });
  if (!msgCheck.valid) throw new Error(`Message invalid: ${JSON.stringify(msgCheck)}`);
  console.log('message    : VALID');
}

(async () => {
  try {
    await runForAccount('FROM HEX', buildAccountFromHex(TEST_PRIV_HEX));
    await runForAccount('FROM MNEMONIC', buildAccountFromMnemonic(TEST_MNEMONIC));
    console.log('\nALL OK');
  } catch (err) {
    console.error('\nFAILED:', err.stack || err);
    process.exit(1);
  }
})();
