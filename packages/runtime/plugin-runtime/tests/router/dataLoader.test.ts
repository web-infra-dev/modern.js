import { afterEach, describe, expect, it, rs } from '@rstest/core';
import {
  consumeRouteLoader,
  defineDataLoader,
  prefetchRouteLoader,
} from '../../src/data-loader';
import { createDiscoveryStore } from '../../src/mf/discovery/store';

afterEach(() => {
  delete (globalThis as Record<string, unknown>).__MODERN_EARLY_DISCOVERY__;
});

describe('@modern-js/runtime/data-loader', () => {
  it('supports defineDataLoader prefetch -> Consume-Once -> fresh reload without globals', async () => {
    let calls = 0;
    const loader = defineDataLoader(async (params: { page: number }) => {
      calls += 1;
      return { page: params.page, seq: calls };
    });

    await loader.prefetch({ page: 1 }, { url: 'https://example.com/a' });
    expect(calls).toBe(1);

    // First call hits prefetched slot once (0 extra network calls)
    const first = await loader({ page: 1 });
    expect(first).toEqual({ page: 1, seq: 1 });
    expect(calls).toBe(1);

    // Second call (e.g. pagination or reload) executes fresh request
    const second = await loader({ page: 2 });
    expect(second).toEqual({ page: 2, seq: 2 });
    expect(calls).toBe(2);
  });

  it('supports calling loader(params, { isPrefetch: true }) as 2nd-arg prefetch trigger', async () => {
    let calls = 0;
    const loader = defineDataLoader(async (params: { id: string }) => {
      calls += 1;
      return { id: params.id, seq: calls };
    });

    await loader(
      { id: '42' },
      { isPrefetch: true, url: 'https://example.com/42' },
    );
    expect(calls).toBe(1);

    // Mount call consumes the prefetched slot (Consume-Once)
    expect(await loader({ id: '42' })).toEqual({ id: '42', seq: 1 });
    expect(calls).toBe(1);

    // Next call fires a fresh request
    expect(await loader({ id: '42' })).toEqual({ id: '42', seq: 2 });
    expect(calls).toBe(2);
  });

  it('supports prefetchRouteLoader + consumeRouteLoader WeakMap handoff (Consume-Once)', async () => {
    let calls = 0;
    const routeLoader = async (args: { params: { id?: string } }) => {
      calls += 1;
      return { id: args.params.id ?? 'default', seq: calls };
    };

    await prefetchRouteLoader(routeLoader, { params: { id: '7' } });
    expect(calls).toBe(1);

    // First consume hits prefetched Promise (0 extra calls)
    const first = await consumeRouteLoader(routeLoader, {
      params: { id: '7' },
    });
    expect(first).toEqual({ id: '7', seq: 1 });
    expect(calls).toBe(1);

    // Second consume falls back to executing routeLoader directly
    const second = await consumeRouteLoader(routeLoader, {
      params: { id: '7' },
    });
    expect(second).toEqual({ id: '7', seq: 2 });
    expect(calls).toBe(2);
  });

  it('evicts rejected prefetchRouteLoader slot so router retries transparently', async () => {
    let calls = 0;
    const routeLoader = async () => {
      calls += 1;
      if (calls === 1) {
        throw new Error('401 Unauthorized');
      }
      return { ok: true, calls };
    };

    // Prefetch fails — rejection is handled and slot is evicted
    await expect(
      prefetchRouteLoader(routeLoader, { params: {} }),
    ).rejects.toThrow('401 Unauthorized');
    expect(calls).toBe(1);

    // Router mount retries transparently instead of replaying rejected prefetch
    const retried = await consumeRouteLoader(routeLoader, { params: {} });
    expect(retried).toEqual({ ok: true, calls: 2 });
    expect(calls).toBe(2);
  });

  it('constructs a real Request with AbortSignal during prefetch and preserves router Request on normal call', async () => {
    const received: Array<{
      isRequest: boolean;
      hasSignal: boolean;
      url: string;
      header: string | null;
    }> = [];
    const routeLoader = async ({ request }: { request: Request }) => {
      received.push({
        isRequest: request instanceof Request,
        hasSignal: request.signal instanceof AbortSignal,
        url: request.url,
        header: request.headers.get('x-test'),
      });
      return { ok: true };
    };

    // Prefetch without a Request object -> creates real Request with signal & query string
    await prefetchRouteLoader(
      routeLoader,
      { params: { id: '42' } },
      { url: 'https://example.com/shop/detail?sku=42' },
    );
    expect(received[0]).toEqual({
      isRequest: true,
      hasSignal: true,
      url: 'https://example.com/shop/detail?sku=42',
      header: null,
    });

    // Router call with matching params + search hits the prefetched slot (0 extra calls)
    const realReq = new Request('https://example.com/shop/detail?sku=42', {
      headers: { 'x-test': 'router' },
    });
    await consumeRouteLoader(routeLoader, {
      params: { id: '42' },
      request: realReq,
    });
    expect(received).toHaveLength(1);

    // Subsequent router call preserves the original Request instance & headers
    await consumeRouteLoader(routeLoader, {
      params: { id: '42' },
      request: realReq,
    });
    expect(received[1]).toEqual({
      isRequest: true,
      hasSignal: true,
      url: 'https://example.com/shop/detail?sku=42',
      header: 'router',
    });
  });

  it('includes pathname in cache key so a shared layout loader does not collide across sibling routes', async () => {
    let calls = 0;
    const layoutLoader = async ({ request }: { request: Request }) => {
      calls += 1;
      return { path: new URL(request.url).pathname, seq: calls };
    };

    await prefetchRouteLoader(
      layoutLoader,
      { params: {} },
      { url: 'https://example.com/shop/orders' },
    );
    await prefetchRouteLoader(
      layoutLoader,
      { params: {} },
      { url: 'https://example.com/shop/profile' },
    );
    expect(calls).toBe(2);

    const profileData = await consumeRouteLoader(layoutLoader, {
      params: {},
      request: new Request('https://example.com/shop/profile'),
    });
    expect(profileData).toEqual({ path: '/shop/profile', seq: 2 });
    expect(calls).toBe(2);
  });
});

