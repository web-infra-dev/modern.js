import React, { useState } from 'react';
import {
  Link,
  RouterProvider,
  createBrowserRouter,
  useLoaderData,
  useLocation,
} from '@modern-js/runtime-utils/router';
import { act, render as rtlRender, waitFor } from '@testing-library/react';
import { createRuntime } from '../../src/core/plugin';
import {
  type ScopedRootDefinition,
  createScopedRoot,
} from '../../src/core/react/scope';
import { routerPlugin } from '../../src/router/internal';
import {
  clearPrefetchedBridgeServices,
  prefetchBridgeService,
} from '@module-federation/bridge-react/base';
import { helpers, init } from '@module-federation/enhanced/runtime';
import { createReactRemote } from '../../src/mf';
import { hydrate, render } from '../../src/mf/callbacks';

const APPLICATION_SNAPSHOT_PROTOCOL = 'modern-application/2' as const;

const tick = () => new Promise(resolve => setTimeout(resolve, 20));

beforeEach(() => window.history.replaceState(null, '', '/inventory'));

it('hydrates the supplied scoped Root with loader data and keeps DOM, state and Router during prop updates', async () => {
  let loaderCalls = 0;
  function Page({ name }: { name: string }) {
    const data = useLoaderData() as { label: string };
    const [count, setCount] = useState(0);
    return (
      <button
        onClick={() => setCount(value => value + 1)}
      >{`${name}:${data.label}:${count}`}</button>
    );
  }
  const definition: ScopedRootDefinition = {
    routes: [
      {
        id: 'page',
        type: 'nested',
        isRoot: true,
        path: '/',
        component: Page,
        loader: () => {
          loaderCalls++;
          return { label: 'client' };
        },
      },
    ],
    selected: true,
    basename: '/',
    serverLoaders: false,
    getDataBase: () => window.location.origin,
    createRuntime: (context, instancePlugins) =>
      createRuntime([routerPlugin({})], undefined, context, instancePlugins),
  };
  const Root = createScopedRoot(definition);
  const container = document.createElement('div');
  container.innerHTML =
    '<button>Lake:server:0</button><template id="inventory-shell"></template>';
  document.body.append(container);
  const original = container.firstElementChild as HTMLButtonElement;
  const hostData = { loaderData: { page: 'host' }, errors: null };
  window._ROUTER_DATA = hostData;
  const errors: unknown[] = [];
  const navigationListeners = new Set<() => void>();
  const root = await hydrate(<Root name="Lake" />, container, {
    rootComponent: Root,
    navigation: {
      getLocation: () => '/inventory',
      navigate: () => {},
      subscribe(listener) {
        navigationListeners.add(listener);
        return () => navigationListeners.delete(listener);
      },
    },
    snapshot: {
      protocol: APPLICATION_SNAPSHOT_PROTOCOL,
      reactVersion: React.version,
      identifierPrefix: 'inventory-',
      shellMarker: 'inventory-shell',
      pending: [],
      url: `${window.location.origin}/inventory`,
      basename: '/inventory',
      props: { name: 'Lake' },
      routerData: { loaderData: { page: { label: 'server' } }, errors: null },
    },
    updates: new ReadableStream({
      start(controller) {
        controller.close();
      },
    }),
    rootOptions: { onRecoverableError: error => errors.push(error) },
  });
  expect(container.firstElementChild).toBe(original);
  original.click();
  await tick();
  expect(original.textContent).toBe('Lake:server:1');
  expect(
    await render(<Root name="Hill" />, container, {
      rootComponent: Root,
      basename: '/inventory',
      name: 'Hill',
    }),
  ).toBe(root);
  await tick();
  expect(container.firstElementChild).toBe(original);
  expect(original.textContent).toBe('Hill:server:1');
  expect(navigationListeners.size).toBe(1);
  expect(loaderCalls).toBe(0);
  expect(window._ROUTER_DATA).toBe(hostData);
  expect(errors).toEqual([]);
  root.unmount();
  expect(navigationListeners.size).toBe(0);
  expect(container.innerHTML).toBe('');
  container.remove();
  delete window._ROUTER_DATA;
});

it('cancels initialization before commit and ignores its late completion after a replacement mounts', async () => {
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => {
    release = resolve;
  });
  const started = new Promise<void>(resolve => {
    entered = resolve;
  });
  let calls = 0;
  const Root = createScopedRoot({
    routes: [],
    App: () => <p>replacement</p>,
    selected: false,
    basename: '/',
    serverLoaders: false,
    getDataBase: () => window.location.origin,
    createRuntime: (context, instancePlugins) =>
      createRuntime(
        [
          {
            name: 'delayed-application-start',
            setup(api) {
              api.onBeforeRender(async () => {
                if (++calls === 1) {
                  entered();
                  await waiting;
                }
              });
            },
          },
        ],
        undefined,
        context,
        instancePlugins,
      ),
  });
  const container = document.createElement('div');
  document.body.append(container);
  const controller = new AbortController();
  const pending = render(<Root />, container, {
    rootComponent: Root,
    signal: controller.signal,
  });
  const cancelled = expect(pending).rejects.toThrow('unmounted');
  await started;
  controller.abort(new Error('unmounted'));
  await cancelled;
  const replacement = await render(<Root />, container, {
    rootComponent: Root,
  });
  expect(container.textContent).toBe('replacement');
  release();
  await tick();
  expect(container.textContent).toBe('replacement');
  expect(await render(<Root />, container, { rootComponent: Root })).toBe(
    replacement,
  );
  replacement.unmount();
  container.remove();
});

