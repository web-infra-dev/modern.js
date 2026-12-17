import React, { useState } from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import {
  Link,
  Outlet,
  createBrowserRouter,
  useLoaderData,
  useLocation,
} from '@modern-js/runtime-utils/router';
import {
  createScopedRoot,
  getScopedRootDefinition,
} from '../../src/core/react/scope';
import {
  createRuntime,
  registerRuntimeDefinition,
  type RuntimePlugin,
} from '../../src/core/plugin';
import { createRoot } from '../../src/core/react';
import { render as renderPage } from '../../src/core/browser';
import { setGlobalContext } from '../../src/core/context';
import { routerPlugin } from '../../src/router/internal';

const { routing } = rstest.hoisted(() => ({
  routing: { current: undefined as any },
}));
rstest.mock('@module-federation/bridge-react/base', () => ({
  ...rstest.requireActual('@module-federation/bridge-react/base'),
  useBridgeRouter: () => routing.current,
}));

const originalURL = window.location.href;
beforeEach(() => {
  routing.current = { memoryRoute: { entryPath: '/' } };
  window.history.replaceState(null, '', '/');
});
afterEach(() => window.history.replaceState(null, '', originalURL));

function nested(
  id: string,
  path: string | undefined,
  extra: Record<string, any> = {},
) {
  return {
    id,
    type: 'nested' as const,
    origin: (extra.origin ?? 'config') as 'config' | 'file-system',
    ...(path !== undefined ? { path } : {}),
    ...extra,
  };
}

function makeScopedRoot(opts: {
  routes: any[];
  dataRoute?: string;
  basename?: string;
  serverLoaders?: boolean;
  getDataBase?: () => string;
  supportHtml5History?: boolean;
  App?: React.ComponentType<any>;
  plugins?: RuntimePlugin<any>[];
}) {
  return createScopedRoot({
    selected: true,
    ...(opts.dataRoute !== undefined ? { dataRoute: opts.dataRoute } : {}),
    basename: opts.basename ?? '/',
    serverLoaders: opts.serverLoaders ?? false,
    getDataBase: opts.getDataBase ?? (() => 'https://producer.example'),
    ...(opts.App ? { App: opts.App } : {}),
    routes: opts.routes,
    createRuntime: (context, instancePlugins) =>
      createRuntime(
        [
          routerPlugin(
            opts.supportHtml5History === undefined
              ? {}
              : { supportHtml5History: opts.supportHtml5History },
          ),
          ...(opts.plugins || []),
        ],
        undefined,
        context,
        instancePlugins,
      ),
  });
}

it.each([true, false])(
  'owns separate contexts and state across two mounts (independent memory: %s)',
  async memory => {
    if (!memory) routing.current = undefined;
    const hostData = window._ROUTER_DATA;
    window._ROUTER_DATA = {
      loaderData: { root: 'Host data must not leak' },
      errors: null,
    };
    const requests: string[] = [];
    const initialized = rstest.fn();
    function Layout({ label }: { label: string }) {
      const [count, setCount] = useState(0);
      const data = useLoaderData() as string;
      return (
        <section>
          <h2>{label}</h2>
          <p>{data}</p>
          <button onClick={() => setCount(value => value + 1)}>
            Count {count}
          </button>
          <Link to="detail/42">Detail</Link>
          <Outlet />
        </section>
      );
    }
    const Root = makeScopedRoot({
      dataRoute: '/product',
      getDataBase: () => 'http://producer',
      plugins: [
        {
          name: 'observe',
          setup: api => api.onBeforeRender(initialized),
        },
      ],
      routes: [
        nested('root', '/', {
          origin: 'file-system',
          isRoot: true,
          component: Layout,
          loader: () => 'ancestor loader',
          children: [
            nested('product', '/', {
              origin: 'file-system',
              component: () => <Outlet />,
              children: [
                nested('list', undefined, {
                  origin: 'file-system',
                  index: true,
                  component: () => <p>List</p>,
                }),
                nested('detail', 'detail/:id', {
                  origin: 'file-system',
                  loader: ({ request }: { request: Request }) => {
                    requests.push(request.url);
                    return null;
                  },
                  component: () => {
                    const location = useLocation();
                    return <p>Detail page {location.pathname}</p>;
                  },
                }),
              ],
            }),
          ],
        }),
      ],
    });
    const first = render(<Root label="First" />);
    const second = render(<Root label="Second" />);
    try {
      await waitFor(() =>
        expect(first.container.textContent).toContain('List'),
      );
      await waitFor(() =>
        expect(second.container.textContent).toContain('List'),
      );
      fireEvent.click(first.container.querySelector('button')!);
      fireEvent.click(first.container.querySelector('a')!);
      await waitFor(() =>
        expect(first.container.textContent).toContain('Detail page'),
      );
      await waitFor(() =>
        expect(second.container.textContent).toContain(
          memory ? 'List' : 'Detail page',
        ),
      );
      expect(second.container.textContent).toContain('Count 0');
      first.rerender(<Root label="Updated" />);
      await waitFor(() =>
        expect(first.container.textContent).toContain('Updated'),
      );
      expect(first.container.textContent).toContain('Count 1');
      expect(first.container.textContent).toContain('ancestor loader');
      expect(first.container.textContent).not.toContain(
        'Host data must not leak',
      );
      expect(initialized).toHaveBeenCalledTimes(2);
      expect(requests).toHaveLength(memory ? 1 : 2);
      expect(new URL(requests[0]).pathname).toBe('/detail/42');
      expect(first.container.textContent).toContain('Detail page /detail/42');
    } finally {
      first.unmount();
      second.unmount();
      window._ROUTER_DATA = hostData;
    }
  },
);

