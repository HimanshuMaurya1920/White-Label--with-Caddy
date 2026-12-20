import { headers } from 'next/headers';
import TenantItems from '../components/TenantItems';
import { getActiveProxySecret, getApiBaseUrl } from '../lib/tenant';

export const dynamic = 'force-dynamic';

const decodeHeader = (reqHeaders, name, fallback = '') => {
  const val = reqHeaders.get(name);
  if (!val) return fallback;
  try {
    return decodeURIComponent(val);
  } catch {
    return fallback;
  }
};

export default async function HomePage() {
  const reqHeaders = await headers();
  const tenant = {
    slug: decodeHeader(reqHeaders, 'x-wl-tenant', 'own'),
    name: decodeHeader(reqHeaders, 'x-wl-name', 'White-Label Platform'),
    color: decodeHeader(reqHeaders, 'x-wl-color', '#1e3a8a'),
    apiUrl: decodeHeader(reqHeaders, 'x-wl-api-url', ''),
    apiHost: decodeHeader(reqHeaders, 'x-wl-api-host', ''),
    host: decodeHeader(reqHeaders, 'x-wl-host', ''),
  };

  let initialItems = [];
  let initialError = '';
  const apiBase = getApiBaseUrl();
  const secret = getActiveProxySecret();

  if (apiBase && secret) {
    try {
      const fetchHeaders = {};
      if (tenant.slug !== 'own' && tenant.apiHost) {
        fetchHeaders['X-Customer-Host'] = tenant.apiHost;
        fetchHeaders['X-Proxy-Secret'] = secret;
      }
      const res = await fetch(`${apiBase}/api/items`, {
        headers: fetchHeaders,
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        const data = await res.json();
        initialItems = Array.isArray(data) ? data : [];
      } else {
        initialError = `Failed to load initial items (${res.status})`;
      }
    } catch {
      initialError = 'Unable to reach API during server render';
    }
  }

  return (
    <TenantItems
      tenant={tenant}
      initialItems={initialItems}
      initialError={initialError}
    />
  );
}