it('retains memory navigation and page state when Bridge updates ordinary props', async () => {
  function Page({ name }: { name: string }) {
    const [count, setCount] = useState(0);
    const location = useLocation();
    return (
      <main>
        <p>{`${name}:${location.pathname}:${count}`}</p>
        <button onClick={() => setCount(value => value + 1)}>Count</button>
        <Link to="/detail">Detail</Link>
      </main>
    );
  }
  const Root = createScopedRoot({
    routes: [
      {
        id: 'page',
        type: 'nested',
        isRoot: true,
        path: '/:page?',
        component: Page,
      },
    ],
    selected: true,
    basename: '/',
    serverLoaders: false,
    getDataBase: () => window.location.origin,
    createRuntime: (context, instancePlugins) =>
      createRuntime([routerPlugin({})], undefined, context, instancePlugins),
  });
  const memoryRoute = { entryPath: '/' };
  const container = document.createElement('div');
  document.body.append(container);
  const root = await render(<Root name="Lake" />, container, {
    rootComponent: Root,
    memoryRoute,
    name: 'Lake',
  });
  await expect
    .poll(() => container.querySelector('p')?.textContent)
    .toBe('Lake:/:0');
  const original = container.querySelector('main');
  container.querySelector('button')!.click();
  await expect
    .poll(() => container.querySelector('p')?.textContent)
    .toBe('Lake:/:1');
  container.querySelector('a')!.click();
  await expect
    .poll(() => container.querySelector('p')?.textContent)
    .toBe('Lake:/detail:1');
  expect(
    await render(<Root name="Hill" />, container, {
      rootComponent: Root,
      memoryRoute,
      name: 'Hill',
    }),
  ).toBe(root);
  await expect
    .poll(() => container.querySelector('p')?.textContent)
    .toBe('Hill:/detail:1');
  expect(container.querySelector('main')).toBe(original);
  expect(window.location.pathname).toBe('/inventory');
  root.unmount();
  container.remove();
});

it('prefetches a Service App NDJSON stream with credentials/headers and cleans up on abort', async () => {
  clearPrefetchedBridgeServices();
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const encoder = new TextEncoder();
  const customFetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(url), init });
    const parsed = JSON.parse(String(init?.body));
    const frames = [
      {
        type: 'meta',
        protocol: 'module-federation/bridge-ssr/producer/v1',
        buildVersion: 'prefetch-build-1',
        identifierPrefix: parsed.request.identifierPrefix,
        hydration: 'progressive',
      },
      { type: 'html', html: '<div>prefetched</div>' },
      { type: 'ready', snapshot: { ok: true } },
      { type: 'done' },
    ];
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `${frames.map(frame => JSON.stringify(frame)).join('\n')}\n`,
            ),
          );
          controller.close();
        },
      }),
      {
        status: 200,
        headers: { 'content-type': 'application/x-ndjson' },
      },
    );
  }) as typeof fetch;

  try {
    const handle = prefetchBridgeService({
      url: 'https://service.producer.test/_modern/mf/service/App',
      moduleName: 'orders/App',
      request: { url: window.location.href, basename: '/inventory' },
      props: { tenant: 'acme' },
      credentials: 'include',
      headers: { 'x-auth': 'token-1' },
      fetch: customFetch,
    });
    await handle.done;
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe(
      'https://service.producer.test/_modern/mf/service/App',
    );
    expect(requests[0].init?.credentials).toBe('include');
    expect(requests[0].init?.headers).toMatchObject({
      'x-auth': 'token-1',
      'content-type': 'application/json',
      accept: 'application/x-ndjson',
    });
    const body = JSON.parse(requests[0].init?.body as string);
    expect(body.request).toMatchObject({
      moduleName: 'orders/App',
      basename: '/inventory',
      props: { tenant: 'acme' },
    });
    expect(window.__MF_BRIDGE_SSR__?.get(handle.sessionId)).toBeDefined();
    handle.abort();
    expect(window.__MF_BRIDGE_SSR__?.get(handle.sessionId)).toBeUndefined();
  } finally {
    clearPrefetchedBridgeServices();
    delete window.__MF_BRIDGE_SSR__;
  }
});