it('supports extended BridgeMemoryRoute initialEntries, initialIndex, and state in scoped mounts', async () => {
  routing.current = {
    memoryRoute: {
      initialEntries: [
        '/home',
        {
          pathname: '/detail/42',
          search: '?tab=specs',
          state: { from: 'card' },
        },
      ],
      initialIndex: 1,
    },
  };
  const Root = makeScopedRoot({
    routes: [
      nested('home', '/home', { component: () => <p>Home</p> }),
      nested('detail', '/detail/:id', {
        component: () => {
          const loc = useLocation();
          return (
            <p data-testid="mem-loc">
              {loc.pathname}
              {loc.search}:{String((loc.state as any)?.from)}
            </p>
          );
        },
      }),
    ],
  });
  const view = render(<Root />);
  try {
    await waitFor(() =>
      expect(view.getByTestId('mem-loc').textContent).toBe(
        '/detail/42?tab=specs:card',
      ),
    );
  } finally {
    view.unmount();
  }
});

it('keeps legacy component, memo, null and whole-application calls compatible', async () => {
  const App = () => <p>Legacy app</p>;
  const Memo = React.memo(App);
  setGlobalContext({ App });
  registerRuntimeDefinition((context, instancePlugins) =>
    createRuntime([], undefined, context, instancePlugins),
  );
  for (const Root of [
    createRoot(),
    createRoot(undefined),
    createRoot(null),
    createRoot({}),
    createRoot(App),
    createRoot(Memo),
  ]) {
    expect([App, Memo]).toContain(getScopedRootDefinition(Root)?.App);
    const container = document.createElement('div');
    document.body.append(container);
    let mounted: Awaited<ReturnType<typeof renderPage>>;
    await act(async () => {
      mounted = await renderPage(<Root />, container);
    });
    expect(container.textContent).toBe('Legacy app');
    await act(async () => mounted.unmount());
    container.remove();
  }
  expect(() => createRoot({ route: '/product' })).toThrow('statically defined');
});

