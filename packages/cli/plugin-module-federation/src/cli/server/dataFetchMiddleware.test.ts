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

describe('dataFetchServerMiddleware protocol alignment', () => {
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

  it('reuses an in-flight LOADING (status = 2) promise without re-invoking fetchDataFn', async () => {
    const key = `remoteA/Card.data${SEPARATOR}host${SEPARATOR}1.0.0`;
    let resolveInFlight!: (val: unknown) => void;
    const inFlightPromise = new Promise(resolve => {
      resolveInFlight = resolve;
    });
    const fallbackFn = rs.fn(async () => ({ source: 'should-not-run' }));
    g.__MF_DATA_FETCH_MAP__ = {
      [key]: [
        [() => Promise.resolve(fallbackFn), 1, Promise.resolve(fallbackFn)],
        [inFlightPromise, resolveInFlight, () => {}],
        MF_DATA_FETCH_STATUS.LOADING,
      ],
    };

    const reqUrl = buildClientDataFetchUrl('https://host.test/card', key, {
      id: 7,
    });
    const mock = createMockContext(reqUrl);
    const next = rs.fn(async () => 'fell-through');

    const middlewarePromise = dataFetchServerMiddleware(mock.ctx, next);
    resolveInFlight({ ok: true, id: 7 });
    const res = await middlewarePromise;

    expect(next).not.toHaveBeenCalled();
    expect(fallbackFn).not.toHaveBeenCalled();
    expect(res).toEqual({
      type: 'json',
      status: 200,
      body: { ok: true, id: 7 },
    });
    expect(g.__MF_DATA_FETCH_MAP__[key][2]).toBe(MF_DATA_FETCH_STATUS.LOADED);
  });

  it('marks failed in-flight request as ERROR (status = 3) and retries cleanly on the next request', async () => {
    const key = `remoteA/Order.data${SEPARATOR}host${SEPARATOR}1.0.0`;
    const failingPromise = Promise.reject(new Error('upstream timeout'));
    failingPromise.catch(() => {});

    const retryFn = rs.fn(async (params: Record<string, unknown>) => ({
      retried: true,
      orderId: params.orderId,
    }));
    g.__MF_DATA_FETCH_MAP__ = {
      [key]: [
        [() => Promise.resolve(retryFn), 1, Promise.resolve(retryFn)],
        [failingPromise, () => {}, () => {}],
        MF_DATA_FETCH_STATUS.LOADING,
      ],
    };

    const reqUrl = buildClientDataFetchUrl('https://host.test/order', key, {
      orderId: 'ord-42',
    });

    // 1. First request observes the rejected in-flight promise -> 500 & ERROR = 3
    const firstMock = createMockContext(reqUrl);
    const firstRes = await dataFetchServerMiddleware(
      firstMock.ctx,
      async () => {},
    );
    expect(firstMock.getStatus()).toBe(500);
    expect((firstRes as any).type).toBe('text');
    expect(firstMock.getText()).toContain('upstream timeout');
    expect(g.__MF_DATA_FETCH_MAP__[key][2]).toBe(MF_DATA_FETCH_STATUS.ERROR);
    expect(retryFn).not.toHaveBeenCalled();

    // 2. Subsequent retry skips the ERROR = 3 promise and invokes retryFn cleanly
    const secondMock = createMockContext(reqUrl);
    const secondRes = await dataFetchServerMiddleware(
      secondMock.ctx,
      async () => {},
    );
    expect(secondMock.getStatus()).toBe(200);
    expect(retryFn).toHaveBeenCalledTimes(1);
    expect(secondRes).toEqual({
      type: 'json',
      status: 200,
      body: { retried: true, orderId: 'ord-42' },
    });
    expect(g.__MF_DATA_FETCH_MAP__[key][2]).toBe(MF_DATA_FETCH_STATUS.LOADED);
  });

  it('calls next() when x-mf-data-fetch query parameter is absent', async () => {
    const mock = createMockContext('https://host.test/plain-page?foo=bar');
    const next = rs.fn(async () => 'next-called');
    const res = await dataFetchServerMiddleware(mock.ctx, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res).toBe('next-called');
  });
});
