const { createHash } = require('node:crypto');
const { getCACertificates } = require('node:tls');

const trim = (value) => value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');

let trustedRoots;
function systemTrust() {
  // Match the native core's OS roots without changing process-wide TLS settings.
  if (getCACertificates) trustedRoots ??= [...new Set([...getCACertificates('default'), ...getCACertificates('system')])];
  return trustedRoots;
}

function normalizeUuid(input) {
  if (typeof input !== 'string') return null;
  const id = input.toLowerCase();
  if (/^[\da-f]{32}$/.test(id) && id.length === 32) {
    return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
  }
  const uuid = id.startsWith('urn:uuid:') ? id.slice(9) : id.startsWith('{') && id.endsWith('}') ? id.slice(1, -1) : id;
  return uuid.length === 36 && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(uuid) ? uuid : null;
}

function normalizeHttpEndpoint(input) {
  const value = trim(input);
  const explicit = /^https?:\/\//.test(value);
  if (!explicit && value.includes('://')) throw new Error('请输入 HTTP(S) 地址');
  const url = new URL(explicit ? value : `http://${value}`);
  if (url.username || url.password || /[?#]/.test(url.href)) {
    throw new Error('请输入不带凭据、参数或片段的 HTTP(S) 地址');
  }
  const host = url.hostname.replace(/\.+$/, '');
  if (/(^|\.)localhost$/.test(host) || /^127(?:\.\d{1,3}){3}$/.test(host) || host === '[::1]' || /^\[::ffff:7f[\da-f]{2}:/.test(host)) {
    throw new Error('请使用 Host 的局域网或 Tailscale 地址，而非回环地址');
  }
  return url.href.replace(/\/+$/, '');
}

async function pairingHeader(lookup, hostId, endpoint, signal) {
  const origin = new URL(endpoint).origin;
  // HTTP uses the authority; HTTPS uses the whole origin, as in DSH browser-auth.
  const digest = createHash('sha256').update(origin.replace(/^http:\/\//, '')).digest('base64url');
  // The dsh-remote-mobile gateway has its own HttpOnly pairing cookie.
  const names = [`dsh-auth-${digest}`, 'dsh_mobile_token'];
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
  let abort;
  const timeout = new Promise((resolve) => {
    abort = () => resolve(null);
    if (deadline.aborted) abort();
    else deadline.addEventListener('abort', abort, { once: true });
  });
  try {
    if (deadline.aborted) return null;
    const pairs = await Promise.race([timeout, Promise.all(names.map(async (cookieName) => {
      const raw = await lookup({ hostId, endpoint, cookieName });
      // RFC 6265 cookie-octet; never accept whitespace or a second cookie/header.
      return typeof raw === 'string' && raw.length > 0 && raw.length <= 4096 &&
        !/[^\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]/.test(raw) ? `${cookieName}=${raw}` : null;
    }))]);
    return pairs?.filter(Boolean).join('; ') || null;
  } catch {
    return null;
  } finally {
    deadline.removeEventListener('abort', abort);
  }
}

module.exports = { normalizeHttpEndpoint, normalizeUuid, pairingHeader, systemTrust, trim };