it('aborts only the unmounted instance loader and reports cleanup errors after unmount', async () => {
  const signals: AbortSignal[] = [];
  const AbortRoot = makeScopedRoot({
    dataRoute: '/product',
    getDataBase: () => 'http://producer',
    routes: [
      nested('product', '/', {
        component: () => <p>Product</p>,
        loader: ({ request }: { request: Request }) =>
          new Promise(resolve => {
            signals.push(request.signal);
            request.signal.addEventListener('abort', () => resolve(null), {
              once: true,
            });
          }),
      }),
    ],
  });
  const first = render(<AbortRoot />);
  const second = render(<AbortRoot />);
  try {
    await waitFor(() => expect(signals).toHaveLength(2));
    first.unmount();
    expect(signals[0].aborted).toBe(true);
    expect(signals[1].aborted).toBe(false);
  } finally {
    first.unmount();
    second.unmount();
  }

  const unsubscribe = rstest.fn();
  routing.current = {
    navigation: {
      getLocation: () => '/',
      subscribe: () => unsubscribe,
      navigate: rstest.fn(),
    },
  };
  const routerFailure = new Error('Router cleanup failed');
  const pluginFailure = new Error('Plugin cleanup failed');
  const cleanup = rstest.fn();
  const initialized = rstest.fn();
  const report = rstest.spyOn(console, 'error').mockImplementation(() => {});
  const CleanupRoot = makeScopedRoot({
    routes: [nested('root', '/', { component: () => <p>Mounted scope</p> })],
    plugins: [
      {
        name: 'observe-cleanup',
        setup(api) {
          api.onBeforeRender(initialized);
          api.onDispose(cleanup);
          api.onDispose(() => {
            throw pluginFailure;
          });
        },
      },
    ],
  });
  const view = render(<CleanupRoot />);
  try {
    await waitFor(() =>
      expect(view.container.textContent).toContain('Mounted scope'),
    );
    const context = initialized.mock.calls[0][0];
    const router = context.application.router;
    const origDispose = router.dispose.bind(router);
    const disposed = rstest.spyOn(router, 'dispose').mockImplementation(() => {
      origDispose();
      throw routerFailure;
    });
    await act(async () => view.unmount());
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(disposed).toHaveBeenCalledTimes(1);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(context.application.router).toBeUndefined();
    const reported = report.mock.calls.map(([error]) => error);
    expect(reported).toHaveLength(2);
    expect(reported[0].errors).toContain(routerFailure);
    expect(reported[1].errors[0].errors).toContain(pluginFailure);
  } finally {
    view.unmount();
    report.mockRestore();
  }
});

it.each(['', '/producer'])(
  'keeps server loader source URLs with basename %s separate from local route locations and client loaders',
  async producerBase => {
    const serverRequests: Request[] = [];
    const clientRequests: Request[] = [];
    const Root = makeScopedRoot({
      dataRoute: '/product',
      basename: producerBase,
      serverLoaders: true,
      routes: [
        nested('root', undefined, {
          isRoot: true,
          component: () => (
            <>
              <Link to="detail/a%2Fb?tab=stock#summary">Detail</Link>
              <Outlet />
            </>
          ),
          loader: ({ request }: { request: Request }) => {
            serverRequests.push(request);
            return null;
          },
          children: [
            nested('product', '/', {
              clientData: true,
              component: Outlet,
              loader: ({ request }: { request: Request }) => {
                clientRequests.push(request);
                return null;
              },
              children: [
                nested('product/detail/($id)', 'detail/:id', {
                  loader: ({
                    request,
                    params,
                  }: {
                    request: Request;
                    params: { id: string };
                  }) => {
                    serverRequests.push(request);
                    return { id: params.id };
                  },
                  component: () => {
                    const loc = useLocation();
                    const data = useLoaderData() as { id: string };
                    return (
                      <p>
                        {loc.pathname}
                        {loc.search}
                        {loc.hash} id={data.id}
                      </p>
                    );
                  },
                }),
              ],
            }),
          ],
        }),
      ],
    });
    const view = render(<Root />);
    try {
      await waitFor(() =>
        expect(view.container.querySelector('a')).not.toBeNull(),
      );
      expect(serverRequests[0].url).toBe(
        `https://producer.example${producerBase}/product`,
      );
      expect(new URL(clientRequests[0].url).pathname).toBe('/');
      fireEvent.click(view.container.querySelector('a')!);
      await waitFor(() =>
        expect(view.container.textContent).toContain(
          '/detail/a%2Fb?tab=stock#summary id=a/b',
        ),
      );
      expect(serverRequests.at(-1)!.url).toBe(
        `https://producer.example${producerBase}/product/detail/a%2Fb?tab=stock`,
      );
      expect(new URL(clientRequests.at(-1)!.url).pathname).toBe(
        '/detail/a%2Fb',
      );
    } finally {
      view.unmount();
    }
  },
);

