/**
 * @jest-environment node
 *
 * Regression test for the BFF proxy's Set-Cookie forwarding (FE-N6).
 *
 * The Headers constructor combines repeated headers into a single comma-joined value,
 * which corrupts cookies whose Expires attribute contains commas. The proxy explicitly
 * re-emits each Set-Cookie via getSetCookie() + append. This test pins that behavior so
 * a regression doesn't silently break the gallery_access_<slug> auth cookie.
 */

import { NextRequest } from 'next/server';

import { GET, POST } from '@/app/api/proxy/[...path]/route';
import { logger } from '@/app/utils/logger';

describe('BFF proxy /api/proxy/[...path] — Set-Cookie forwarding', () => {
  const ORIGINAL_ENV = process.env;

  beforeEach(() => {
    process.env = {
      ...ORIGINAL_ENV,
      INTERNAL_API_SECRET: 'test-secret',
      API_URL: 'http://backend.test',
      NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
      NODE_ENV: 'development',
    };
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
    jest.restoreAllMocks();
  });

  it('forwards multiple Set-Cookie headers verbatim, preserving Expires commas', async () => {
    const cookieA =
      'gallery_access_foo=tokenA; HttpOnly; Secure; SameSite=Strict; Path=/; ' +
      'Expires=Wed, 01 Jan 2025 00:00:00 GMT';
    const cookieB =
      'gallery_access_bar=tokenB; HttpOnly; Secure; SameSite=Strict; Path=/; ' +
      'Expires=Thu, 02 Jan 2025 00:00:00 GMT';

    const responseHeaders = new Headers([['content-type', 'application/json']]);
    responseHeaders.append('set-cookie', cookieA);
    responseHeaders.append('set-cookie', cookieB);

    const mockFetch = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response('{"hasAccess":true}', { status: 200, headers: responseHeaders })
      );

    const req = new NextRequest('http://localhost:3000/api/proxy/api/read/collections/foo/access', {
      method: 'POST',
      body: JSON.stringify({ password: 'x' }),
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost:3000',
      },
    });

    const res = await POST(req, {
      params: Promise.resolve({ path: ['api', 'read', 'collections', 'foo', 'access'] }),
    } as never);

    const setCookies = res.headers.getSetCookie();
    expect(setCookies).toContain(cookieA);
    expect(setCookies).toContain(cookieB);
    expect(setCookies).toHaveLength(2);

    expect(setCookies[0]).toMatch(/httponly/i);
    expect(setCookies[0]).toMatch(/secure/i);
    expect(setCookies[0]).toMatch(/samesite=strict/i);
    expect(setCookies[0]).toMatch(/path=\//i);

    mockFetch.mockRestore();
  });
});

