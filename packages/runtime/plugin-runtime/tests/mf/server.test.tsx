import React from 'react';
import { renderToReadableStream, renderToString } from 'react-dom/server';
import {
  BridgeSSRContext,
  createBridgeSSRController,
} from '@module-federation/react/ssr';
import {
  createStaticHandler,
  createStaticRouter,
  StaticRouterProvider,
  useLoaderData,
} from '@modern-js/runtime-utils/router';
import { helpers, init } from '@module-federation/enhanced/runtime';
import type {
  CreateReactRemoteFactoryConfig,
  CreateReactRemoteOptions,
  ReactRemoteProps,
} from '@module-federation/react';
import { createRuntime } from '../../src/core/plugin';
import { createScopedRoot } from '../../src/core/react/scope.node';
import { routerPlugin } from '../../src/router/internal';
import * as mfNodePublicExports from '../../src/mf.node';
import { createReactRemote } from '../../src/mf.node';
import {
  createModernBridgeComponent,
  hydrate,
  render,
  renderStream,
} from '../../src/mf/provider.node';
import { createBridgeComponent } from '@module-federation/react/server';

const { ssrSpy } = rstest.hoisted(() => ({
  ssrSpy: {
    last: undefined as ReactRemoteProps | undefined,
    intercept: false,
    nativeCreateCalls: [] as CreateReactRemoteOptions[],
  },
}));

rstest.mock('@module-federation/react', () => {
  const actual = rstest.requireActual('@module-federation/react');
  const spiedCreateReactRemote = (options: CreateReactRemoteOptions) => {
    ssrSpy.nativeCreateCalls.push(options);
    if (ssrSpy.intercept) {
      return function MockNodeNativeRemote(props: Record<string, unknown>) {
        ssrSpy.last = { ...options, props } as ReactRemoteProps;
        return React.createElement('div', null, 'native-ssr');
      };
    }
    return actual.createReactRemote(options);
  };
  const spiedReactRemote = (props: ReactRemoteProps) => {
    ssrSpy.last = props;
    if (ssrSpy.intercept) return React.createElement('div', null, 'ssr');
    return React.createElement(actual.ReactRemote, props);
  };
  return {
    ...actual,
    createReactRemote: spiedCreateReactRemote,
    ReactRemote: spiedReactRemote,
    createReactRemoteFactory: (config: CreateReactRemoteFactoryConfig = {}) =>
      actual.createReactRemoteFactory({
        ...config,
        createReactRemote: config.createReactRemote ?? spiedCreateReactRemote,
        ReactRemote: config.ReactRemote ?? spiedReactRemote,
      }),
  };
});

it('runs the selected Root at the consumer basename and transports loader data without restoring the selection prefix', async () => {
  const requests: string[] = [];
  function Page() {
    const data = useLoaderData() as { id: string };
    return <p>Product {data.id}</p>;
  }
  const Root = createScopedRoot({
    routes: [
      {
        id: 'detail',
        type: 'nested',
        path: 'detail/:id',
        component: Page,
        loader: ({ params, request }: any) => {
          requests.push(request.url);
          return { id: params.id };
        },
      },
    ],
    selected: true,
    dataRoute: '/product',
    basename: '/',
    serverLoaders: true,
    getDataBase: () => {
      throw new Error(
        'Server rendering must not call the browser data endpoint',
      );
    },
    createRuntime: (context, instancePlugins) =>
      createRuntime([routerPlugin({})], undefined, context, instancePlugins),
  });
  const result = await renderStream(<Root />, {
    rootComponent: Root,
    url: 'http://host/inventory/detail/42?tab=stock',
    basename: '/inventory',
    identifierPrefix: 'inventory-',
    props: {},
    signal: new AbortController().signal,
  });
  const html = await new Response(result.stream).text();
  expect(html).toContain('Product');
  expect(html).toContain('42');
  expect(html).not.toContain('<html');
  expect(requests).toEqual(['http://host/inventory/detail/42?tab=stock']);
  expect(result).not.toHaveProperty('snapshot');
  expect(await result.hydration.snapshot).toMatchObject({
    basename: '/inventory',
    url: 'http://host/inventory/detail/42?tab=stock',
    routerData: { loaderData: { detail: { id: '42' } } },
  });
});