it.each([
  { html5: true, uppercase: false, baseElement: false, testLifecycle: true },
  { html5: false, uppercase: false, baseElement: false, testLifecycle: false },
  { html5: true, uppercase: true, baseElement: false, testLifecycle: false },
  { html5: false, uppercase: false, baseElement: true, testLifecycle: false },
])(
  'resolves href/history and recreates changed mount with history config %j',
  async ({ html5, uppercase, baseElement, testLifecycle }) => {
    const initial = '/admin/stores/100/inventory';
    const next = '/admin/stores/200/inventory';
    const physical = (p: string) => (html5 ? p : `/#${p}`);
    window.history.replaceState(
      null,
      '',
      physical(
        `${uppercase ? initial.toUpperCase() : initial}/detail/42?tab=stock#summary`,
      ),
    );
    const base = document.createElement('base');
    if (baseElement) {
      base.href = '/';
      document.head.append(base);
    }
    const requests: Request[] = [];
    const initialized = rstest.fn();
    let slowRequest: Request | undefined;
    let releaseSlow: (() => void) | undefined;
    let pending: Promise<void> | undefined;
    const listeners = new Set<() => void>();
    let hostLocation = `${initial}/detail/42?tab=stock#summary`;
    routing.current = {
      navigation: {
        getLocation: () => hostLocation,
        createHref: (href: string) => (html5 ? href : `#${href}`),
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        navigate: rstest.fn(),
      },
    };
    const Root = makeScopedRoot({
      dataRoute: '/product',
      basename: '/producer',
      serverLoaders: true,
      supportHtml5History: html5,
      plugins: [
        { name: 'observe', setup: api => api.onBeforeRender(initialized) },
      ],
      routes: [
        nested('root', '/', {
          isRoot: true,
          component: ({ label }: { label?: string }) => {
            const [count, setCount] = useState(0);
            return (
              <>
                <span>{label}</span>
                <button onClick={() => setCount(count + 1)}>
                  Count {count}
                </button>
                <Link to="detail/43?tab=next#forecast">Next</Link>
                <Outlet />
              </>
            );
          },
          children: [
            nested('slow', 'slow', {
              loader: ({ request }: { request: Request }) =>
                new Promise(resolve => {
                  slowRequest = request;
                  releaseSlow = () =>
                    resolve(
                      new Response(null, {
                        status: 302,
                        headers: { Location: '/detail/98' },
                      }),
                    );
                }),
            }),
            nested('redirect', 'redirect', {
              loader: () =>
                new Response(null, {
                  status: 302,
                  headers: { Location: '/detail/99' },
                }),
            }),
            nested('detail', 'detail/:id', {
              loader: ({ request }: { request: Request }) => {
                requests.push(request);
                return null;
              },
              component: () => {
                const loc = useLocation();
                return (
                  <p>
                    {loc.pathname}
                    {loc.search}
                    {loc.hash}
                  </p>
                );
              },
            }),
          ],
        }),
      ],
    });
    const view = render(<Root basename={initial} />);
    try {
      await waitFor(() =>
        expect(view.container.textContent).toContain(
          '/detail/42?tab=stock#summary',
        ),
      );
      expect(requests[0].url).toBe(
        'https://producer.example/producer/product/detail/42?tab=stock',
      );
      expect(view.container.querySelector('a')!.getAttribute('href')).toBe(
        `${baseElement ? window.location.href.split('#')[0] : ''}${html5 ? '' : '#'}${initial}/detail/43?tab=next#forecast`,
      );
      fireEvent.click(view.container.querySelector('a')!);
      await waitFor(() =>
        expect(view.container.textContent).toContain(
          '/detail/43?tab=next#forecast',
        ),
      );
      expect(window.location.href).toContain(
        physical(`${initial}/detail/43?tab=next#forecast`),
      );
      if (!testLifecycle) return;

      fireEvent.click(view.container.querySelector('button')!);
      const firstContext = initialized.mock.calls[0][0];
      const firstRouter = firstContext.application.router;
      const disposed = rstest.spyOn(firstRouter, 'dispose');
      view.rerender(<Root basename={initial} label="same mount" />);
      await waitFor(() =>
        expect(view.container.textContent).toContain('same mount'),
      );
      expect(view.container.textContent).toContain('Count 1');

      act(() => {
        pending = firstRouter.navigate('/slow');
      });
      await waitFor(() => expect(slowRequest).toBeDefined());
      window.history.pushState(
        null,
        '',
        physical(`${next}/detail/42?tab=stock#summary`),
      );
      hostLocation = `${next}/detail/42?tab=stock#summary`;
      view.rerender(<Root basename={next} label="updated" />);
      await waitFor(() =>
        expect(view.container.textContent).toContain('Count 0'),
      );
      expect(disposed).toHaveBeenCalledTimes(1);
      expect(slowRequest!.signal.aborted).toBe(true);
      const router = initialized.mock.calls[1][0].application.router;
      await act(async () => {
        releaseSlow!();
        await pending;
        await router.navigate('/redirect');
      });
      await waitFor(() =>
        expect(view.container.textContent).toContain('/detail/99'),
      );
      const notified = rstest.fn();
      window.addEventListener('popstate', notified);
      try {
        await act(async () => {
          await router.navigate('/detail/99', {
            replace: true,
            state: { marker: 'same-url' },
          });
        });
        expect(notified).toHaveBeenCalledTimes(1);
        expect(window.history.state.usr).toEqual({ marker: 'same-url' });
      } finally {
        window.removeEventListener('popstate', notified);
      }
    } finally {
      releaseSlow?.();
      await pending;
      view.unmount();
      base.remove();
    }
    expect(listeners.size).toBe(0);
  },
);

