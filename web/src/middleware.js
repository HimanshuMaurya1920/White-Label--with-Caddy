import { NextResponse } from 'next/server';
import {
  TENANT_CACHE_TTL_MS,
  getActiveProxySecret,
  getApiBaseUrl,
  getOwnHosts,
  hasValidProxySecret,
  normalizeHost,
} from './lib/tenant';

const tenantCache = new Map();

function getCached(host) {
  const entry = tenantCache.get(host);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    tenantCache.delete(host);
    return null;
  }
  return entry.data;
}

async function lookupTenant(host) {
  const cached = getCached(host);
  if (cached) return { status: 200, data: cached };

  const apiUrl = getApiBaseUrl();
  const secret = getActiveProxySecret();
  if (!apiUrl || !secret) {
    return { status: 503, error: 'Try again later (API_URL or PROXY_SECRET missing)' };
  }

  try {
    const res = await fetch(
      `${apiUrl}/api/tenant?domain=${encodeURIComponent(host)}`,
      {
        headers: {
          'X-Customer-Host': host,
          'X-Proxy-Secret': secret,
        },
        cache: 'no-store',
        signal: AbortSignal.timeout(5000),
      }
    );

    if (res.status === 404) {
      tenantCache.delete(host);
      return { status: 404, error: 'Unknown or suspended domain' };
    }
    if (res.status === 403) {
      return { status: 403, error: 'Forbidden' };
    }
    if (!res.ok) {
      return { status: 503, error: 'Try again later' };
    }

    const data = await res.json();
    tenantCache.set(host, { data, expiresAt: Date.now() + TENANT_CACHE_TTL_MS });
    return { status: 200, data };
  } catch {
    return { status: 503, error: 'Try again later' };
  }
}

export async function middleware(request) {
  const { pathname } = request.nextUrl;

  if (pathname === '/api/healthz' || pathname.startsWith('/_next/')) {
    return NextResponse.next();
  }

  // Test 4: API paths on the app domain must return 404
  if (pathname.startsWith('/api/')) {
    return new NextResponse('Not Found', { status: 404 });
  }

  const rawCustomerHost = request.headers.get('x-customer-host');
  let targetHost = '';

  if (rawCustomerHost !== null) {
    if (!hasValidProxySecret(request.headers.get('x-proxy-secret'))) {
      return new NextResponse('Forbidden', { status: 403 });
    }
    targetHost = normalizeHost(rawCustomerHost);
    if (!targetHost || /^api\./i.test(targetHost)) {
      return new NextResponse('Not Found', { status: 404 });
    }
  } else {
    const hostHeader = normalizeHost(request.headers.get('host') || '');
    const ownHosts = getOwnHosts();
    if (!ownHosts.has(hostHeader)) {
      return new NextResponse('Forbidden', { status: 403 });
    }
    targetHost = hostHeader;
  }

  const result = await lookupTenant(targetHost);
  if (result.status !== 200) {
    return new NextResponse(result.error || 'Error', { status: result.status });
  }

  const t = result.data;
  const requestHeaders = new Headers(request.headers);
  // Strip any client-supplied internal headers before setting verified values
  requestHeaders.delete('x-wl-tenant');
  requestHeaders.delete('x-wl-name');
  requestHeaders.delete('x-wl-color');
  requestHeaders.delete('x-wl-api-url');
  requestHeaders.delete('x-wl-api-host');
  requestHeaders.delete('x-wl-host');

  requestHeaders.set('x-wl-tenant', encodeURIComponent(t.tenant || ''));
  requestHeaders.set('x-wl-name', encodeURIComponent(t.name || ''));
  requestHeaders.set('x-wl-color', encodeURIComponent(t.color || '#1e3a8a'));
  requestHeaders.set('x-wl-api-url', encodeURIComponent(t.apiUrl || ''));
  requestHeaders.set('x-wl-api-host', encodeURIComponent(t.peerHost || ''));
  requestHeaders.set('x-wl-host', encodeURIComponent(targetHost));

  return NextResponse.next({
    request: { headers: requestHeaders },
  });
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};