it.each(['Modern helper', 'explicit callbacks'])(
  'passes the original scoped Root and business props through the Core provider with %s',
  async kind => {
    const Root = createScopedRoot({
      App: ({ name }: { name: string }) => <p>Hello {name}</p>,
      routes: [],
      selected: false,
      basename: '/',
      serverLoaders: false,
      getDataBase: () => 'http://remote',
      createRuntime: (context, instancePlugins) =>
        createRuntime([], undefined, context, instancePlugins),
    });
    const factory =
      kind === 'Modern helper'
        ? createModernBridgeComponent({ rootComponent: Root })
        : createBridgeComponent({
            rootComponent: Root,
            render,
            hydrate,
            renderStream,
          });
    const provider = factory();
    const result = await provider.renderStream!({
      instanceId: 'inventory-test',
      url: 'http://host/inventory',
      basename: '/inventory',
      identifierPrefix: 'inventory-',
      props: { name: 'Lake' },
      signal: new AbortController().signal,
    });
    let html = '';
    let snapshot: unknown;
    if (!('protocol' in result))
      throw new Error('Expected normalized Bridge producer messages');
    expect(result.hydration).toBe('progressive');
    const reader = result.messages.getReader();
    const types: string[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      types.push(value.type);
      if (value.type === 'html') html += value.html;
      if (value.type === 'ready') snapshot = value.snapshot;
    }
    expect(types).toContain('ready');
    expect(types).not.toContain('data');
    expect(types.at(-1)).toBe('done');
    expect(html).toContain('Hello');
    expect(html).toContain('Lake');
    expect(snapshot).toMatchObject({
      props: { name: 'Lake' },
      basename: '/inventory',
    });
  },
);

it('renders a scoped Modern application using react-dom/server.edge when MODERN_SSR_ENV is edge', async () => {
  const previousEnv = process.env.MODERN_SSR_ENV;
  process.env.MODERN_SSR_ENV = 'edge';
  try {
    function EdgePage() {
      const data = useLoaderData() as { region: string };
      return <p>Edge Region: {data.region}</p>;
    }
    const Root = createScopedRoot({
      routes: [
        {
          id: 'edge-route',
          type: 'nested',
          path: 'status',
          component: EdgePage,
          loader: () => ({ region: 'HKG' }),
        },
      ],
      selected: true,
      dataRoute: '/edge',
      basename: '/',
      serverLoaders: true,
      getDataBase: () => 'http://edge-remote',
      createRuntime: (context, instancePlugins) =>
        createRuntime([routerPlugin({})], undefined, context, instancePlugins),
    });
    const result = await renderStream(<Root />, {
      rootComponent: Root,
      url: 'https://host.edge/service/status',
      basename: '/service',
      identifierPrefix: 'edge-service-',
      props: {},
      signal: new AbortController().signal,
    });
    const html = await new Response(result.stream).text();
    expect(html).toContain('Edge Region:');
    expect(html).toContain('HKG');
    expect(html).toContain('edge-service-shell');
    expect(await result.hydration.snapshot).toMatchObject({
      basename: '/service',
      routerData: { loaderData: { 'edge-route': { region: 'HKG' } } },
    });
  } finally {
    if (previousEnv === undefined) {
      delete process.env.MODERN_SSR_ENV;
    } else {
      process.env.MODERN_SSR_ENV = previousEnv;
    }
  }
});