it.each([
  { target: '/outside', action: 'push' },
  { target: '/outside', action: 'back' },
  { target: '/inventory/detail/42', action: 'replace' },
] as const)(
  'cancels pending remote navigation after a Host move (%j)',
  async ({ target, action }) => {
    const initial = '/inventory/detail/42';
    window.history.replaceState(null, '', action === 'back' ? target : initial);
    const host = createBrowserRouter([{ path: '*' }]);
    if (action === 'back') await host.navigate(initial);
    const listeners = new Set<() => void>();
    routing.current = {
      navigation: {
        getLocation: () => host.state.location.pathname,
        createHref: (to: string) => to,
        subscribe: (listener: () => void) => {
          listeners.add(listener);
          const stop = host.subscribe(listener);
          return () => {
            stop();
            listeners.delete(listener);
          };
        },
        navigate: rstest.fn(),
      },
    };
    let release!: () => void;
    let signal!: AbortSignal;
    const initialized = rstest.fn();
    const Root = makeScopedRoot({
      dataRoute: '/product',
      plugins: [
        { name: 'observe', setup: api => api.onBeforeRender(initialized) },
      ],
      routes: [
        nested('root', '/', {
          component: Outlet,
          children: [
            nested('detail', 'detail/:id', { component: () => <p>Detail</p> }),
            nested('slow', 'slow', {
              loader: ({ request }: { request: Request }) =>
                new Promise(resolve => {
                  signal = request.signal;
                  release = () => resolve(null);
                }),
            }),
          ],
        }),
      ],
    });
    const view = render(<Root basename="/inventory" />);
    let pending: Promise<void> | undefined;
    try {
      await waitFor(() => expect(view.container.textContent).toBe('Detail'));
      const router = initialized.mock.calls[0][0].application.router;
      act(() => {
        pending = router.navigate('/slow');
      });
      await waitFor(() => expect(signal).toBeDefined());
      const previousKey = host.state.location.key;
      const published = new Promise<void>(resolve => {
        const stop = host.subscribe(state => {
          if (state.location.key === previousKey) return;
          release();
          stop();
          resolve();
        });
      });
      await act(async () => {
        if (action === 'back') await host.navigate(-1);
        else await host.navigate(target, { replace: action === 'replace' });
        await published;
        await pending;
      });
      expect(signal.aborted).toBe(true);
      expect(window.location.pathname).toBe(target);
    } finally {
      release?.();
      await pending;
      view.unmount();
      host.dispose();
    }
    expect(listeners.size).toBe(0);
  },
);