describe('discovery store early discovery single-flight handoff', () => {
  it('reuses globalThis.__MODERN_EARLY_DISCOVERY__ once without calling resolver.load twice', async () => {
    const loadSpy = rs.fn(async () => ({
      routes: [
        {
          route: '/remote/*',
          moduleName: 'remote_app',
          expose: './App',
          versionOrUrl: 'http://localhost:3002/mf-manifest.json',
          discoverChildren: false,
        },
      ],
    }));

    const earlyPromise = loadSpy();
    (globalThis as Record<string, unknown>).__MODERN_EARLY_DISCOVERY__ = {
      pathname: '/remote/a',
      search: '?tab=1',
      promise: earlyPromise,
    };

    const store = createDiscoveryStore({
      resolver: { load: loadSpy },
      isBrowser: true,
    });

    const result = await store.discover({
      pathname: '/remote/a',
      search: '?tab=1',
    });
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(result.contexts[0]?.matchedRoute?.moduleName).toBe('remote_app');
    expect(
      (globalThis as Record<string, unknown>).__MODERN_EARLY_DISCOVERY__,
    ).toBeUndefined();
  });

  it('falls back to resolver.load when early discovery promise rejects', async () => {
    const loadSpy = rs.fn(async () => ({
      routes: [
        {
          route: '/remote/*',
          moduleName: 'remote_app',
          expose: './App',
          versionOrUrl: 'http://localhost:3002/mf-manifest.json',
          discoverChildren: false,
        },
      ],
    }));

    const failedEarly = Promise.reject(new Error('transient early error'));
    failedEarly.catch(() => undefined);
    (globalThis as Record<string, unknown>).__MODERN_EARLY_DISCOVERY__ = {
      pathname: '/remote/a',
      search: '',
      promise: failedEarly,
    };

    const store = createDiscoveryStore({
      resolver: { load: loadSpy },
      isBrowser: true,
    });

    const result = await store.discover({
      pathname: '/remote/a',
      search: '',
    });
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(result.contexts[0]?.matchedRoute?.moduleName).toBe('remote_app');
  });
});
