'use strict';

const axios = require('axios');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { SocksProxyAgent } = require('socks-proxy-agent');
const { CookieJar } = require('tough-cookie');
const { wrapper: axiosCookieJarSupport } = require('axios-cookiejar-support');

const { pick, randomInt } = require('./utils');

// Profil "browser" plausible (Chrome / Edge / Firefox di Windows + macOS).
// User-agent dipasangkan dengan sec-ch-ua yang konsisten supaya tidak terdeteksi mismatch.
const BROWSER_PROFILES = [
  {
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    secChUa: '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    secChUaPlatform: '"Windows"',
    acceptLanguage: 'en-US,en;q=0.9',
  },
  {
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    secChUa: '"Chromium";v="130", "Google Chrome";v="130", "Not?A_Brand";v="99"',
    secChUaPlatform: '"Windows"',
    acceptLanguage: 'en-US,en;q=0.9,id;q=0.8',
  },
  {
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36 Edg/129.0.0.0',
    secChUa: '"Microsoft Edge";v="129", "Not=A?Brand";v="8", "Chromium";v="129"',
    secChUaPlatform: '"Windows"',
    acceptLanguage: 'en-US,en;q=0.9',
  },
  {
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    secChUa: '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    secChUaPlatform: '"macOS"',
    acceptLanguage: 'en-US,en;q=0.9',
  },
];

function pickProfile() {
  return pick(BROWSER_PROFILES);
}

function buildProxyAgent(proxyUrl) {
  if (!proxyUrl) return null;
  if (/^socks/i.test(proxyUrl)) return new SocksProxyAgent(proxyUrl);
  return new HttpsProxyAgent(proxyUrl);
}

function maskProxy(proxyUrl) {
  if (!proxyUrl) return null;
  return proxyUrl.replace(/(\/\/)([^@/]+)@/, (_m, p1) => `${p1}***@`);
}

class RhunaSession {
  constructor({ config, proxy = null, profile = null }) {
    this.config = config;
    this.proxyUrl = proxy;
    this.profile = profile || pickProfile();
    this.token = null;
    this.proxyAgent = buildProxyAgent(proxy);

    // Cookie jar per session (penting: server SIWA pakai cookie untuk
    // korelasi GET /auth/siwa/input ↔ POST /auth/siwa/verify).
    this.jar = new CookieJar();

    const axiosOpts = {
      timeout: config.timeouts?.requestMs ?? 30000,
      validateStatus: (status) => status >= 200 && status < 400,
      maxRedirects: 5,
      withCredentials: true,
      jar: this.jar,
    };
    if (this.proxyAgent) {
      axiosOpts.httpAgent = this.proxyAgent;
      axiosOpts.httpsAgent = this.proxyAgent;
      axiosOpts.proxy = false; // pakai agent, jangan double proxy
    }
    this.http = axiosCookieJarSupport(axios.create(axiosOpts));
  }

  setToken(token) {
    this.token = token;
  }

  proxyLabel() {
    return maskProxy(this.proxyUrl) || 'direct';
  }

  async cookieCount() {
    const cookies = await this.jar.getCookies(this.config.rhunaApiBase);
    return cookies.length;
  }

  async dumpCookies() {
    const cookies = await this.jar.getCookies(this.config.rhunaApiBase);
    return cookies.map((c) => `${c.key}=${c.value.slice(0, 12)}…`).join('; ');
  }

  baseHeaders({ withAuth = false, contentType = null } = {}) {
    const p = this.profile;
    const headers = {
      'accept': 'application/json, text/plain, */*',
      'accept-encoding': 'gzip, deflate, br',
      'accept-language': p.acceptLanguage,
      'origin': this.config.rhunaPortalOrigin,
      'referer': `${this.config.rhunaPortalOrigin}/`,
      'sec-ch-ua': p.secChUa,
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': p.secChUaPlatform,
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'cross-site',
      'user-agent': p.ua,
      'priority': 'u=1, i',
    };
    if (contentType) headers['content-type'] = contentType;
    if (withAuth && this.token) headers['authorization'] = `Bearer ${this.token}`;
    return headers;
  }

  async rhunaGet(pathStr, { withAuth = false, extraHeaders = {} } = {}) {
    const url = `${this.config.rhunaApiBase}${pathStr}`;
    return this.http.get(url, {
      headers: { ...this.baseHeaders({ withAuth }), ...extraHeaders },
    });
  }

  async rhunaPost(pathStr, body, { withAuth = false, extraHeaders = {} } = {}) {
    const url = `${this.config.rhunaApiBase}${pathStr}`;
    return this.http.post(url, body, {
      headers: { ...this.baseHeaders({ withAuth, contentType: 'application/json' }), ...extraHeaders },
    });
  }

  // Aptos public node call (pakai proxy yang sama biar konsisten dgn IP user).
  async aptosGet(pathStr) {
    const url = `${this.config.aptosApiBase}${pathStr}`;
    return this.http.get(url, {
      headers: {
        'accept': 'application/json, application/x-bcs',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': this.profile.acceptLanguage,
        'origin': this.config.rhunaPortalOrigin,
        'referer': `${this.config.rhunaPortalOrigin}/`,
        'sec-ch-ua': this.profile.secChUa,
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': this.profile.secChUaPlatform,
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'cross-site',
        'user-agent': this.profile.ua,
      },
    });
  }

  async aptosView(payload) {
    const url = `${this.config.aptosApiBase}/v1/view`;
    return this.http.post(url, payload, {
      headers: {
        'accept': 'application/json',
        'content-type': 'application/json',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': this.profile.acceptLanguage,
        'origin': this.config.rhunaPortalOrigin,
        'referer': `${this.config.rhunaPortalOrigin}/`,
        'sec-ch-ua': this.profile.secChUa,
        'sec-ch-ua-mobile': '?0',
        'sec-ch-ua-platform': this.profile.secChUaPlatform,
        'sec-fetch-dest': 'empty',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'cross-site',
        'user-agent': this.profile.ua,
      },
    });
  }
}

module.exports = {
  RhunaSession,
  pickProfile,
  buildProxyAgent,
  maskProxy,
};