describe('BFF proxy /api/proxy/[...path] — payload size limits', () => {
  const ORIGINAL_ENV = process.env;

  beforeEach(() => {
    process.env = {
      ...ORIGINAL_ENV,
      INTERNAL_API_SECRET: 'test-secret',
      API_URL: 'http://backend.test',
      NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
      NODE_ENV: 'development',
    };
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
    jest.restoreAllMocks();
  });

  it('rejects JSON payloads larger than 16 KB with 413', async () => {
    const oversize = 'x'.repeat(16 * 1024 + 1);
    const req = new NextRequest('http://localhost:3000/api/proxy/api/read/messages', {
      method: 'POST',
      body: JSON.stringify({ msg: oversize }),
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost:3000',
      },
    });

    const res = await POST(req, {
      params: Promise.resolve({ path: ['api', 'read', 'messages'] }),
    } as never);

    expect(res.status).toBe(413);
  });

  it('allows multipart uploads up to 25 MB', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('{"ok":true}', { status: 200 }));

    const body = new Uint8Array(1024 * 1024);
    const req = new NextRequest('http://localhost:3000/api/proxy/api/admin/content/images/1', {
      method: 'POST',
      body,
      headers: {
        'content-type': 'multipart/form-data; boundary=----test',
        origin: 'http://localhost:3000',
      },
    });

    const res = await POST(req, {
      params: Promise.resolve({ path: ['api', 'admin', 'content', 'images', '1'] }),
    } as never);

    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('rejects multipart payloads larger than 25 MB with 413', async () => {
    const body = new Uint8Array(25 * 1024 * 1024 + 1);
    const req = new NextRequest('http://localhost:3000/api/proxy/api/admin/content/images/1', {
      method: 'POST',
      body,
      headers: {
        'content-type': 'multipart/form-data; boundary=----test',
        origin: 'http://localhost:3000',
      },
    });

    const res = await POST(req, {
      params: Promise.resolve({ path: ['api', 'admin', 'content', 'images', '1'] }),
    } as never);

    expect(res.status).toBe(413);
  });

  it('rejects an over-cap declared Content-Length before forwarding', async () => {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('{"ok":true}', { status: 200 }));

    const req = new NextRequest('http://localhost:3000/api/proxy/api/read/messages', {
      method: 'POST',
      body: '{}',
      headers: {
        'content-type': 'application/json',
        'content-length': '17000',
        origin: 'http://localhost:3000',
      },
    });

    const res = await POST(req, {
      params: Promise.resolve({ path: ['api', 'read', 'messages'] }),
    } as never);

    expect(res.status).toBe(413);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('enforces cap against actual buffered body size when Content-Length is missing', async () => {
    const oversize = 'x'.repeat(16 * 1024 + 1);
    const req = new NextRequest('http://localhost:3000/api/proxy/api/read/messages', {
      method: 'POST',
      body: oversize,
      headers: {
        'content-type': 'application/json',
        origin: 'http://localhost:3000',
      },
    });
    req.headers.set('content-length', '0');

    const res = await POST(req, {
      params: Promise.resolve({ path: ['api', 'read', 'messages'] }),
    } as never);

    expect(res.status).toBe(413);
  });
});

describe('BFF proxy /api/proxy/[...path] — write-method origin allowance', () => {
  const ORIGINAL_ENV = process.env;

  beforeEach(() => {
    process.env = {
      ...ORIGINAL_ENV,
      INTERNAL_API_SECRET: 'test-secret',
      API_URL: 'http://backend.test',
      NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
      NODE_ENV: 'development',
    };
    jest.spyOn(global, 'fetch').mockResolvedValue(new Response('{"ok":true}', { status: 200 }));
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
    jest.restoreAllMocks();
  });

  async function postFrom(origin: string): Promise<number> {
    const req = new NextRequest('http://localhost:3000/api/proxy/api/read/messages', {
      method: 'POST',
      body: JSON.stringify({ msg: 'hi' }),
      headers: {
        'content-type': 'application/json',
        origin,
      },
    });
    const res = await POST(req, {
      params: Promise.resolve({ path: ['api', 'read', 'messages'] }),
    } as never);
    return res.status;
  }

  it('allows a private RFC1918 IPv4 origin on a dev port in development', async () => {
    expect(await postFrom('http://192.168.68.60:3000')).toBe(200);
  });

  it('allows an mDNS .local hostname origin on a dev port in development', async () => {
    expect(await postFrom('http://zacs-mbp.local:3000')).toBe(200);
  });

  it('rejects a public IPv4 origin with 403 even in development', async () => {
    expect(await postFrom('http://203.0.113.7:3000')).toBe(403);
  });

  it('rejects an arbitrary public hostname origin with 403', async () => {
    expect(await postFrom('http://evil.com:3000')).toBe(403);
  });

  it('rejects https LAN origins — the dev allowance is http only', async () => {
    expect(await postFrom('https://192.168.68.60:3000')).toBe(403);
  });

  it('rejects LAN origins outside development NODE_ENV', async () => {
    process.env = {
      ...ORIGINAL_ENV,
      INTERNAL_API_SECRET: 'test-secret',
      API_URL: 'http://backend.test',
      NEXT_PUBLIC_APP_URL: 'https://example.com',
      NODE_ENV: 'production',
    };
    expect(await postFrom('http://192.168.68.60:3000')).toBe(403);
  });
});

