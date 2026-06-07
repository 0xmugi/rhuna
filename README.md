# Rhuna Daily Login Bot

Bot login otomatis ke `portal.rhuna.io` (Pulsar / Social Pay) di jaringan **Aptos Mainnet**, pakai standar **Sign-In With Aptos (SIWA)**. Aman buat dipakai daily — flow request-nya didesain agar mirip browser asli (bukan kelihatan kayak bot).

## Yang dilakukan bot per akun

1. `GET /api/v1/auth/siwa/input` — minta nonce/domain/statement dari Rhuna.
2. (opsional) `GET /v1/accounts/<router>/module/router` & `POST /v1/view` ke Aptos node — meniru ANS primary-name lookup yang dilakukan portal.
3. Build pesan SIWA + tanda tangan Ed25519 lokal pakai `@aptos-labs/siwa`.
4. `POST /api/v1/auth/siwa/verify` — kirim signature, dapat JWT.
5. (opsional) `GET /api/v1/pulsar/social-pay/me` — fetch profil.
6. (opsional) `POST /api/v1/auth/validate` — validasi token (sama seperti yang portal lakukan setelah login).
7. **(opsional, AKUN BARU only)** `POST /api/v1/pulsar/challenges/<campaign>/create-referral/<group>` — apply referral code dari `config.json` (max N akun pertama, default 10).
8. **Run tasks** (`GET /api/v1/pulsar/challenges/<campaign>/tasks-status/<group>` lalu `POST /api/v1/pulsar/challenges/do-task` per task). Behaviornya tergantung mode:

   - **AKUN LAMA**: cuma **Daily Check-in** (skip otomatis kalau `hasCheckedInToday: true`).
   - **AKUN BARU**: Daily Check-in **plus** semua one-time task:
     - **Quiz Q1–Q5** (jawaban di `src/quiz-answers.js`, match by description)
     - **Rhuna on Acc Podcast**, **Spicenet Portal**, **LinkedIn Follow**, **xMoney Portal**, **Swapper Portal**, **Join Rhuna Telegram** (click-style claim, tinggal POST do-task)
     - **Chain-in Telegram** (perlu input kode `rhunaevents` ke `extraArguments`)

   Task yang sudah `SUCCESSFUL` atau masih cooldown otomatis di-skip. Setelah claim selesai, bot refetch tasks-status untuk hitung **point sebelum vs sesudah** dan tampilin per akun.

   Dua list di `src/tasks.js` ngatur tipe task ini:
   - `NEW_ACCOUNT_LINK_TASKS` — match by title regex, kirim `extraArguments: []`.
   - `NEW_ACCOUNT_CODE_TASKS` — match by title regex, kirim `extraArguments: [code]`.

   Tinggal tambah entry baru `{ titleRx, code?, label }` kalau Rhuna nambah task baru.

## Mode picker (2-step)

Saat dijalanin, bot akan minta dua pilihan:

**Step 1: tipe akun**
```
1) AKUN BARU  — apply referral + kerjain semua task one-time + daily
   · Apply referral code: <dari config.referral.code>
   · Max <N> akun pertama yang apply referral, sisanya skip
2) AKUN LAMA  — cuma daily check-in
```

**Step 2: looping?**
```
1) SEKALI RUN  — jalanin sekarang lalu exit
2) LOOP DAILY  — jalanin sekarang, lalu tiap hari jadwal random antara
                 00:00–04:00 UTC (07:00–11:00 WIB), karena reset daily
                 Rhuna jam 00:00 UTC.
```

Untuk skip prompt (cocok buat scheduler/cron):

```bash
node .                            # default: akun baru, sekali run
node . --mode=new --once          # akun baru, sekali run
node . --mode=old --loop          # akun lama, loop daily
node . --mode=old --run=loop      # alias
```

## Referral

Atur di `config.json`:

```json
"referral": {
  "code": "whimsical-echo-4424",
  "maxAccounts": 10
}
```

