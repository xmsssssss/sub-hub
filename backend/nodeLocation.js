const axios = require('axios');
const { HttpsProxyAgent } = require('https-proxy-agent');

const PROVIDERS = Object.freeze({
  cloudflare: 'https://www.cloudflare.com/cdn-cgi/trace',
  'ip.sb': 'https://api.ip.sb/geoip',
  'ip-api': 'http://ip-api.com/json/?lang=zh-CN'
});
const DEFAULT_PROVIDER = 'cloudflare';
const LOCATION_TIMEOUT = 3500;

function parseCountryCode(provider, data) {
  let code;
  if (provider === 'cloudflare') {
    code = typeof data === 'string' ? /^loc=([A-Z]{2})\s*$/m.exec(data)?.[1] : null;
  } else if (provider === 'ip.sb') {
    code = data?.country_code;
  } else if (provider === 'ip-api' && data?.status === 'success') {
    code = data.countryCode;
  }
  return typeof code === 'string' && /^[A-Z]{2}$/.test(code) && code !== 'XX' ? code : null;
}

function applyCountryFlag(name, countryCode) {
  if (typeof countryCode !== 'string' || !/^[A-Z]{2}$/.test(countryCode)) return name;
  const flag = [...countryCode].map(letter => String.fromCodePoint(0x1f1e6 + letter.charCodeAt(0) - 65)).join('');
  const baseName = String(name || 'Proxy').trim().replace(/^[\u{1F1E6}-\u{1F1FF}]{2}\s*/u, '');
  return `${flag} ${baseName}`;
}

async function lookupCountryCode(provider, { port, username, password }) {
  const selected = Object.hasOwn(PROVIDERS, provider) ? provider : DEFAULT_PROVIDER;
  const agent = new HttpsProxyAgent(`http://${username}:${password}@127.0.0.1:${port}`);
  try {
    const { data } = await axios.get(PROVIDERS[selected], {
      httpAgent: agent,
      httpsAgent: agent,
      proxy: false,
      maxRedirects: 0,
      maxContentLength: 16 * 1024,
      signal: AbortSignal.timeout(LOCATION_TIMEOUT),
      headers: { 'User-Agent': 'sub-hub/1.0' },
      responseType: selected === 'cloudflare' ? 'text' : 'json'
    });
    return parseCountryCode(selected, data);
  } catch {
    return null;
  } finally {
    agent.destroy();
  }
}

module.exports = { PROVIDERS, DEFAULT_PROVIDER, parseCountryCode, applyCountryFlag, lookupCountryCode };