describe('BFF proxy /api/proxy/[...path] — anonymous admin API refusal (prod)', () => {
  const ORIGINAL_ENV = process.env;

  function setProd() {
    process.env = {
      ...ORIGINAL_ENV,
      INTERNAL_API_SECRET: 'test-secret',
      API_URL: 'http://backend.test',
      NEXT_PUBLIC_APP_URL: 'https://example.com',
      NODE_ENV: 'production',
    };
  }

  afterEach(() => {
    process.env = ORIGINAL_ENV;
    jest.restoreAllMocks();
  });

  it('rejects an anonymous admin GET with 401 and does NOT forward', async () => {
    setProd();
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('{"ok":true}', { status: 200 }));

    const req = new NextRequest('https://example.com/api/proxy/api/admin/users', {
      method: 'GET',
    });
    const res = await GET(req, {
      params: Promise.resolve({ path: ['api', 'admin', 'users'] }),
    } as never);

    expect(res.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('forwards an admin GET when the ezac_session cookie is present', async () => {
    setProd();
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('{"ok":true}', { status: 200 }));

    const req = new NextRequest('https://example.com/api/proxy/api/admin/users', {
      method: 'GET',
      headers: { cookie: 'ezac_session=abc123' },
    });
    const res = await GET(req, {
      params: Promise.resolve({ path: ['api', 'admin', 'users'] }),
    } as never);

    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Headers).get('cookie')).toBe('ezac_session=abc123');
  });

  it('does NOT gate a non-admin (read) path — anonymous read forwards', async () => {
    setProd();
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('{"ok":true}', { status: 200 }));

    const req = new NextRequest('https://example.com/api/proxy/api/read/collections', {
      method: 'GET',
    });
    const res = await GET(req, {
      params: Promise.resolve({ path: ['api', 'read', 'collections'] }),
    } as never);

    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('does NOT gate api/dev/** admin-adjacent paths', async () => {
    setProd();
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('{"ok":true}', { status: 200 }));

    const req = new NextRequest('https://example.com/api/proxy/api/dev/seed', {
      method: 'GET',
    });
    const res = await GET(req, {
      params: Promise.resolve({ path: ['api', 'dev', 'seed'] }),
    } as never);

    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('does NOT gate admin paths in development (localhost admin has no login)', async () => {
    process.env = {
      ...ORIGINAL_ENV,
      INTERNAL_API_SECRET: 'test-secret',
      API_URL: 'http://backend.test',
      NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
      NODE_ENV: 'development',
    };
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('{"ok":true}', { status: 200 }));

    const req = new NextRequest('http://localhost:3000/api/proxy/api/admin/users', {
      method: 'GET',
    });
    const res = await GET(req, {
      params: Promise.resolve({ path: ['api', 'admin', 'users'] }),
    } as never);

    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects an anonymous edit POST with 401 and does NOT forward', async () => {
    setProd();
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('{"ok":true}', { status: 200 }));

    const req = new NextRequest('https://example.com/api/proxy/api/edit/collections/5/reorder', {
      method: 'POST',
    });
    const res = await POST(req, {
      params: Promise.resolve({ path: ['api', 'edit', 'collections', '5', 'reorder'] }),
    } as never);

    expect(res.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('forwards an edit POST when the ezac_session cookie is present', async () => {
    setProd();
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('{"ok":true}', { status: 200 }));

    const req = new NextRequest('https://example.com/api/proxy/api/edit/collections/5/reorder', {
      method: 'POST',
      headers: {
        cookie: 'ezac_session=abc123',
        'content-type': 'application/json',
        origin: 'https://example.com',
      },
      body: JSON.stringify({ reorders: [] }),
    });
    const res = await POST(req, {
      params: Promise.resolve({ path: ['api', 'edit', 'collections', '5', 'reorder'] }),
    } as never);

    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect((init.headers as Headers).get('cookie')).toBe('ezac_session=abc123');
  });
});

describe('BFF proxy /api/proxy/[...path] — real-IP header sanitization', () => {
  const ORIGINAL_ENV = process.env;

  beforeEach(() => {
    process.env = {
      ...ORIGINAL_ENV,
      INTERNAL_API_SECRET: 'test-secret',
      API_URL: 'http://backend.test',
      NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
      NODE_ENV: 'development',
    };
    jest.spyOn(logger, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
    jest.restoreAllMocks();
  });

  async function forwardWith(headers: HeadersInit, handler = GET): Promise<RequestInit> {
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('{"ok":true}', { status: 200 }));
    const req = new NextRequest('http://localhost:3000/api/proxy/api/read/collections', {
      method: 'GET',
      headers,
    });
    await handler(req, {
      params: Promise.resolve({ path: ['api', 'read', 'collections'] }),
    } as never);
    const [, init] = fetchSpy.mock.calls.at(-1) as [string, RequestInit];
    return init;
  }

  function freshProxy(): { get: typeof GET; warn: jest.SpyInstance } {
    let get: typeof GET = GET;
    let warn = jest.mocked(logger.warn) as unknown as jest.SpyInstance;
    jest.isolateModules(() => {
      const isolated = jest.requireActual<{ logger: typeof logger }>('@/app/utils/logger');
      warn = jest.spyOn(isolated.logger, 'warn').mockImplementation(() => {});
      get = jest.requireActual<{ GET: typeof GET }>('@/app/api/proxy/[...path]/route').GET;
    });
    return { get, warn };
  }

  function warningsAbout(warn: jest.SpyInstance, text: string): unknown[][] {
    return warn.mock.calls.filter(([, message]) => String(message).includes(text));
  }

  it('does NOT forward a spoofed inbound x-real-ip as X-Real-IP', async () => {
    const init = await forwardWith({ 'x-real-ip': '6.6.6.6' });
    expect((init.headers as Headers).get('x-real-ip')).toBeNull();
  });

  it('forwards the LAST hop of x-forwarded-for as X-Real-IP (CloudFront-appended client IP)', async () => {
    const init = await forwardWith({ 'x-forwarded-for': '10.0.0.1, 203.0.113.9' });
    expect((init.headers as Headers).get('x-real-ip')).toBe('203.0.113.9');
  });

  it('ignores a forged x-vercel-forwarded-for when picking X-Real-IP', async () => {
    const init = await forwardWith({
      'x-vercel-forwarded-for': '198.51.100.7, 10.0.0.1',
      'x-forwarded-for': '10.0.0.1, 203.0.113.9',
    });
    expect((init.headers as Headers).get('x-real-ip')).toBe('203.0.113.9');
  });

  it('gives no X-Real-IP from x-vercel-forwarded-for alone', async () => {
    const init = await forwardWith({ 'x-vercel-forwarded-for': '198.51.100.7' });
    expect((init.headers as Headers).get('x-real-ip')).toBeNull();
  });

  it('ignores forged leading x-forwarded-for values', async () => {
    const init = await forwardWith({ 'x-forwarded-for': '6.6.6.6, 7.7.7.7, 203.0.113.9' });
    expect((init.headers as Headers).get('x-real-ip')).toBe('203.0.113.9');
  });

  it('replaces a client-sent x-real-ip with the last x-forwarded-for hop', async () => {
    const init = await forwardWith({
      'x-real-ip': '6.6.6.6',
      'x-forwarded-for': '203.0.113.9',
    });
    expect((init.headers as Headers).get('x-real-ip')).toBe('203.0.113.9');
  });

  it.each([
    ['2001:db8::1', '2001:db8::1'],
    ['2001:0db8:85a3:0000:0000:8a2e:0370:7334', '2001:db8:85a3::8a2e:370:7334'],
    ['2001:DB8::ABCD', '2001:db8::abcd'],
    ['::ffff:203.0.113.9', '203.0.113.9'],
    ['::FFFF:CB00:7109', '203.0.113.9'],
  ])('forwards IPv6 last hop %s as %s', async (ip, expected) => {
    const init = await forwardWith({ 'x-forwarded-for': `6.6.6.6, ${ip}` });
    expect((init.headers as Headers).get('x-real-ip')).toBe(expected);
  });

  it('rejects an IPv6 last hop with a zone id', async () => {
    const init = await forwardWith({ 'x-forwarded-for': '203.0.113.9, fe80::1%eth0' });
    expect((init.headers as Headers).get('x-real-ip')).toBeNull();
  });

  it('takes the last hop across two x-forwarded-for header lines', async () => {
    const headers = new Headers();
    headers.append('x-forwarded-for', '6.6.6.6');
    headers.append('x-forwarded-for', '203.0.113.9');
    const init = await forwardWith(headers);
    expect((init.headers as Headers).get('x-real-ip')).toBe('203.0.113.9');
  });

  it('trims tab and space padding around hops', async () => {
    const init = await forwardWith({ 'x-forwarded-for': '1.1.1.1,\t 203.0.113.9 \t' });
    expect((init.headers as Headers).get('x-real-ip')).toBe('203.0.113.9');
  });

  it('logs a no-usable-hop warning at most once a minute', async () => {
    const { get, warn } = freshProxy();
    const now = jest.spyOn(Date, 'now');
    for (const t of [1_000_000, 1_030_000, 1_061_000]) {
      now.mockReturnValue(t);
      await forwardWith({ 'x-forwarded-for': '203.0.113.9, deadbeef' }, get);
    }
    const calls = warningsAbout(warn, 'x-forwarded-for');
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual(['proxy', expect.any(String), { hops: 2, trustedProxyHops: 1 }]);
  });

  it('does not warn when there is no x-forwarded-for at all', async () => {
    const warn = jest.mocked(logger.warn);
    await forwardWith({});
    expect(warn).not.toHaveBeenCalled();
  });

  describe('TRUSTED_PROXY_HOPS', () => {
    const productionShape = '203.0.113.9, 64.252.71.210';

    it('defaults to 1: the last hop of the two-hop production shape', async () => {
      const init = await forwardWith({ 'x-forwarded-for': productionShape });
      expect((init.headers as Headers).get('x-real-ip')).toBe('64.252.71.210');
    });

    it('set to 2: the visitor in the two-hop production shape', async () => {
      process.env.TRUSTED_PROXY_HOPS = '2';
      const init = await forwardWith({ 'x-forwarded-for': productionShape });
      expect((init.headers as Headers).get('x-real-ip')).toBe('203.0.113.9');
    });

    it('set to 2: ignores forged values left of the visitor', async () => {
      process.env.TRUSTED_PROXY_HOPS = '2';
      const init = await forwardWith({ 'x-forwarded-for': `6.6.6.6, 7.7.7.7, ${productionShape}` });
      expect((init.headers as Headers).get('x-real-ip')).toBe('203.0.113.9');
    });

    it('set to 2: gives no X-Real-IP when the list has only one hop', async () => {
      process.env.TRUSTED_PROXY_HOPS = '2';
      const init = await forwardWith({ 'x-forwarded-for': '64.252.71.210' });
      expect((init.headers as Headers).get('x-real-ip')).toBeNull();
    });

    it.each(['0', '-1', '1.5', 'two', '0x2', ' 2', '2e0', '02'])(
      'falls back to 1 and warns once for invalid value %p',
      async value => {
        process.env.TRUSTED_PROXY_HOPS = value;
        const { get, warn } = freshProxy();
        const first = await forwardWith({ 'x-forwarded-for': productionShape }, get);
        await forwardWith({ 'x-forwarded-for': productionShape }, get);
        expect((first.headers as Headers).get('x-real-ip')).toBe('64.252.71.210');
        expect(warningsAbout(warn, 'TRUSTED_PROXY_HOPS')).toEqual([
          ['proxy', expect.any(String), { value }],
        ]);
      }
    );

    it.each([undefined, '', '2'])(
      'does not warn for unset, empty or valid value %p',
      async value => {
        if (value === undefined) delete process.env.TRUSTED_PROXY_HOPS;
        else process.env.TRUSTED_PROXY_HOPS = value;
        const { get, warn } = freshProxy();
        await forwardWith({ 'x-forwarded-for': productionShape }, get);
        expect(warningsAbout(warn, 'TRUSTED_PROXY_HOPS')).toEqual([]);
      }
    );
  });

  it.each([
    'not-an-ip',
    '999.999.999.999',
    '1.2.3.4.5',
    'deadbeef',
    ':::',
    '[2001:db8::1]',
    '203.0.113.9:443',
    '',
  ])('gives no X-Real-IP for a malformed last hop %p', async lastHop => {
    const init = await forwardWith({ 'x-forwarded-for': `203.0.113.9, ${lastHop}` });
    expect((init.headers as Headers).get('x-real-ip')).toBeNull();
  });

  it.each([
    'forwarded',
    'true-client-ip',
    'x-vercel-forwarded-for',
    'cf-connecting-ip',
    'x-forwarded-host',
    'x-forwarded-proto',
  ])('strips inbound %s', async header => {
    const init = await forwardWith({ [header]: 'for=6.6.6.6' });
    expect((init.headers as Headers).get(header)).toBeNull();
  });

  it('does not let a spoofed true-client-ip become X-Real-IP', async () => {
    const init = await forwardWith({ 'true-client-ip': '6.6.6.6' });
    expect((init.headers as Headers).get('x-real-ip')).toBeNull();
  });
});

describe('BFF proxy /api/proxy/[...path] — non-api path reject', () => {
  const ORIGINAL_ENV = process.env;

  beforeEach(() => {
    process.env = {
      ...ORIGINAL_ENV,
      INTERNAL_API_SECRET: 'test-secret',
      API_URL: 'http://backend.test',
      NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
      NODE_ENV: 'development',
    };
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
    jest.restoreAllMocks();
  });

  function spyFetch() {
    return jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('{"ok":true}', { status: 200 }));
  }

  it('rejects actuator paths with 404 and does NOT forward', async () => {
    const fetchSpy = spyFetch();
    const req = new NextRequest('http://localhost:3000/api/proxy/actuator/env', { method: 'GET' });
    const res = await GET(req, {
      params: Promise.resolve({ path: ['actuator', 'env'] }),
    } as never);

    expect(res.status).toBe(404);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    [['actuator', 'health'], 'actuator/health'],
    [['swagger-ui', 'index.html'], 'swagger-ui/index.html'],
    [['api-docs'], 'api-docs (api-prefixed but not an api/ segment)'],
    [['api'], 'api with no sub-path'],
    [[], 'an empty path'],
  ])('rejects %j — %s', async (path, _label) => {
    const fetchSpy = spyFetch();
    const req = new NextRequest(`http://localhost:3000/api/proxy/${path.join('/')}`, {
      method: 'GET',
    });
    const res = await GET(req, { params: Promise.resolve({ path }) } as never);

    expect(res.status).toBe(404);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    [['api', '..', 'actuator', 'env'], 'a bare .. segment'],
    [['api', '%2e%2e', 'actuator'], 'the percent-encoded .. spelling'],
    [['api', 'a', '..', '..', 'actuator'], 'a multi-hop climb out of api/'],
    ['api\\..\\actuator'.split('/'), 'the backslash spelling'],
  ])('rejects %j — %s', async (path, _label) => {
    const fetchSpy = spyFetch();
    const req = new NextRequest(`http://localhost:3000/api/proxy/${path.join('/')}`, {
      method: 'GET',
    });
    const res = await GET(req, { params: Promise.resolve({ path }) } as never);

    expect(res.status).toBe(404);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    [['api', '..;', 'actuator', 'env'], 'a path parameter hiding a climb out of api/'],
    [['api', '..%3B', 'actuator', 'env'], 'the percent-encoded path-parameter spelling'],
    [['api', 'read', 'collections;jsessionid=abc'], 'a trailing path parameter'],
  ])('rejects %j — %s', async (path, _label) => {
    const fetchSpy = spyFetch();
    const req = new NextRequest(`http://localhost:3000/api/proxy/${path.join('/')}`, {
      method: 'GET',
    });
    const res = await GET(req, { params: Promise.resolve({ path }) } as never);

    expect(res.status).toBe(404);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('still forwards a path whose encoded slash keeps it inside api/', async () => {
    const fetchSpy = spyFetch();
    const path = ['api', '..%2Fread'];
    const req = new NextRequest('http://localhost:3000/api/proxy/api/..%2Fread', {
      method: 'GET',
    });
    const res = await GET(req, { params: Promise.resolve({ path }) } as never);

    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects a write to a non-api path before the origin check runs', async () => {
    const fetchSpy = spyFetch();
    const req = new NextRequest('http://localhost:3000/api/proxy/actuator/shutdown', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
      body: '{}',
    });
    const res = await POST(req, {
      params: Promise.resolve({ path: ['actuator', 'shutdown'] }),
    } as never);

    expect(res.status).toBe(404);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('still forwards a normal api/** read', async () => {
    const fetchSpy = spyFetch();
    const req = new NextRequest('http://localhost:3000/api/proxy/api/read/collections', {
      method: 'GET',
    });
    const res = await GET(req, {
      params: Promise.resolve({ path: ['api', 'read', 'collections'] }),
    } as never);

    expect(res.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://backend.test/api/read/collections');
  });
});

describe('BFF proxy /api/proxy/[...path] — www.zacedens.com origin', () => {
  const ORIGINAL_ENV = process.env;

  beforeEach(() => {
    process.env = {
      ...ORIGINAL_ENV,
      INTERNAL_API_SECRET: 'test-secret',
      API_URL: 'http://backend.test',
      NEXT_PUBLIC_APP_URL: 'https://example.com',
      NODE_ENV: 'production',
    };
    jest.spyOn(global, 'fetch').mockResolvedValue(new Response('{"ok":true}', { status: 200 }));
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
    jest.restoreAllMocks();
  });

  async function postFrom(origin: string): Promise<number> {
    const req = new NextRequest('http://localhost:3000/api/proxy/api/read/messages', {
      method: 'POST',
      body: JSON.stringify({ msg: 'hi' }),
      headers: { 'content-type': 'application/json', origin },
    });
    const res = await POST(req, {
      params: Promise.resolve({ path: ['api', 'read', 'messages'] }),
    } as never);
    return res.status;
  }

  it('A8: allows a write from https://www.zacedens.com', async () => {
    expect(await postFrom('https://www.zacedens.com')).toBe(200);
  });

  it('M2: still allows the configured app origin', async () => {
    expect(await postFrom('https://example.com')).toBe(200);
  });

  it('A9: rejects www near misses with 403', async () => {
    expect(await postFrom('https://www.zacedens.com/')).toBe(403);
    expect(await postFrom('http://www.zacedens.com')).toBe(403);
    expect(await postFrom('https://www.zacedens.com.evil.example')).toBe(403);
  });
});

describe('BFF proxy /api/proxy/[...path] — response body headers', () => {
  const ORIGINAL_ENV = process.env;

  beforeEach(() => {
    process.env = {
      ...ORIGINAL_ENV,
      INTERNAL_API_SECRET: 'test-secret',
      API_URL: 'http://backend.test',
      NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
      NODE_ENV: 'development',
    };
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
    jest.restoreAllMocks();
  });

  it('drops the upstream content-length and content-encoding, since fetch already decoded the body', async () => {
    const body = '{"items":[1,2,3]}';
    jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(body, {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'content-encoding': 'gzip',
          'content-length': '7',
        },
      })
    );

    const req = new NextRequest('http://localhost:3000/api/proxy/api/read/collections/foo');
    const res = await GET(req, {
      params: Promise.resolve({ path: ['api', 'read', 'collections', 'foo'] }),
    } as never);

    expect(res.headers.get('content-length')).toBeNull();
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(res.headers.get('content-type')).toBe('application/json');
    expect(await res.text()).toBe(body);
  });
});
