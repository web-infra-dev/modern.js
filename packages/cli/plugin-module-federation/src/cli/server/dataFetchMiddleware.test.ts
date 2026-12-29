import { afterEach, describe, expect, it, rs } from '@rstest/core';
import { SEPARATOR } from '@module-federation/sdk';
import dataFetchServerMiddleware, {
  DATA_FETCH_QUERY,
  MF_DATA_FETCH_STATUS,
} from './dataFetchMiddleware';

/**
 * Mirrors `@module-federation/bridge-react`'s client `callDowngrade` FETCH_SERVER
 * URL builder (`packages/bridge/bridge-react/src/lazy/utils.ts`).
 */
function buildClientDataFetchUrl(
  baseUrl: string,
  id: string,
  params?: Record<string, unknown>,
  remoteInfo?: {
    name: string;
    ssrPublicPath: string;
    ssrRemoteEntry: string;
    globalName?: string;
  },
): string {
  const url = new URL(baseUrl);
  url.searchParams.set('x-mf-data-fetch', encodeURIComponent(id));
  if (params) {
    url.searchParams.set('params', encodeURIComponent(JSON.stringify(params)));
  }
  if (remoteInfo) {
    url.searchParams.set(
      'remoteInfo',
      encodeURIComponent(JSON.stringify(remoteInfo)),
    );
  }
  return url.toString();
}

function createMockContext(requestUrl: string) {
  let statusCode = 200;
  let jsonBody: unknown;
  let textBody: string | undefined;
  const ctx = {
    req: { url: requestUrl },
    status: rs.fn((code: number) => {
      statusCode = code;
    }),
    json: rs.fn((body: unknown) => {
      jsonBody = body;
      return { type: 'json', status: statusCode, body };
    }),
    text: rs.fn((body: string) => {
      textBody = body;
      return { type: 'text', status: statusCode, body };
    }),
  };
  return {
    ctx: ctx as any,
    getStatus: () => statusCode,
    getJson: () => jsonBody,
    getText: () => textBody,
  };
}

