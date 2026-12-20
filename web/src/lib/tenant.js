export const TENANT_CACHE_TTL_MS = 30_000;

const parseList = (raw) =>
  (raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

export function normalizeHost(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
}

export function getProxySecrets() {
  return parseList(process.env.PROXY_SECRET);
}

// During rotation ("old,new"), send the last value (matches caddy/setup.sh)
export function getActiveProxySecret() {
  const secrets = getProxySecrets();
  return secrets[secrets.length - 1] || '';
}

export function getOwnHosts() {
  return new Set(parseList(process.env.OWN_HOSTS).map(normalizeHost));
}

export function getApiBaseUrl() {
  return (process.env.API_URL || '').trim().replace(/\/+$/, '');
}

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function hasValidProxySecret(provided) {
  const trimmed = (provided || '').trim();
  const secrets = getProxySecrets();
  if (!trimmed || secrets.length === 0) return false;
  return secrets.some((secret) => safeEqual(trimmed, secret));
}

