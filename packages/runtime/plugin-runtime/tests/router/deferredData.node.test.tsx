import { storage } from '@modern-js/runtime-utils/node';
import { getInitialContext, setGlobalContext } from '../../src/core/context';
import { registerPlugin } from '../../src/core/plugin';
import { routerPlugin } from '../../src/router/internal';

const later = <T,>(value: T, ms: number): Promise<T> =>
  new Promise(resolve => setTimeout(() => resolve(value), ms));

// Run the server router plugin for one string SSR request.
const runStringSSR = async (
  loader: () => unknown,
  ssr: { deferredDataTimeout?: number } = {},
) => {
  setGlobalContext({
    routes: [
      {
        id: 'page',
        type: 'nested',
        isRoot: true,
        path: '/',
        component: () => null,
        loader,
      },
    ],
  });
  const runtime = registerPlugin([routerPlugin({})], { router: {} });
  const context = getInitialContext(false);
  const onError = rstest.fn();
  const onTiming = rstest.fn();
  context.ssrContext = {
    mode: 'string',
    baseUrl: '/',
    request: { raw: new Request('http://localhost/') },
    onError,
    onTiming,
    ...ssr,
  } as any;
  runtime.pluginAPI.updateRuntimeContext(context);
  const start = Date.now();
  await storage.run(
    { headers: new Headers(), activeDeferreds: new Map() } as any,
    () => runtime.hooks.onBeforeRender.call(context),
  );
  return {
    elapsed: Date.now() - start,
    data: context.routerContext!.loaderData.page as Record<string, unknown>,
    onError,
    onTiming,
  };
};

const timings = (onTiming: ReturnType<typeof rstest.fn>) =>
  onTiming.mock.calls.map(([name]) => name);

describe('string SSR deferred loader data (server router plugin)', () => {
  afterEach(() => {
    rstest.restoreAllMocks();
  });

  it('does not wait for promises without deferredDataTimeout and warns once in development', async () => {
    const warn = rstest.spyOn(console, 'warn').mockImplementation(() => {});
    const never = new Promise(() => undefined);
    const loader = () => ({ ready: 1, never });

    const { elapsed, data, onTiming } = await runStringSSR(loader);
    expect(elapsed).toBeLessThan(1000);
    expect(data).toEqual({ ready: 1, never });
    expect(timings(onTiming)).not.toContain('ssr-deferred-data');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain(
      '"never" in the loader data of route "page" is a promise',
    );

    await runStringSSR(loader);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('waits up to deferredDataTimeout and reports rejected and late values', async () => {
    const broken = new Error('backend 500');
    const { data, onError, onTiming } = await runStringSSR(
      () => ({
        fast: later('fast', 5),
        slow: later('slow', 500),
        broken: later(null, 5).then(() => {
          throw broken;
        }),
      }),
      { deferredDataTimeout: 50 },
    );

    expect(data.fast).toBe('fast');
    // left for the browser
    expect(data.slow).toBeInstanceOf(Promise);
    expect(data.broken).toBeInstanceOf(Promise);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      broken,
      'App error occurs in deferred data of data loader (route "page", key "broken")',
    );
    expect(timings(onTiming)).toEqual(
      expect.arrayContaining([
        'ssr-deferred-data',
        'ssr-deferred-data-timeout',
      ]),
    );
  });

  it('reports no timeout when every value settles in time', async () => {
    const { data, onError, onTiming } = await runStringSSR(
      () => ({ fast: later('fast', 5) }),
      { deferredDataTimeout: 200 },
    );
    expect(data.fast).toBe('fast');
    expect(onError).not.toHaveBeenCalled();
    expect(timings(onTiming)).toContain('ssr-deferred-data');
    expect(timings(onTiming)).not.toContain('ssr-deferred-data-timeout');
  });

  it('treats a deferredDataTimeout beyond the setTimeout range as a long wait', async () => {
    // setTimeout fires at once for Infinity or more than 2^31 - 1 ms
    const { data } = await runStringSSR(() => ({ value: later('done', 30) }), {
      deferredDataTimeout: Number.POSITIVE_INFINITY,
    });
    expect(data.value).toBe('done');
  });
});