describe('dataFetchServerMiddleware protocol alignment & per-request isolation', () => {
  const g = globalThis as Record<string, any>;
  const origMap = g.__MF_DATA_FETCH_MAP__;
  const origFed = g.__FEDERATION__;

  afterEach(() => {
    if (origMap === undefined) delete g.__MF_DATA_FETCH_MAP__;
    else g.__MF_DATA_FETCH_MAP__ = origMap;
    if (origFed === undefined) delete g.__FEDERATION__;
    else g.__FEDERATION__ = origFed;
  });

  it('uses x-mf-data-fetch query key and returns loader JSON instead of falling through to next()', async () => {
    expect(DATA_FETCH_QUERY).toBe('x-mf-data-fetch');
    expect(MF_DATA_FETCH_STATUS.LOADING).toBe(2);
    expect(MF_DATA_FETCH_STATUS.ERROR).toBe(3);

    const key = `remoteA/Button.data${SEPARATOR}host${SEPARATOR}1.0.0`;
    const fetchDataSpy = rs.fn(async (params: Record<string, unknown>) => ({
      city: params.city,
      source: 'remote-loader',
    }));
    g.__MF_DATA_FETCH_MAP__ = {};
    g.__FEDERATION__ = {
      __INSTANCES__: [
        {
          loadRemote: rs.fn(async (remoteId: string) => {
            expect(remoteId).toBe('remoteA/Button.data');
            return { fetchData: fetchDataSpy };
          }),
        },
      ],
    };

    const reqUrl = buildClientDataFetchUrl('https://host.test/page', key, {
      city: 'Hangzhou',
    });
    const mock = createMockContext(reqUrl);
    const next = rs.fn(async () => 'fell-through');

    const res = await dataFetchServerMiddleware(mock.ctx, next);
    expect(next).not.toHaveBeenCalled();
    expect(res).toEqual({
      type: 'json',
      status: 200,
      body: { city: 'Hangzhou', source: 'remote-loader' },
    });
    expect(fetchDataSpy).toHaveBeenCalledWith({
      city: 'Hangzhou',
      isDowngrade: true,
      _id: key,
    });
  });

  it('executes sequentially registered loader independently per HTTP request without caching result Promise across different params', async () => {
    const key = `remoteA/Weather.data${SEPARATOR}host${SEPARATOR}1.0.0`;
    let callCount = 0;
    const loaderFn = rs.fn(async (params: Record<string, unknown>) => {
      callCount += 1;
      return { city: params.city, seq: callCount };
    });

    g.__MF_DATA_FETCH_MAP__ = {
      [key]: [
        [() => Promise.resolve(loaderFn), 1, Promise.resolve(loaderFn)],
        undefined,
        MF_DATA_FETCH_STATUS.AWAIT,
      ],
    };

    const req1 = createMockContext(
      buildClientDataFetchUrl('https://host.test/weather', key, {
        city: 'Hangzhou',
      }),
    );
    const res1 = await dataFetchServerMiddleware(req1.ctx, async () => {});
    expect(res1).toEqual({
      type: 'json',
      status: 200,
      body: { city: 'Hangzhou', seq: 1 },
    });
    // Must not persist request result promise or flip shared slot status
    expect(g.__MF_DATA_FETCH_MAP__[key][1]).toBeUndefined();
    expect(g.__MF_DATA_FETCH_MAP__[key][2]).toBe(MF_DATA_FETCH_STATUS.AWAIT);

    const req2 = createMockContext(
      buildClientDataFetchUrl('https://host.test/weather', key, {
        city: 'Shanghai',
      }),
    );
    const res2 = await dataFetchServerMiddleware(req2.ctx, async () => {});
    expect(res2).toEqual({
      type: 'json',
      status: 200,
      body: { city: 'Shanghai', seq: 2 },
    });

    const req3 = createMockContext(
      buildClientDataFetchUrl('https://host.test/weather', key, {
        city: 'Hangzhou',
      }),
    );
    const res3 = await dataFetchServerMiddleware(req3.ctx, async () => {});
    expect(res3).toEqual({
      type: 'json',
      status: 200,
      body: { city: 'Hangzhou', seq: 3 },
    });
    expect(loaderFn).toHaveBeenCalledTimes(3);
  });

  it('isolates concurrent HTTP requests for the same key with different params and resolves loader via slot[0][0] getter', async () => {
    const key = `remoteA/Concurrent.data${SEPARATOR}host${SEPARATOR}1.0.0`;
    const pending: Record<string, (val: unknown) => void> = {};
    const loaderFn = rs.fn(
      (params: Record<string, unknown>) =>
        new Promise(resolve => {
          pending[String(params.city)] = resolve;
        }),
    );
    const getterSpy = rs.fn(async () => loaderFn);

    g.__MF_DATA_FETCH_MAP__ = {
      [key]: [
        [getterSpy, 1],
        // Even if a legacy slot contains a stale result promise, middleware must not reuse it
        [Promise.resolve({ city: 'StaleCity' }), () => {}, () => {}],
        MF_DATA_FETCH_STATUS.LOADED,
      ],
    };

    const hzMock = createMockContext(
      buildClientDataFetchUrl('https://host.test/weather', key, {
        city: 'Hangzhou',
      }),
    );
    const shMock = createMockContext(
      buildClientDataFetchUrl('https://host.test/weather', key, {
        city: 'Shanghai',
      }),
    );

    const hzPromise = dataFetchServerMiddleware(hzMock.ctx, async () => {});
    const shPromise = dataFetchServerMiddleware(shMock.ctx, async () => {});

    // Wait until both concurrent requests have invoked loaderFn
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(loaderFn).toHaveBeenCalledTimes(2);
    // Resolve out of order (Shanghai finishes before Hangzhou)
    pending.Shanghai({ city: 'Shanghai', temp: 22 });
    pending.Hangzhou({ city: 'Hangzhou', temp: 18 });

    const [hzRes, shRes] = await Promise.all([hzPromise, shPromise]);
    expect(hzRes).toEqual({
      type: 'json',
      status: 200,
      body: { city: 'Hangzhou', temp: 18 },
    });
    expect(shRes).toEqual({
      type: 'json',
      status: 200,
      body: { city: 'Shanghai', temp: 22 },
    });
  });

  it('returns 500 on loader failure without poisoning subsequent requests for the same key', async () => {
    const key = `remoteA/Order.data${SEPARATOR}host${SEPARATOR}1.0.0`;
    let shouldFail = true;
    const loaderFn = rs.fn(async (params: Record<string, unknown>) => {
      if (shouldFail) {
        throw new Error('upstream timeout');
      }
      return {
        retried: true,
        orderId: params.orderId,
      };
    });

    g.__MF_DATA_FETCH_MAP__ = {
      [key]: [
        [() => Promise.resolve(loaderFn), 1, Promise.resolve(loaderFn)],
        undefined,
        MF_DATA_FETCH_STATUS.AWAIT,
      ],
    };

    const firstMock = createMockContext(
      buildClientDataFetchUrl('https://host.test/order', key, {
        orderId: 'ord-1',
      }),
    );
    const firstRes = await dataFetchServerMiddleware(
      firstMock.ctx,
      async () => {},
    );
    expect(firstMock.getStatus()).toBe(500);
    expect((firstRes as any).type).toBe('text');
    expect(firstMock.getText()).toContain('upstream timeout');

    shouldFail = false;
    const secondMock = createMockContext(
      buildClientDataFetchUrl('https://host.test/order', key, {
        orderId: 'ord-2',
      }),
    );
    const secondRes = await dataFetchServerMiddleware(
      secondMock.ctx,
      async () => {},
    );
    expect(secondMock.getStatus()).toBe(200);
    expect(loaderFn).toHaveBeenCalledTimes(2);
    expect(secondRes).toEqual({
      type: 'json',
      status: 200,
      body: { retried: true, orderId: 'ord-2' },
    });
  });

  it('calls next() when x-mf-data-fetch query parameter is absent', async () => {
    const mock = createMockContext('https://host.test/plain-page?foo=bar');
    const next = rs.fn(async () => 'next-called');
    const res = await dataFetchServerMiddleware(mock.ctx, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res).toBe('next-called');
  });
});