it('keeps initial pending loader running without Host move and deduplicates pending native POPs', async () => {
  window.history.replaceState(null, '', '/inventory');
  const listeners = new Set<() => void>();
  routing.current = {
    navigation: {
      getLocation: () => '/inventory',
      createHref: (to: string) => to,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      navigate: rstest.fn(),
    },
  };
  const initRequests: Request[] = [];
  let releaseInit!: () => void;
  const InitRoot = makeScopedRoot({
    routes: [
      nested('root', '/', {
        component: () => <p>Ready</p>,
        loader: ({ request }: { request: Request }) =>
          new Promise(resolve => {
            initRequests.push(request);
            releaseInit = () => resolve(null);
          }),
      }),
    ],
  });
  const initView = render(<InitRoot basename="/inventory" />);
  try {
    await waitFor(() => expect(initRequests).toHaveLength(1));
    expect(initRequests[0].signal.aborted).toBe(false);
    await act(async () => releaseInit());
    await waitFor(() => expect(initView.container.textContent).toBe('Ready'));
  } finally {
    releaseInit?.();
    initView.unmount();
  }

  routing.current = undefined;
  const popRequests: Request[] = [];
  const popReleases: (() => void)[] = [];
  const PopRoot = makeScopedRoot({
    routes: [
      nested('home', '/', { component: () => <p>Home</p> }),
      nested('slow', '/slow', {
        loader: ({ request }: { request: Request }) =>
          new Promise(resolve => {
            popRequests.push(request);
            popReleases.push(() => resolve(null));
          }),
      }),
      nested('outside', '*', { component: () => null }),
    ],
  });
  const popView = render(<PopRoot basename="/inventory" />);
  const pop = () =>
    window.dispatchEvent(
      new PopStateEvent('popstate', { state: window.history.state }),
    );
  try {
    await waitFor(() => expect(popView.container.textContent).toBe('Home'));
    act(() => {
      window.history.pushState({ key: 'first' }, '', '/inventory/slow');
      pop();
    });
    await waitFor(() => expect(popRequests).toHaveLength(1));
    act(pop);
    expect(popRequests).toHaveLength(1);
    act(() => {
      window.history.pushState({ key: 'second' }, '', '/inventory/slow');
      pop();
    });
    await waitFor(() => expect(popRequests).toHaveLength(2));
    expect(popRequests[0].signal.aborted).toBe(true);
    act(() => {
      window.history.pushState({ key: 'outside' }, '', '/outside');
      pop();
    });
    expect(popRequests[1].signal.aborted).toBe(true);
  } finally {
    await act(async () => {
      for (const r of popReleases) r();
    });
    popView.unmount();
  }
});