it('shares @modern-js/runtime/cache SWR data across users with different cookies while preserving per-request dedup and user-specific cookie reads', async () => {
  const { cache, clearStore } = await import('../../src/cache');
  await clearStore();

  let dictFetches = 0;
  let requestMetaFetches = 0;
  const userCookiesSeen: string[] = [];

  const getPublicDict = cache(
    async (locale: string) => {
      dictFetches += 1;
      return { locale, revision: dictFetches };
    },
    { maxAge: 60_000, revalidate: 60_000 },
  );

  const getRequestMeta = cache(async () => {
    requestMetaFetches += 1;
    return `meta-${requestMetaFetches}`;
  });

  function DashboardPage() {
    const data = useLoaderData() as {
      dict: { locale: string; revision: number };
      meta1: string;
      meta2: string;
      cookie: string;
    };
    return (
      <section>
        {data.dict.locale}:{data.dict.revision}|{data.meta1}|{data.meta2}|
        {data.cookie}
      </section>
    );
  }

  const Root = createScopedRoot({
    routes: [
      {
        id: 'dashboard',
        type: 'nested',
        path: 'dashboard',
        component: DashboardPage,
        loader: async ({ request }: any) => {
          const cookie = request.headers.get('cookie') || '';
          userCookiesSeen.push(cookie);
          const locale = request.headers.get('accept-language') || 'en-US';
          const [dict, meta1, meta2] = await Promise.all([
            getPublicDict(locale),
            getRequestMeta(),
            getRequestMeta(),
          ]);
          return { dict, meta1, meta2, cookie };
        },
      },
    ],
    selected: true,
    dataRoute: '/portal',
    basename: '/',
    serverLoaders: true,
    getDataBase: () => {
      throw new Error('Server rendering must not call browser data endpoint');
    },
    createRuntime: (context, instancePlugins) =>
      createRuntime([routerPlugin({})], undefined, context, instancePlugins),
  });

  try {
    const resA = await renderStream(<Root />, {
      rootComponent: Root,
      url: 'https://host.example/portal/dashboard',
      basename: '/portal',
      identifierPrefix: 'portal-a-',
      headers: { cookie: 'sid=alice', 'accept-language': 'en-US' },
      props: {},
      signal: new AbortController().signal,
    });
    const htmlA = await new Response(resA.stream).text();
    const snapA = await resA.hydration.snapshot;

    const resB = await renderStream(<Root />, {
      rootComponent: Root,
      url: 'https://host.example/portal/dashboard',
      basename: '/portal',
      identifierPrefix: 'portal-b-',
      headers: { cookie: 'sid=bob', 'accept-language': 'en-US' },
      props: {},
      signal: new AbortController().signal,
    });
    const htmlB = await new Response(resB.stream).text();
    const snapB = await resB.hydration.snapshot;

    expect(htmlA).toContain('sid=alice');
    expect(htmlB).toContain('sid=bob');
    expect(snapA.routerData?.loaderData?.dashboard).toEqual({
      dict: { locale: 'en-US', revision: 1 },
      meta1: 'meta-1',
      meta2: 'meta-1',
      cookie: 'sid=alice',
    });
    expect(snapB.routerData?.loaderData?.dashboard).toEqual({
      dict: { locale: 'en-US', revision: 1 },
      meta1: 'meta-2',
      meta2: 'meta-2',
      cookie: 'sid=bob',
    });
    expect(dictFetches).toBe(1);
    expect(requestMetaFetches).toBe(2);
    expect(userCookiesSeen).toEqual(['sid=alice', 'sid=bob']);
  } finally {
    await clearStore();
  }
});