it.each([
  { pathname: '/shop/a%23b/detail', expectedBasename: '/shop/a%23b' },
  { pathname: '/shop/a%2Fb/detail', expectedBasename: '/shop/a%2Fb' },
])(
  'claims prefetched Service App streams for encoded dynamic params ($pathname) on mount with a single POST',
  async ({ pathname, expectedBasename }) => {
    const { default: bridgeServicePlugin } =
      await import('@module-federation/bridge-react/service-runtime-plugin');
    clearPrefetchedBridgeServices();
    const originalUrl = window.location.href;
    window.history.replaceState(null, '', pathname);

    const requests: Array<{ basename?: string; url?: string }> = [];
    const shopSnapshot = {
      version: '1.0.0',
      buildVersion: '1.0.0',
      remoteEntry: 'remoteEntry.js',
      entryGlobalName: 'shop',
      publicPath: 'https://cdn.example/shop/',
      serviceBaseUrl: 'https://shop.example/_modern/mf/service/',
      modules: [
        {
          moduleName: 'App',
          modulePath: './App',
          render: 'bridge',
          servicePath: 'App',
          assets: {
            js: { sync: [], async: [] },
            css: { sync: [], async: [] },
          },
        },
      ],
    };
    const encoder = new TextEncoder();
    const customFetch = (async (
      _url: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const parsed = JSON.parse(String(init?.body));
      requests.push({
        basename: parsed.request.basename,
        url: parsed.request.url,
      });
      const frames = [
        {
          type: 'meta',
          protocol: 'module-federation/bridge-ssr/producer/v1',
          mode: 'ssr',
          hydration: 'progressive',
          buildVersion: '1.0.0',
          identifierPrefix: parsed.request.identifierPrefix,
          stylesheets: [],
          client: {
            name: 'shop',
            expose: './App',
            snapshot: shopSnapshot,
          },
        },
        {
          type: 'html',
          seq: 1,
          html: `<div data-testid="claimed">${expectedBasename}</div>`,
        },
        { type: 'ready', seq: 2, snapshot: {} },
        { type: 'done', seq: 3 },
      ];
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                `${frames.map(frame => JSON.stringify(frame)).join('\n')}\n`,
              ),
            );
            controller.close();
          },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/x-ndjson' },
        },
      );
    }) as typeof fetch;

    (globalThis as Record<string, any>).shop = {
      init: () => {},
      get: async () => () => ({
        default: () => ({
          render: () => {},
          hydrate: () => {},
          destroy: () => {},
        }),
      }),
    };

    const originalAppendChild = document.head.appendChild.bind(document.head);
    const appendSpy = rstest
      .spyOn(document.head, 'appendChild')
      .mockImplementation((node: any) => {
        if (
          node?.tagName === 'SCRIPT' &&
          typeof node.src === 'string' &&
          node.src.includes('cdn.example/shop/remoteEntry.js')
        ) {
          queueMicrotask(() => {
            node.onload?.(new Event('load'));
          });
          return node;
        }
        return originalAppendChild(node);
      });

    const instance = init({
      name: 'encoded_prefetch_host',
      remotes: [{ name: 'shop', version: '1.0.0' }],
      plugins: [
        bridgeServicePlugin({
          ingressPath: '/_modern/mf/service',
          services: {
            shop: { fetch: customFetch },
          },
        }),
      ],
    });
    (globalThis as Record<string, any>).__FEDERATION__ = {
      ...(globalThis as Record<string, any>).__FEDERATION__,
      moduleInfo: {
        'shop:1.0.0': shopSnapshot,
      },
    };

    const Remote = createReactRemote({
      remote: () => instance.loadRemote('shop/App'),
    });
    const router = createBrowserRouter([
      {
        path: '/shop/:store/*',
        Component: () => <Remote />,
      },
    ]);
    let view: ReturnType<typeof rtlRender> | undefined;
    try {
      const handle = prefetchBridgeService({
        url: '/_modern/mf/service/shop%2FApp',
        moduleName: 'shop/App',
        fetch: customFetch,
        request: {
          url: window.location.href,
          basename: expectedBasename,
        },
      });
      await handle.done;
      expect(requests).toHaveLength(1);
      expect(requests[0].basename).toBe(expectedBasename);

      await act(async () => {
        view = rtlRender(<RouterProvider router={router} />);
      });
      await waitFor(() => {
        expect(view!.getByTestId('claimed').textContent).toBe(expectedBasename);
      });
      // Mounting default createReactRemote must claim the prefetched stream
      // instead of firing a second POST due to basename encoding mismatch.
      expect(requests).toHaveLength(1);
    } finally {
      appendSpy.mockRestore();
      await act(async () => {
        view?.unmount();
      });
      router.dispose();
      clearPrefetchedBridgeServices();
      delete window.__MF_BRIDGE_SSR__;
      delete (globalThis as Record<string, any>).shop;
      helpers.global.resetFederationGlobalInfo();
      window.history.replaceState(null, '', originalUrl);
    }
  },
);