- `code` — kode referral yang akan di-apply ke akun baru. Set ke `""` atau `null` buat skip.
- `maxAccounts` — batas berapa akun pertama yang akan apply (default 10, sesuai limit Rhuna). Akun ke-(N+1) dst akan di-skip dengan log warning.
- Cuma berlaku di mode **AKUN BARU**. Akun ke-`i` (0-indexed) akan apply kalau `i < maxAccounts`.
- Server respons 400/409 (sudah pernah apply / batas tercapai) di-treat sebagai `skipped: already_or_full` (bukan error fatal).

## Loop daily

Atur window waktu di `config.json`:

```json
"loop": {
  "utcWindowStartHour": 0,
  "utcWindowEndHour": 4
}
```

Setelah selesai 1 iterasi, bot hitung waktu run berikutnya: `(UTC midnight besok) + random(start..end)` jam. Jadi tiap hari waktu run berbeda, bukan jam pasti.

Antar request ada delay random (manusiawi), antar akun ada cooldown random, header HTTP meniru Chrome/Edge di Windows/macOS, dan request ke Aptos public node ikut lewat proxy yang sama supaya konsisten dengan IP login.

## Persyaratan

- **Node.js ≥ 18** (yang sudah punya Web Crypto API + `fetch`).
- Akses internet dari mesin yang menjalankan bot (atau pakai proxy).

## Setup

```powershell
# di folder project
npm install
```

Lalu siapkan dua file ini:

### 1. `accounts.txt`

Salin dari template:

```powershell
copy accounts.example.txt accounts.txt
```

Isi 1 akun per baris. Format yang didukung:

| Format | Contoh |
| --- | --- |
| Private key Ed25519 hex (64 char, dengan/tanpa `0x`) | `0xabcdef...` |
| Private key AIP-80 | `ed25519-priv-0xabcdef...` |
| Mnemonic 12/15/18/21/24 kata | `word1 word2 ... word12` |
| Mnemonic + derivation path | `word1 ... word12 \| m/44'/637'/0'/1'/0'` |

Default derivation path Aptos: `m/44'/637'/0'/0'/0'` (sama dengan Petra default account-0).

> Baris kosong & baris yang diawali `#` diabaikan.

### 2. `proxies.txt` *(opsional)*

Salin dari template:

```powershell
copy proxies.example.txt proxies.txt
```

Format per baris:

```
http://user:pass@host:port
http://host:port
socks5://user:pass@host:port
host:port:user:pass
host:port
```

Kalau jumlah proxy lebih sedikit dari akun, proxy akan dipakai berulang (round-robin). Kalau file tidak ada / kosong, bot jalan tanpa proxy.

## Konfigurasi (`config.json`)

```jsonc
{
  "rhunaApiBase": "https://rhuna-services-x4ige.ondigitalocean.app",
  "rhunaPortalOrigin": "https://portal.rhuna.io",
  "aptosApiBase": "https://api.mainnet.aptoslabs.com",
  "aptosChainId": "aptos:mainnet",
  "siwaVersion": "1",
  "defaultDerivationPath": "m/44'/637'/0'/0'/0'",
  "shuffleAccounts": true,        // acak urutan akun setiap run
  "fetchProfile": true,           // hit /pulsar/social-pay/me setelah login
  "callValidate": true,           // hit /auth/validate setelah login
  "doAnsLookup": true,            // mimic ANS primary-name lookup ke Aptos node
  "claimDailyCheckin": true,      // claim daily check-in setelah login
  "campaign": {
    "id": "rhuna-portal",
    "group": "1"
  },
  "referral": {
    "code": "whimsical-echo-4424",
    "maxAccounts": 10
  },
  "loop": {
    "utcWindowStartHour": 0,
    "utcWindowEndHour": 4
  },
  "delays": {
    "betweenAccountsMs":     { "min": 25000, "max": 95000 },
    "afterFetchInputMs":     { "min": 900,   "max": 2600  },
    "ansLookupMs":           { "min": 400,   "max": 1400  },
    "beforeSignMs":          { "min": 1500,  "max": 3500  },
    "afterSignMs":           { "min": 600,   "max": 1700  },
    "beforeMeMs":            { "min": 800,   "max": 2200  },
    "beforeValidateMs":      { "min": 700,   "max": 1900  },
    "beforeReferralMs":      { "min": 1500,  "max": 3500  },
    "beforeTasksStatusMs":   { "min": 1200,  "max": 3000  },
    "afterClaimsRefetchMs":  { "min": 800,   "max": 2000  },
    "beforeCheckinClaimMs":  { "min": 1500,  "max": 3500  },
    "beforeQuizClaimMs":     { "min": 1800,  "max": 4500  },
    "beforeLinkClaimMs":     { "min": 1800,  "max": 4500  }
  },
  "retry": {
    "maxAttempts": 3,
    "baseMs": 4000,
    "factor": 2,
    "jitterMs": 1500
  },
  "timeouts": { "requestMs": 30000 }
}
```