it('exports only createReactRemote from @modern-js/runtime/mf/server and supports autoInject & overrides on SSR', async () => {
  expect(Object.keys(mfNodePublicExports)).toEqual(['createReactRemote']);
  expect(typeof mfNodePublicExports.createReactRemote).toBe('function');

  ssrSpy.intercept = false;
  ssrSpy.last = undefined;
  ssrSpy.nativeCreateCalls.length = 0;
  const activeInstance = init({ name: 'ssr_auto_inject_host', remotes: [] });
  const observedBasenames: Array<string | undefined> = [];
  const bridgeModule = {
    default: () => ({
      render() {},
      destroy() {},
      async renderStream(info: { basename?: string }) {
        observedBasenames.push(info.basename);
        return {
          protocol: 'module-federation/bridge-ssr/producer/v1' as const,
          hydration: 'progressive' as const,
          abort() {},
          messages: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'html', html: '<span>ssr-ok</span>' });
              controller.enqueue({ type: 'ready', snapshot: {} });
              controller.enqueue({ type: 'done' });
              controller.close();
            },
          }),
        };
      },
    }),
  };
  (activeInstance.remoteHandler as any).getLoadedRemoteInfo = () => ({
    id: 'ssr/App',
    isModule: true,
    recovered: false,
    remoteMatchInfo: {
      expose: './App',
      remoteSnapshot: {
        modules: [{ modulePath: './App', render: 'bridge' }],
      },
    },
  });

  const renderInStaticRouter = async (
    Component: React.ComponentType,
    useStream = false,
  ) => {
    const routes = [
      {
        path: '/stores/:storeId/inventory/*',
        Component,
      },
    ];
    const handler = createStaticHandler(routes, { basename: '/admin' });
    const context = await handler.query(
      new Request('http://host.test/admin/stores/100/inventory/detail'),
    );
    if (context instanceof Response) throw new Error('Unexpected redirect');
    const router = createStaticRouter(handler.dataRoutes, context);
    if (!useStream) {
      return renderToString(
        <StaticRouterProvider router={router} context={context} />,
      );
    }
    const controller = createBridgeSSRController({
      url: 'http://host.test/admin/stores/100/inventory/detail',
      identifierPrefix: 'mf-ssr-',
    });
    const stream = await renderToReadableStream(
      <BridgeSSRContext.Provider value={controller.context}>
        <StaticRouterProvider router={router} context={context} />
      </BridgeSSRContext.Provider>,
    );
    await stream.allReady;
    const reader = controller.processReadableStream(stream).getReader();
    let html = '';
    const decoder = new TextDecoder();
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      html += decoder.decode(next.value, { stream: true });
    }
    reader.releaseLock();
    return html;
  };

  try {
    // 1. Default auto-injects instance + inferred basename on SSR Bridge stream
    const DefaultRemote = createReactRemote({
      remote: async () => bridgeModule,
    });
    await renderInStaticRouter(DefaultRemote, true);
    expect(ssrSpy.last?.instance).toBe(activeInstance);
    expect(observedBasenames.at(-1)).toBe('/admin/stores/100/inventory');

    // 2. autoInject: { ssr: false } skips Modern SSR router context injection while keeping instance injection
    ssrSpy.last = undefined;
    const NoSsrAutoRemote = createReactRemote({
      remote: async () => bridgeModule,
      autoInject: { ssr: false },
    });
    await renderInStaticRouter(NoSsrAutoRemote, true);
    expect(ssrSpy.last?.instance).toBe(activeInstance);
    expect(observedBasenames.at(-1)).toBeUndefined();

    // 3. autoInject: false delegates directly to native createReactRemote
    ssrSpy.intercept = true;
    ssrSpy.last = undefined;
    const remoteFn = () => null;
    const NativeSsrRemote = createReactRemote({
      remote: remoteFn,
      autoInject: false,
      ssr: false,
    });
    expect(ssrSpy.nativeCreateCalls).toHaveLength(1);
    expect(ssrSpy.nativeCreateCalls[0]).toEqual({
      remote: remoteFn,
      noSSR: true,
    });
    await renderInStaticRouter(NativeSsrRemote);
    expect(ssrSpy.last?.instance).toBeUndefined();
    expect(ssrSpy.last?.basename).toBeUndefined();
    expect(ssrSpy.last?.noSSR).toBe(true);
  } finally {
    ssrSpy.intercept = false;
    helpers.global.resetFederationGlobalInfo();
  }
});