it.each([
  { withAdapter: false, strict: false },
  { withAdapter: true, strict: true },
])(
  'notifies browser Host before suspended Remote commits (%j) and discards late initial redirect on unmount',
  async ({ withAdapter, strict }) => {
    window.history.replaceState(null, '', '/inventory/start');
    const host = createBrowserRouter([{ path: '*' }]);
    routing.current = withAdapter
      ? {
          navigation: {
            getLocation: () => window.location.pathname,
            subscribe: (listener: () => void) => {
              window.addEventListener('popstate', listener);
              return () => window.removeEventListener('popstate', listener);
            },
            navigate: rstest.fn(),
          },
        }
      : undefined;
    let release!: () => void;
    const App = React.lazy(
      () =>
        new Promise<{ default: React.ComponentType<React.PropsWithChildren> }>(
          resolve => {
            release = () => resolve({ default: ({ children }) => children });
          },
        ),
    );
    const requests = rstest.fn(() => null);
    const Root = makeScopedRoot({
      App,
      routes: [
        nested('start', '/start', {
          loader: () =>
            new Response(null, {
              status: 302,
              headers: { Location: '/detail/42' },
            }),
        }),
        nested('detail', '/detail/:id', {
          loader: requests,
          component: () => <Link to="../detail/43">Detail</Link>,
        }),
      ],
    });
    const content = (
      <React.Suspense fallback={<p>Loading Remote content</p>}>
        <Root basename="/inventory" />
      </React.Suspense>
    );
    const view = render(
      strict ? <React.StrictMode>{content}</React.StrictMode> : content,
    );
    try {
      await waitFor(() =>
        expect(host.state.location.pathname).toBe('/inventory/detail/42'),
      );
      await act(async () => release());
      await waitFor(() => expect(view.container.textContent).toBe('Detail'));
      fireEvent.click(view.container.querySelector('a')!);
      await waitFor(() =>
        expect(host.state.location.pathname).toBe('/inventory/detail/43'),
      );
    } finally {
      release?.();
      view.unmount();
      host.dispose();
    }

    if (!strict) {
      window.history.replaceState(null, '', '/inventory/start');
      routing.current = undefined;
      let lateReq!: Request;
      let releaseLate!: () => void;
      const NeverApp = React.lazy(() => new Promise<never>(() => {}));
      const LateRoot = makeScopedRoot({
        App: NeverApp,
        routes: [
          nested('start', '/start', {
            loader: (args: { request: Request }) =>
              new Promise(resolve => {
                lateReq = args.request;
                releaseLate = () =>
                  resolve(
                    new Response(null, {
                      status: 302,
                      headers: { Location: '/late' },
                    }),
                  );
              }),
          }),
          nested('late', '/late', { component: () => <p>Late</p> }),
        ],
      });
      const notified = rstest.fn();
      window.addEventListener('popstate', notified);
      const lateView = render(
        <React.Suspense fallback={<p>Loading</p>}>
          <LateRoot basename="/inventory" />
        </React.Suspense>,
      );
      try {
        await waitFor(() => expect(lateReq).toBeDefined());
        lateView.unmount();
        expect(lateReq.signal.aborted).toBe(true);
        await act(async () => releaseLate());
        expect(window.location.pathname).toBe('/inventory/start');
        expect(notified).not.toHaveBeenCalled();
      } finally {
        releaseLate?.();
        lateView.unmount();
        window.removeEventListener('popstate', notified);
      }
    }
  },
);

it('sets context.application.basename in browser routerPlugin onBeforeRender before downstream plugins run', async () => {
  const runBeforeRender = async (opts: {
    pathname: string;
    serverBase?: string[];
    basename?: string;
    initialAppBasename?: string;
    memory?: boolean;
  }) => {
    window.history.replaceState(null, '', opts.pathname);
    let observed: string | undefined;
    const context: any = {
      application: {
        output: 'document',
        definition: {},
        ...(opts.initialAppBasename !== undefined
          ? { basename: opts.initialAppBasename }
          : {}),
      },
      ...(opts.memory ? { _internalMemoryRoute: { entryPath: '/' } } : {}),
    };
    const runtime = createRuntime(
      [
        routerPlugin({
          serverBase: opts.serverBase,
          basename: opts.basename,
        }),
        {
          name: 'downstream-observer',
          setup: api => {
            api.onBeforeRender(ctx => {
              observed = ctx.application?.basename;
            });
          },
        },
      ],
      {},
      context,
    );
    await runtime.hooks.onBeforeRender.call(context);
    return observed;
  };

  // Prefers longest matching segment prefix from serverBase
  expect(
    await runBeforeRender({
      pathname: '/app/v2/shop',
      serverBase: ['/app', '/app/v2'],
    }),
  ).toBe('/app/v2');
  // Does not match partial segment (/app vs /app2); falls back to router.basename
  expect(
    await runBeforeRender({
      pathname: '/app2/shop',
      serverBase: ['/app'],
      basename: '/portal',
    }),
  ).toBe('/portal');
  // Falls back to '/' when neither matches
  expect(
    await runBeforeRender({
      pathname: '/other',
      serverBase: ['/app'],
    }),
  ).toBe('/');
  // Does not overwrite pre-populated context.application.basename
  expect(
    await runBeforeRender({
      pathname: '/app/shop',
      serverBase: ['/app'],
      initialAppBasename: '/preset',
    }),
  ).toBe('/preset');
  // Leaves basename undefined for memory router
  expect(
    await runBeforeRender({
      pathname: '/app/shop',
      serverBase: ['/app'],
      memory: true,
    }),
  ).toBeUndefined();
});