Atur `delays.betweenAccountsMs` untuk akun banyak. Untuk daily login, range 25-95 detik antar akun cukup natural.

## Smoke test (opsional, tanpa hit jaringan)

Verifikasi format wire SIWA dengan signing & verifying lokal pakai library `@aptos-labs/siwa` yang persis sama dengan yang dipakai server Rhuna:

```powershell
npm run smoketest
```

Kalau muncul `signature : VALID` & `message : VALID`, format request kita 100% sama dengan yang akan diterima server.

## Menjalankan

```powershell
npm start
```

Output contoh:

```
[1/3 0x7f7e6e…adeff2] STEP  Login 0x7f7e6e…adeff2 via direct
[1/3 0x7f7e6e…adeff2] INFO  Fetch SIWA challenge…
[1/3 0x7f7e6e…adeff2] INFO  Nonce: rpDEk1NZEB2ewIGs · domain: portal.rhuna.io
[1/3 0x7f7e6e…adeff2] INFO  ANS primary-name lookup…
[1/3 0x7f7e6e…adeff2] INFO  Pesan SIWA ditandatangani
[1/3 0x7f7e6e…adeff2] INFO  Verify signature ke Rhuna…
[1/3 0x7f7e6e…adeff2] OK    Login OK · token len=348
[1/3 0x7f7e6e…adeff2] OK    Profile fetched · @0xss_ · discord:0xmugi
[1/3 0x7f7e6e…adeff2] OK    Token validated
```

## Jalanin via scheduler (daily)

### Windows Task Scheduler

1. Buka **Task Scheduler** → **Create Basic Task**.
2. Trigger: Daily, jam pilihan kamu (misal 09:15).
3. Action: **Start a program**:
   - Program: `node`
   - Argument: `index.js`
   - Start in: `C:\Users\gilan\OneDrive\Documents\Bot Garapan\rhuna-daily`

### cron (Linux/macOS)

```cron
15 9 * * * cd /path/ke/rhuna-daily && /usr/bin/node index.js >> run.log 2>&1
```

## Troubleshooting

- **`Verify gagal: ... message_*_mismatch`** → field SIWA yang dibandingkan server beda. Coba ubah `siwaVersion` di `config.json` atau cek apakah server upgrade format. Lihat juga payload yang dikirim di stdout (set `DEBUG=1` kalau perlu).
- **`ECONNRESET / ETIMEDOUT`** → biasanya proxy issue. Bot otomatis retry sampai `retry.maxAttempts`.
- **`Baris X di accounts.txt invalid`** → format kunci/mnemonic salah. Pastikan hex 64 char atau jumlah kata mnemonic valid.
- **Endpoint kena 401/403** → token expired (langka karena bot login fresh tiap run). Coba run ulang.

## Catatan keamanan

- `accounts.txt` & `proxies.txt` sudah di-`.gitignore`. Jangan commit.
- Bot ini hanya **menandatangani pesan off-chain** (SIWA). Tidak ada transaksi on-chain, jadi gas APT kamu aman.
- Private key tidak pernah dikirim ke server manapun. Hanya signature Ed25519 (64 byte) yang dikirim ke `portal.rhuna.io`.

## Struktur project

```
rhuna-daily/
├── index.js                # entry point, orkestrasi semua akun
├── config.json             # tweakable config
├── accounts.example.txt    # template accounts.txt
├── proxies.example.txt     # template proxies.txt
├── package.json
└── src/
    ├── client.js           # axios + proxy + header browser
    ├── login.js            # flow SIWA + verify + me + validate
    ├── utils.js            # logger, delay, retry, helpers
    └── wallet.js           # parse private key / mnemonic → Aptos Account
```
