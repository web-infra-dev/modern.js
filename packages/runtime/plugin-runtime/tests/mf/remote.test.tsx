import React, { useEffect, useState } from 'react';
import { act, render, waitFor } from '@testing-library/react';
import {
  createMemoryRouter,
  MemoryRouter,
  Outlet,
  Route,
  Router,
  RouterProvider,
  Routes,
  useLocation,
} from '@modern-js/runtime-utils/router';
import { helpers, init } from '@module-federation/enhanced/runtime';
import {
  createBridgeComponent,
  ReactRemote as ActualCoreReactRemote,
  useBridgeRouter,
  type BridgeNavigation,
  type CreateReactRemoteFactoryConfig,
  type CreateReactRemoteOptions,
  type ReactRemoteProps,
} from '@module-federation/react';
import * as mfPublicExports from '../../src/mf';
import { createReactRemote } from '../../src/mf';
import { sliceRawPathnameBase } from '../../src/mf/location';
import { ReactRemote, useRemoteBasename } from '../../src/mf/remote';

const { spyProps } = rstest.hoisted(() => ({
  spyProps: {
    last: undefined as ReactRemoteProps | undefined,
    intercept: false,
    nativeCreateCalls: [] as CreateReactRemoteOptions[],
    nativeRenderCount: 0,
  },
}));

rstest.mock('@module-federation/react', () => {
  const actual = rstest.requireActual('@module-federation/react');
  const spiedCreateReactRemote = (options: CreateReactRemoteOptions) => {
    spyProps.nativeCreateCalls.push(options);
    if (spyProps.intercept) {
      return function MockNativeRemote(props: Record<string, unknown>) {
        spyProps.nativeRenderCount += 1;
        spyProps.last = { ...options, props } as ReactRemoteProps;
        return React.createElement(
          'div',
          { 'data-testid': 'native-remote' },
          String(props.label ?? ''),
        );
      };
    }
    return actual.createReactRemote(options);
  };
  const spiedReactRemote = (props: ReactRemoteProps) => {
    spyProps.last = props;
    if (spyProps.intercept) return null;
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

void ActualCoreReactRemote;

describe('Modern ReactRemote routing & provider identity', () => {
  it('uses the local splat boundary with host basename, dynamic parents, pathless and index routes', async () => {
    function Boundary() {
      return (
        <>
          <span data-testid="base">{useRemoteBasename()}</span>
          <Outlet />
        </>
      );
    }
    const host = createMemoryRouter(
      [
        {
          path: '/stores/:storeId',
          children: [
            {
              Component: Outlet,
              children: [
                {
                  path: 'inventory/*',
                  Component: Boundary,
                  children: [
                    { path: 'detail/:id', element: <p>Nested child</p> },
                  ],
                },
              ],
            },
          ],
        },
      ],
      {
        basename: '/admin',
        initialEntries: [
          '/admin/stores/100/inventory/detail/42?tab=stock#summary',
        ],
      },
    );
    const view = render(<RouterProvider router={host} />);
    expect(view.getByTestId('base').textContent).toBe(
      '/admin/stores/100/inventory',
    );
    await act(async () => {
      await host.navigate('/stores/200/inventory/detail/43');
    });
    await waitFor(() =>
      expect(view.getByTestId('base').textContent).toBe(
        '/admin/stores/200/inventory',
      ),
    );
    view.unmount();
    host.dispose();

    const index = createMemoryRouter(
      [
        {
          path: '/inventory',
          children: [
            {
              Component: Outlet,
              children: [
                {
                  index: true,
                  Component: () => <span>{useRemoteBasename()}</span>,
                },
              ],
            },
          ],
        },
      ],
      { initialEntries: ['/inventory'] },
    );
    const indexView = render(<RouterProvider router={index} />);
    expect(indexView.container.textContent).toBe('/inventory');
    indexView.unmount();
    index.dispose();
  });

  it('supports explicit browser mounts outside Modern Router (including createHref), memory cards, and custom adapters', async () => {
    const original = window.location.href;
    window.history.replaceState(
      null,
      '',
      '/inventory/product?tab=stock#summary',
    );
    let capturedNavigation: BridgeNavigation | undefined;
    let capturedBasename: string | undefined;
    function Probe() {
      const routing = useBridgeRouter();
      capturedNavigation = routing?.navigation;
      capturedBasename = routing?.routerBasename;
      return <span data-testid="probe">{routing?.routerBasename ?? 'none'}</span>;
    }
    const producer = createBridgeComponent({ rootComponent: Probe });
    const mockInstance = {
      registerPlugins: rstest.fn(),
      remoteHandler: {
        getLoadedRemoteInfo: () => ({
          id: 'probe/App',
          isModule: true,
          recovered: false,
          remoteMatchInfo: {
            expose: './App',
            remoteSnapshot: {
              modules: [{ modulePath: './App', render: 'bridge' }],
            },
          },
        }),
      },
    } as unknown as NonNullable<CreateReactRemoteOptions['instance']>;
    const loadProbe = async () => ({ default: producer });

    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(
        <ReactRemote
          remote={loadProbe}
          instance={mockInstance}
          basename="/inventory"
        />,
      );
    });
    try {
      await waitFor(() => expect(capturedNavigation).toBeDefined());
      const navigation = capturedNavigation!;
      const listener = rstest.fn();
      expect(capturedBasename).toBe('/inventory');
      expect(navigation.createHref?.('/inventory/product')).toBe(
        '/inventory/product',
      );
      expect(navigation.getLocation()).toBe(
        '/inventory/product?tab=stock#summary',
      );
      const stop = navigation.subscribe(listener);
      await navigation.navigate(
        '/inventory/product/detail/42?tab=price#chart',
      );
      expect(navigation.getLocation()).toBe(
        '/inventory/product/detail/42?tab=price#chart',
      );
      expect(listener).toHaveBeenCalledTimes(1);
      await navigation.navigate('/inventory/product/detail/43', {
        replace: true,
      });
      expect(navigation.getLocation()).toBe('/inventory/product/detail/43');
      expect(listener).toHaveBeenCalledTimes(2);
      stop();
      window.dispatchEvent(new PopStateEvent('popstate'));
      expect(listener).toHaveBeenCalledTimes(2);
      await act(async () => view.unmount());

      capturedNavigation = undefined;
      let card!: ReturnType<typeof render>;
      await act(async () => {
        card = render(<ReactRemote remote={loadProbe} instance={mockInstance} />);
      });
      await waitFor(() => expect(card.getByTestId('probe').textContent).toBe('/'));
      expect(capturedNavigation).toBeUndefined();
      await act(async () => card.unmount());

      const customNav = {
        getLocation: () => '/inventory/product',
        subscribe: () => () => {},
        navigate: rstest.fn(),
      };
      capturedNavigation = undefined;
      let custom!: ReturnType<typeof render>;
      await act(async () => {
        custom = render(
          <ReactRemote
            remote={loadProbe}
            instance={mockInstance}
            basename="/inventory"
            navigation={customNav}
          />,
        );
      });
      await waitFor(() => expect(capturedNavigation).toBe(customNav));
      await act(async () => custom.unmount());
    } finally {
      window.history.replaceState(null, '', original);
    }
  });

  it.each([false, true])(
    'preserves props and adapter updates without remounting, and replaces provider when basename changes (Modern Router: %s)',
    async withRouter => {
      function App({ label }: { label: string }) {
        const routing = useBridgeRouter();
        const [count, setCount] = useState(0);
        useEffect(
          () => routing?.navigation?.subscribe(() => {}),
          [routing?.navigation],
        );
        return (
          <>
            <button
              data-testid="counter"
              onClick={() => setCount(value => value + 1)}
            >
              {label}: {count}
            </button>
            <p data-testid="location">
              {routing?.navigation?.getLocation() || 'memory'}
            </p>
          </>
        );
      }
      const producer = createBridgeComponent({ rootComponent: App });
      const destroyed = rstest.fn();
      const factory = rstest.fn(() => {
        const provider = producer();
        return {
          ...provider,
          destroy: (info: Parameters<typeof provider.destroy>[0]) => {
            destroyed();
            provider.destroy(info);
          },
        };
      });
      const loadRemote = rstest.fn(async () => ({ default: factory }));
      const instance = {
        registerPlugins: rstest.fn(),
        remoteHandler: {
          getLoadedRemoteInfo: () => ({
            id: 'shop/App',
            isModule: true,
            recovered: false,
            remoteMatchInfo: {
              expose: './App',
              remoteSnapshot: {
                modules: [{ modulePath: './App', render: 'bridge' }],
              },
            },
          }),
        },
      } as unknown as NonNullable<CreateReactRemoteOptions['instance']>;
      const listeners = new Set<() => void>();
      const custom: BridgeNavigation = {
        getLocation: () => '/custom',
        subscribe: listener => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        navigate: rstest.fn(),
      };
      const original = window.location.href;
      window.history.replaceState(null, '', '/inventory/detail/42');
      const element = (
        routing: Pick<
          CreateReactRemoteOptions,
          'basename' | 'memoryRoute' | 'navigation'
        >,
        label = 'first',
      ) => {
        const remote = (
          <ReactRemote
            remote={loadRemote}
            instance={instance}
            {...routing}
            props={{ label }}
          />
        );
        return withRouter ? (
          <MemoryRouter initialEntries={['/inventory/detail/42']}>
            {remote}
          </MemoryRouter>
        ) : (
          remote
        );
      };
      let view!: ReturnType<typeof render>;
      await act(async () => {
        view = render(element({ basename: '/inventory' }));
      });
      try {
        await waitFor(() =>
          expect(view.getByTestId('counter').textContent).toBe('first: 0'),
        );
        act(() => view.getByTestId('counter').click());
        expect(view.getByTestId('location').textContent).toBe(
          '/inventory/detail/42',
        );

        view.rerender(
          element({ basename: '/inventory', navigation: custom }, 'custom'),
        );
        await waitFor(() => {
          expect(view.getByTestId('counter').textContent).toBe('custom: 1');
          expect(view.getByTestId('location').textContent).toBe('/custom');
          expect(listeners.size).toBe(1);
        });

        view.rerender(
          element(
            { basename: '/inventory', memoryRoute: { entryPath: '/' } },
            'memory',
          ),
        );
        await waitFor(() =>
          expect(view.getByTestId('counter').textContent).toBe('memory: 1'),
        );
        expect(view.getByTestId('location').textContent).toBe('memory');

        view.rerender(element({ basename: '/inventory/' }, 'normalized'));
        await waitFor(() =>
          expect(view.getByTestId('counter').textContent).toBe('normalized: 1'),
        );
        expect(factory).toHaveBeenCalledTimes(1);
        expect(loadRemote).toHaveBeenCalledTimes(1);
        expect(destroyed).not.toHaveBeenCalled();

        view.rerender(
          element({ basename: '/inventory', navigation: custom }, 'old mount'),
        );
        await waitFor(() => expect(listeners.size).toBe(1));
        view.rerender(element({ basename: '/warehouse' }, 'new mount'));
        await waitFor(() => {
          expect(view.getByTestId('counter').textContent).toBe('new mount: 0');
          expect(listeners.size).toBe(0);
        });
        expect(factory).toHaveBeenCalledTimes(2);
        expect(destroyed).toHaveBeenCalledTimes(1);
      } finally {
        await act(async () => {
          view.unmount();
        });
        window.history.replaceState(null, '', original);
      }
      expect(listeners.size).toBe(0);
      expect(destroyed).toHaveBeenCalledTimes(2);
    },
  );

  it('exports only createReactRemote as a public runtime value from @modern-js/runtime/mf', () => {
    expect(Object.keys(mfPublicExports)).toEqual(['createReactRemote']);
    expect(typeof mfPublicExports.createReactRemote).toBe('function');
  });

  it('auto-injects active MF instance, route basename, and BridgeNavigation by default for Bridge remotes', async () => {
    spyProps.intercept = false;
    spyProps.last = undefined;
    spyProps.nativeCreateCalls.length = 0;
    const activeInstance = init({ name: 'auto_inject_host', remotes: [] });
    let capturedBasename: string | undefined;
    let capturedNav: BridgeNavigation | undefined;
    let capturedLabel: string | undefined;
    const producer = createBridgeComponent({
      rootComponent: ({ label }: { label: string }) => {
        const routing = useBridgeRouter();
        capturedBasename = routing?.routerBasename;
        capturedNav = routing?.navigation;
        capturedLabel = label;
        return <span data-testid="auto-bridge">{label}</span>;
      },
    });
    const loadRemote = async () =>
      Object.defineProperty({ default: producer }, Symbol.for('mf_module_id'), {
        value: 'auto/App',
      });
    (activeInstance.remoteHandler as any).getLoadedRemoteInfo = () => ({
      id: 'auto/App',
      isModule: true,
      recovered: false,
      remoteMatchInfo: {
        expose: './App',
        remoteSnapshot: {
          modules: [{ modulePath: './App', render: 'bridge' }],
        },
      },
    });

    const Remote = createReactRemote<{ label: string }>({
      remote: loadRemote,
    });
    const host = createMemoryRouter(
      [
        {
          path: '/stores/:storeId/inventory/*',
          Component: () => <Remote label="auto" />,
        },
      ],
      {
        basename: '/admin',
        initialEntries: ['/admin/stores/100/inventory/detail/42'],
      },
    );
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<RouterProvider router={host} />);
    });
    try {
      await waitFor(() =>
        expect(view.getByTestId('auto-bridge').textContent).toBe('auto'),
      );
      expect(spyProps.nativeCreateCalls).toHaveLength(0);
      expect(spyProps.last?.instance).toBe(activeInstance);
      expect(capturedBasename).toBe('/admin/stores/100/inventory');
      expect(capturedNav).toBeDefined();
      expect(capturedNav?.getLocation()).toBe(
        '/admin/stores/100/inventory/detail/42',
      );
      expect(capturedLabel).toBe('auto');
    } finally {
      await act(async () => view.unmount());
      host.dispose();
      helpers.global.resetFederationGlobalInfo();
    }
  });

  it('bypasses Modern context/router/instance wrappers completely when autoInject is false', async () => {
    spyProps.intercept = true;
    spyProps.last = undefined;
    spyProps.nativeCreateCalls.length = 0;
    spyProps.nativeRenderCount = 0;
    init({ name: 'native_escape_host', remotes: [] });

    const remoteLoader = () => null;
    const NativeRemote = createReactRemote<{ label: string }>({
      remote: remoteLoader,
      autoInject: false,
    });
    const AllFalseRemote = createReactRemote<{ label: string }>({
      remote: remoteLoader,
      autoInject: { instance: false, router: false, ssr: false },
    });

    expect(spyProps.nativeCreateCalls).toHaveLength(2);
    expect(spyProps.nativeCreateCalls[0]).toEqual({ remote: remoteLoader });
    expect('autoInject' in spyProps.nativeCreateCalls[0]).toBe(false);
    expect(spyProps.nativeCreateCalls[1]).toEqual({ remote: remoteLoader });

    const StaticShell = React.memo(function StaticShell() {
      return <NativeRemote label="native" />;
    });
    const host = createMemoryRouter(
      [
        {
          path: '/',
          Component: () => (
            <>
              <StaticShell />
              <Outlet />
            </>
          ),
          children: [
            { path: 'stores/:storeId/inventory/*', element: <span>page</span> },
          ],
        },
      ],
      {
        basename: '/admin',
        initialEntries: ['/admin/stores/100/inventory/a'],
      },
    );
    const view = render(<RouterProvider router={host} />);
    try {
      expect(spyProps.nativeRenderCount).toBe(1);
      expect(spyProps.last?.instance).toBeUndefined();
      expect(spyProps.last?.basename).toBeUndefined();
      expect(spyProps.last?.navigation).toBeUndefined();
      expect(view.getByTestId('native-remote').textContent).toBe('native');

      // Navigating the Modern Router must NOT re-render the native remote
      // because autoInject: false does not subscribe to Modern Router context.
      await act(async () => {
        await host.navigate('/stores/200/inventory/b');
      });
      expect(spyProps.nativeRenderCount).toBe(1);

      const allFalseView = render(<AllFalseRemote label="all-false" />);
      expect(spyProps.last?.instance).toBeUndefined();
      expect(spyProps.last?.basename).toBeUndefined();
      allFalseView.unmount();
    } finally {
      spyProps.intercept = false;
      view.unmount();
      host.dispose();
      helpers.global.resetFederationGlobalInfo();
    }
  });

  it('supports granular autoInject dimensions and always prioritizes explicit user options', async () => {
    spyProps.intercept = false;
    spyProps.last = undefined;
    spyProps.nativeCreateCalls.length = 0;
    const activeInstance = init({ name: 'override_host', remotes: [] });
    let capturedBasename: string | undefined;
    let capturedNav: BridgeNavigation | undefined;
    const producer = createBridgeComponent({
      rootComponent: () => {
        const routing = useBridgeRouter();
        capturedBasename = routing?.routerBasename;
        capturedNav = routing?.navigation;
        return <span data-testid="granular-bridge">ok</span>;
      },
    });
    const attachBridgeMatch = (inst: any) => {
      inst.remoteHandler = {
        ...(inst.remoteHandler || {}),
        getLoadedRemoteInfo: () => ({
          id: 'granular/App',
          isModule: true,
          recovered: false,
          remoteMatchInfo: {
            expose: './App',
            remoteSnapshot: {
              modules: [{ modulePath: './App', render: 'bridge' }],
            },
          },
        }),
      };
    };
    attachBridgeMatch(activeInstance);
    const loadRemote = async () => ({ default: producer });
    const explicitInstance = {
      name: 'explicit-instance',
      registerPlugins: rstest.fn(),
    } as unknown as NonNullable<CreateReactRemoteOptions['instance']>;
    attachBridgeMatch(explicitInstance);
    const explicitNav: BridgeNavigation = {
      getLocation: () => '/explicit-location',
      subscribe: () => () => {},
      navigate: rstest.fn(),
    };

    const NoRouterRemote = createReactRemote({
      remote: loadRemote,
      autoInject: { router: false },
    });
    const NoInstanceRemote = createReactRemote({
      remote: loadRemote,
      autoInject: { instance: false },
    });
    const ExplicitOverrideRemote = createReactRemote({
      remote: loadRemote,
      instance: explicitInstance,
      basename: '/custom-base/',
      navigation: explicitNav,
      ssr: false,
    });
    const ExplicitNullInstanceRemote = createReactRemote({
      remote: () => null,
      instance: null,
      memoryRoute: { entryPath: '/card' },
    });

    const renderInRouter = async (element: React.ReactElement) => {
      const host = createMemoryRouter(
        [
          {
            path: '/stores/:storeId/inventory/*',
            Component: () => element,
          },
        ],
        {
          basename: '/admin',
          initialEntries: ['/admin/stores/100/inventory/detail'],
        },
      );
      let view!: ReturnType<typeof render>;
      await act(async () => {
        view = render(<RouterProvider router={host} />);
      });
      return async () => {
        await act(async () => view.unmount());
        host.dispose();
      };
    };

    let cleanup = await renderInRouter(<NoRouterRemote />);
    try {
      await waitFor(() => expect(capturedBasename).toBe('/'));
      expect(spyProps.last?.instance).toBe(activeInstance);
      expect(capturedNav).toBeUndefined();
      await cleanup();

      capturedBasename = undefined;
      capturedNav = undefined;
      cleanup = await renderInRouter(<NoInstanceRemote />);
      await waitFor(() =>
        expect(capturedBasename).toBe('/admin/stores/100/inventory'),
      );
      expect(spyProps.last?.instance).toBeUndefined();
      expect(capturedNav).toBeDefined();
      await cleanup();

      capturedBasename = undefined;
      capturedNav = undefined;
      cleanup = await renderInRouter(<ExplicitOverrideRemote />);
      await waitFor(() => expect(capturedBasename).toBe('/custom-base'));
      expect(spyProps.last?.instance).toBe(explicitInstance);
      expect(capturedNav).toBe(explicitNav);
      expect(spyProps.last?.noSSR).toBe(true);
      expect('ssr' in (spyProps.last as Record<string, unknown>)).toBe(false);
      expect('autoInject' in (spyProps.last as Record<string, unknown>)).toBe(
        false,
      );
      await cleanup();

      spyProps.intercept = true;
      cleanup = await renderInRouter(<ExplicitNullInstanceRemote />);
      expect(spyProps.last?.instance).toBeNull();
      expect(spyProps.last?.basename).toBeUndefined();
      expect(spyProps.last?.navigation).toBeUndefined();
      expect(spyProps.last?.memoryRoute).toEqual({ entryPath: '/card' });
    } finally {
      spyProps.intercept = false;
      await cleanup();
      helpers.global.resetFederationGlobalInfo();
    }
  });

  it('keeps plain remote React components at zero router subscriptions and preserves state when outer Modern route basename changes', async () => {
    const subscribeSpy = rstest.fn(() => () => {});
    let mountCount = 0;
    function PlainCounter({ title }: { title: string }) {
      const [count, setCount] = useState(0);
      useEffect(() => {
        mountCount += 1;
      }, []);
      return (
        <button
          data-testid="plain-modern-counter"
          onClick={() => setCount(v => v + 1)}
        >
          {title}:{count}
        </button>
      );
    }

    const mockInstance = {
      registerPlugins: rstest.fn(),
      remoteHandler: {
        getLoadedRemoteInfo: () => ({
          id: 'plain/Counter',
          isModule: true,
          recovered: false,
          remoteMatchInfo: {
            expose: './Counter',
            remoteSnapshot: {
              modules: [{ modulePath: './Counter', render: 'component' }],
            },
          },
        }),
      },
    } as unknown as NonNullable<CreateReactRemoteOptions['instance']>;

    const PlainRemote = createReactRemote<{ title: string }>({
      remote: async () => ({ default: PlainCounter }),
      instance: mockInstance,
      router: {
        location: { pathname: '/admin/stores/100/inventory/a', search: '', hash: '' },
        navigate: rstest.fn(),
        subscribe: subscribeSpy,
      },
    });

    const host = createMemoryRouter(
      [
        {
          path: '/stores/:storeId/inventory/*',
          Component: () => <PlainRemote title="plain" />,
        },
      ],
      {
        basename: '/admin',
        initialEntries: ['/admin/stores/100/inventory/a'],
      },
    );
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<RouterProvider router={host} />);
    });
    try {
      const btn = await view.findByTestId('plain-modern-counter');
      expect(btn.textContent).toBe('plain:0');
      act(() => btn.click());
      expect(btn.textContent).toBe('plain:1');
      expect(mountCount).toBe(1);
      expect(subscribeSpy).not.toHaveBeenCalled();

      // Navigate across dynamic :storeId changing inferred mount basename
      await act(async () => {
        await host.navigate('/stores/200/inventory/b');
      });
      expect(view.getByTestId('plain-modern-counter').textContent).toBe(
        'plain:1',
      );
      expect(mountCount).toBe(1);
      expect(subscribeSpy).not.toHaveBeenCalled();
    } finally {
      await act(async () => view.unmount());
      host.dispose();
    }
  });

  it('keeps plain remote components unremounted without explicit instance prop when host router navigates', async () => {
    helpers.global.resetFederationGlobalInfo();
    const activeInstance = init({ name: 'plain_auto_host', remotes: [] });
    (activeInstance as any).remoteHandler = {
      ...((activeInstance as any).remoteHandler || {}),
      getLoadedRemoteInfo: () => ({
        id: 'plain/Badge',
        isModule: true,
        recovered: false,
        remoteMatchInfo: {
          expose: './Badge',
          remoteSnapshot: {
            modules: [{ modulePath: './Badge', render: 'component' }],
          },
        },
      }),
    };
    const subscribeSpy = rstest.fn(() => () => {});
    let mountCount = 0;
    function PlainBadge({ label }: { label: string }) {
      const [count, setCount] = React.useState(0);
      React.useEffect(() => {
        mountCount += 1;
      }, []);
      return (
        <button
          data-testid="plain-no-inst-counter"
          onClick={() => setCount(c => c + 1)}
        >
          {label}:{count}
        </button>
      );
    }

    const PlainRemote = createReactRemote<{ label: string }>({
      remote: async () => ({ default: PlainBadge }),
      router: {
        location: { pathname: '/admin/stores/100/inventory/a', search: '', hash: '' },
        navigate: rstest.fn(),
        subscribe: subscribeSpy,
      },
    });

    const host = createMemoryRouter(
      [
        {
          path: '/stores/:storeId/inventory/*',
          Component: () => <PlainRemote label="auto" />,
        },
      ],
      {
        basename: '/admin',
        initialEntries: ['/admin/stores/100/inventory/a'],
      },
    );
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<RouterProvider router={host} />);
    });
    try {
      const btn = await view.findByTestId('plain-no-inst-counter');
      expect(btn.textContent).toBe('auto:0');
      act(() => btn.click());
      expect(btn.textContent).toBe('auto:1');
      expect(mountCount).toBe(1);
      expect(subscribeSpy).not.toHaveBeenCalled();

      await act(async () => {
        await host.navigate('/stores/200/inventory/b');
      });
      expect(view.getByTestId('plain-no-inst-counter').textContent).toBe(
        'auto:1',
      );
      expect(mountCount).toBe(1);
      expect(subscribeSpy).not.toHaveBeenCalled();
    } finally {
      await act(async () => view.unmount());
      host.dispose();
      helpers.global.resetFederationGlobalInfo();
    }
  });

  it('slices %2F encoded slash pathname bases accurately without swallowing trailing segments', () => {
    expect(sliceRawPathnameBase('/shop/a%2Fb/details', '/shop/a/b')).toBe(
      '/shop/a%2Fb',
    );
    expect(sliceRawPathnameBase('/shop/a%2Fb/details', '/shop/a%2Fb')).toBe(
      '/shop/a%2Fb',
    );
    expect(sliceRawPathnameBase('/shop/a%2Fb/details', '/shop/a%252Fb')).toBe(
      '/shop/a%2Fb',
    );
    expect(sliceRawPathnameBase('/shop/%2F/details', '/shop//')).toBe(
      '/shop/%2F',
    );
    expect(sliceRawPathnameBase('/shop/%2F/details', '/shop/%2F')).toBe(
      '/shop/%2F',
    );

    const encodedHost = createMemoryRouter(
      [
        {
          path: '/shop/:store/*',
          Component: () => <span data-testid="enc-base">{useRemoteBasename()}</span>,
        },
      ],
      { initialEntries: ['/shop/a%2Fb/details'] },
    );
    const encView = render(<RouterProvider router={encodedHost} />);
    expect(encView.getByTestId('enc-base').textContent).toBe('/shop/a%2Fb');
    encView.unmount();
    encodedHost.dispose();

    const slashHost = createMemoryRouter(
      [
        {
          path: '/shop/:store/*',
          Component: () => <span data-testid="slash-base">{useRemoteBasename()}</span>,
        },
      ],
      { initialEntries: ['/shop/%2F/details'] },
    );
    const slashView = render(<RouterProvider router={slashHost} />);
    expect(slashView.getByTestId('slash-base').textContent).toBe('/shop/%2F');
    slashView.unmount();
    slashHost.dispose();
  });

  it('forwards navigation state and go(delta) for both Data Router and non-Data Router Modern host branches', async () => {
    spyProps.intercept = false;
    helpers.global.resetFederationGlobalInfo();
    const activeInstance = init({ name: 'state_go_host', remotes: [] });
    (activeInstance as any).remoteHandler = {
      ...((activeInstance as any).remoteHandler || {}),
      getLoadedRemoteInfo: () => ({
        id: 'shop/StateRemote',
        isModule: true,
        recovered: false,
        remoteMatchInfo: {
          expose: './App',
          remoteSnapshot: {
            modules: [{ modulePath: './App', render: 'bridge' }],
          },
        },
      }),
    };

    // 1. Data Router branch (createMemoryRouter + RouterProvider with host basename)
    let drNav: BridgeNavigation | undefined;
    const DrProbe = () => {
      drNav = useBridgeRouter()?.navigation;
      return <span data-testid="modern-dr-probe">dr</span>;
    };
    const drProducer = createBridgeComponent({ rootComponent: DrProbe });
    const DrRemote = createReactRemote({
      remote: async () => ({ default: drProducer }),
    });
    const hostDataRouter = createMemoryRouter(
      [
        {
          path: '/shop/*',
          Component: () => <DrRemote />,
        },
      ],
      {
        basename: '/admin',
        initialEntries: ['/admin/shop/start'],
      },
    );
    let drView!: ReturnType<typeof render>;
    await act(async () => {
      drView = render(<RouterProvider router={hostDataRouter} />);
    });
    try {
      await waitFor(() => expect(drNav).toBeDefined());
      expect(typeof drNav?.go).toBe('function');
      expect(typeof drNav?.getSnapshot).toBe('function');
      expect(drNav!.getSnapshot!()).toEqual({
        url: '/admin/shop/start',
        state: null,
        key: hostDataRouter.state.location.key,
      });

      await act(async () => {
        await drNav!.navigate('/admin/shop/detail', {
          state: { from: 'modern-dr-push' },
        });
      });
      expect(hostDataRouter.state.location.pathname).toBe('/admin/shop/detail');
      expect(hostDataRouter.state.location.state).toEqual({
        from: 'modern-dr-push',
      });
      expect(drNav!.getSnapshot!()).toEqual({
        url: '/admin/shop/detail',
        state: { from: 'modern-dr-push' },
        key: hostDataRouter.state.location.key,
      });

      await act(async () => {
        await drNav!.navigate('/admin/shop/detail', {
          replace: true,
          state: { idx: 17, from: 'modern-dr-replace' },
        });
      });
      expect(hostDataRouter.state.location.pathname).toBe('/admin/shop/detail');
      expect(hostDataRouter.state.location.state).toEqual({
        idx: 17,
        from: 'modern-dr-replace',
      });
      expect(drNav!.getSnapshot!()).toEqual({
        url: '/admin/shop/detail',
        state: { idx: 17, from: 'modern-dr-replace' },
        key: hostDataRouter.state.location.key,
      });

      await act(async () => {
        await drNav!.go!(-1);
      });
      expect(hostDataRouter.state.location.pathname).toBe('/admin/shop/start');
      expect(drNav!.getSnapshot!()).toEqual({
        url: '/admin/shop/start',
        state: null,
        key: hostDataRouter.state.location.key,
      });
    } finally {
      await act(async () => drView.unmount());
      hostDataRouter.dispose();
    }

    // 2. Non-Data Router branch (<MemoryRouter> via UNSAFE_NavigationContext navigator)
    let nonDrNav: BridgeNavigation | undefined;
    let latestMemLoc: { pathname: string; state: unknown; key?: string } = {
      pathname: '',
      state: null,
    };
    const NonDrProbe = () => {
      nonDrNav = useBridgeRouter()?.navigation;
      return <span data-testid="modern-nondr-probe">nondr</span>;
    };
    const nonDrProducer = createBridgeComponent({ rootComponent: NonDrProbe });
    const NonDrRemote = createReactRemote({
      remote: async () => ({ default: nonDrProducer }),
    });
    function MemoryHostRoute() {
      const loc = useLocation();
      latestMemLoc = {
        pathname: loc.pathname,
        state: loc.state,
        key: loc.key,
      };
      return <NonDrRemote />;
    }

    let memView!: ReturnType<typeof render>;
    await act(async () => {
      memView = render(
        <MemoryRouter
          basename="/admin"
          initialEntries={[
            { pathname: '/admin/shop/start', state: { init: true } },
          ]}
        >
          <Routes>
            <Route path="/shop/*" element={<MemoryHostRoute />} />
          </Routes>
        </MemoryRouter>,
      );
    });
    try {
      await waitFor(() => expect(nonDrNav).toBeDefined());
      expect(typeof nonDrNav?.go).toBe('function');
      expect(typeof nonDrNav?.getSnapshot).toBe('function');
      expect(nonDrNav!.getSnapshot!()).toEqual({
        url: '/admin/shop/start',
        state: { init: true },
        key: latestMemLoc.key,
      });

      // Synchronous read immediately after push (before React commits re-render)
      // AND committed read after React updates useLocation()
      let syncPushSnap: ReturnType<NonNullable<BridgeNavigation['getSnapshot']>> | undefined;
      await act(async () => {
        await nonDrNav!.navigate('/admin/shop/detail', {
          state: { from: 'modern-mem-push' },
        });
        syncPushSnap = nonDrNav!.getSnapshot!();
      });
      expect(syncPushSnap?.url).toBe('/admin/shop/detail');
      expect(syncPushSnap?.state).toEqual({ from: 'modern-mem-push' });
      expect(typeof syncPushSnap?.key).toBe('string');
      expect(syncPushSnap?.key).toBeTruthy();
      await waitFor(() => {
        expect(latestMemLoc.pathname).toBe('/shop/detail');
        expect(latestMemLoc.state).toEqual({ from: 'modern-mem-push' });
        expect(syncPushSnap?.key).toBe(latestMemLoc.key);
        expect(nonDrNav!.getSnapshot!()).toEqual({
          url: '/admin/shop/detail',
          state: { from: 'modern-mem-push' },
          key: latestMemLoc.key,
        });
      });

      let syncReplaceSnap:
        | ReturnType<NonNullable<BridgeNavigation['getSnapshot']>>
        | undefined;
      await act(async () => {
        await nonDrNav!.navigate('/admin/shop/detail', {
          replace: true,
          state: { idx: 17, from: 'modern-mem-replace' },
        });
        syncReplaceSnap = nonDrNav!.getSnapshot!();
      });
      expect(syncReplaceSnap?.url).toBe('/admin/shop/detail');
      expect(syncReplaceSnap?.state).toEqual({
        idx: 17,
        from: 'modern-mem-replace',
      });
      expect(typeof syncReplaceSnap?.key).toBe('string');
      expect(syncReplaceSnap?.key).toBeTruthy();
      await waitFor(() => {
        expect(latestMemLoc.pathname).toBe('/shop/detail');
        expect(latestMemLoc.state).toEqual({
          idx: 17,
          from: 'modern-mem-replace',
        });
        expect(syncReplaceSnap?.key).toBe(latestMemLoc.key);
        expect(nonDrNav!.getSnapshot!()).toEqual({
          url: '/admin/shop/detail',
          state: { idx: 17, from: 'modern-mem-replace' },
          key: latestMemLoc.key,
        });
      });

      await act(async () => {
        await nonDrNav!.go!(-1);
      });
      await waitFor(() => {
        expect(latestMemLoc.pathname).toBe('/shop/start');
        expect(nonDrNav!.getSnapshot!()).toEqual({
          url: '/admin/shop/start',
          state: { init: true },
          key: latestMemLoc.key,
        });
      });
    } finally {
      await act(async () => memView.unmount());
      helpers.global.resetFederationGlobalInfo();
    }
  });

  it('preserves repeated basename segments (/admin/admin/item) and real pre-commit navigator.location.key without fabricating keys', async () => {
    spyProps.intercept = false;
    helpers.global.resetFederationGlobalInfo();
    const activeInstance = init({ name: 'repeated_base_host', remotes: [] });
    (activeInstance as any).remoteHandler = {
      ...((activeInstance as any).remoteHandler || {}),
      getLoadedRemoteInfo: () => ({
        id: 'admin/RemoteApp',
        isModule: true,
        recovered: false,
        remoteMatchInfo: {
          expose: './App',
          remoteSnapshot: {
            modules: [{ modulePath: './App', render: 'bridge' }],
          },
        },
      }),
    };

    // 1. Non-Data Router (<MemoryRouter basename="/admin">): PUSH to /admin/admin/item
    let memNav: BridgeNavigation | undefined;
    let latestMemLoc: { pathname: string; state: unknown; key?: string } = {
      pathname: '',
      state: null,
    };
    const MemProbe = () => {
      memNav = useBridgeRouter()?.navigation;
      return <span data-testid="repeated-mem-probe">mem</span>;
    };
    const memProducer = createBridgeComponent({ rootComponent: MemProbe });
    const MemRemote = createReactRemote({
      remote: async () => ({ default: memProducer }),
    });
    function MemAdminRoute() {
      const loc = useLocation();
      latestMemLoc = { pathname: loc.pathname, state: loc.state, key: loc.key };
      return <MemRemote />;
    }

    let memView!: ReturnType<typeof render>;
    await act(async () => {
      memView = render(
        <MemoryRouter
          basename="/admin"
          initialEntries={['/admin/admin/start']}
        >
          <Routes>
            <Route path="/admin/*" element={<MemAdminRoute />} />
          </Routes>
        </MemoryRouter>,
      );
    });
    try {
      await waitFor(() => expect(memNav).toBeDefined());
      expect(latestMemLoc.pathname).toBe('/admin/start');
      expect(memNav!.getSnapshot!()).toEqual({
        url: '/admin/admin/start',
        state: null,
        key: latestMemLoc.key,
      });

      let preCommitPushSnap:
        | ReturnType<NonNullable<BridgeNavigation['getSnapshot']>>
        | undefined;
      await act(async () => {
        await memNav!.navigate('/admin/admin/item', {
          state: { step: 'repeated-push' },
        });
        preCommitPushSnap = memNav!.getSnapshot!();
      });
      expect(preCommitPushSnap?.url).toBe('/admin/admin/item');
      expect(preCommitPushSnap?.state).toEqual({ step: 'repeated-push' });
      expect(typeof preCommitPushSnap?.key).toBe('string');
      expect(preCommitPushSnap?.key).toBeTruthy();

      await waitFor(() => {
        expect(latestMemLoc.pathname).toBe('/admin/item');
        expect(preCommitPushSnap?.key).toBe(latestMemLoc.key);
        expect(memNav!.getSnapshot!()).toEqual({
          url: '/admin/admin/item',
          state: { step: 'repeated-push' },
          key: latestMemLoc.key,
        });
      });
    } finally {
      await act(async () => memView.unmount());
    }

    // 1b. Non-Data Router without basename (<MemoryRouter>): pre-commit key equals post-commit key
    memNav = undefined;
    latestMemLoc = { pathname: '', state: null };
    let noBaseMemView!: ReturnType<typeof render>;
    await act(async () => {
      noBaseMemView = render(
        <MemoryRouter initialEntries={['/admin/start']}>
          <Routes>
            <Route path="/admin/*" element={<MemAdminRoute />} />
          </Routes>
        </MemoryRouter>,
      );
    });
    try {
      await waitFor(() => expect(memNav).toBeDefined());
      let preCommitNoBaseSnap:
        | ReturnType<NonNullable<BridgeNavigation['getSnapshot']>>
        | undefined;
      await act(async () => {
        await memNav!.navigate('/admin/next', {
          replace: true,
          state: { step: 'nobase-replace' },
        });
        preCommitNoBaseSnap = memNav!.getSnapshot!();
      });
      expect(preCommitNoBaseSnap?.url).toBe('/admin/next');
      expect(preCommitNoBaseSnap?.state).toEqual({ step: 'nobase-replace' });
      expect(typeof preCommitNoBaseSnap?.key).toBe('string');
      expect(preCommitNoBaseSnap?.key).toBeTruthy();
      await waitFor(() => {
        expect(latestMemLoc.pathname).toBe('/admin/next');
        expect(preCommitNoBaseSnap?.key).toBe(latestMemLoc.key);
        expect(memNav!.getSnapshot!()).toEqual({
          url: '/admin/next',
          state: { step: 'nobase-replace' },
          key: latestMemLoc.key,
        });
      });
    } finally {
      await act(async () => noBaseMemView.unmount());
    }

    // 2. Data Router (createMemoryRouter with basename="/admin") at /admin/admin/item
    let drNav: BridgeNavigation | undefined;
    const DrProbe = () => {
      drNav = useBridgeRouter()?.navigation;
      return <span data-testid="repeated-dr-probe">dr</span>;
    };
    const drProducer = createBridgeComponent({ rootComponent: DrProbe });
    const DrRemote = createReactRemote({
      remote: async () => ({ default: drProducer }),
    });
    const hostDataRouter = createMemoryRouter(
      [{ path: '/admin/*', Component: () => <DrRemote /> }],
      {
        basename: '/admin',
        initialEntries: [
          { pathname: '/admin/admin/item', state: { step: 'dr-init' } },
        ],
      },
    );
    let drView!: ReturnType<typeof render>;
    await act(async () => {
      drView = render(<RouterProvider router={hostDataRouter} />);
    });
    try {
      await waitFor(() => expect(drNav).toBeDefined());
      expect(drNav!.getSnapshot!()).toEqual({
        url: '/admin/admin/item',
        state: { step: 'dr-init' },
        key: hostDataRouter.state.location.key,
      });
      await act(async () => {
        await drNav!.navigate('/admin/admin/next', {
          state: { step: 'dr-next' },
        });
      });
      expect(hostDataRouter.state.location.pathname).toBe('/admin/admin/next');
      expect(drNav!.getSnapshot!()).toEqual({
        url: '/admin/admin/next',
        state: { step: 'dr-next' },
        key: hostDataRouter.state.location.key,
      });
    } finally {
      await act(async () => drView.unmount());
      hostDataRouter.dispose();
    }

    // 3. Custom navigator without navigator.location does NOT fabricate a pre-commit key
    let customNav: BridgeNavigation | undefined;
    const CustomProbe = () => {
      customNav = useBridgeRouter()?.navigation;
      return <span data-testid="custom-nav-probe">custom</span>;
    };
    const customProducer = createBridgeComponent({
      rootComponent: CustomProbe,
    });
    const CustomRemote = createReactRemote({
      remote: async () => ({ default: customProducer }),
    });
    const pushSpy = rstest.fn();
    const replaceSpy = rstest.fn();
    const customNavigator = {
      createHref: (to: unknown) =>
        typeof to === 'string'
          ? to
          : `${(to as { pathname?: string }).pathname || '/'}`,
      push: pushSpy,
      replace: replaceSpy,
      go: rstest.fn(),
    };
    let customView!: ReturnType<typeof render>;
    await act(async () => {
      customView = render(
        <Router
          basename="/admin"
          location={{
            pathname: '/admin/admin/start',
            search: '',
            hash: '',
            state: null,
            key: 'init-key',
          }}
          navigator={customNavigator}
        >
          <Routes>
            <Route path="/admin/*" element={<CustomRemote />} />
          </Routes>
        </Router>,
      );
    });
    try {
      await waitFor(() => expect(customNav).toBeDefined());
      expect(customNav!.getSnapshot!()).toEqual({
        url: '/admin/admin/start',
        state: null,
        key: 'init-key',
      });
      let preCommitCustomSnap:
        | ReturnType<NonNullable<BridgeNavigation['getSnapshot']>>
        | undefined;
      await act(async () => {
        await customNav!.navigate('/admin/admin/item', {
          state: { from: 'custom-nav' },
        });
        preCommitCustomSnap = customNav!.getSnapshot!();
      });
      expect(pushSpy).toHaveBeenCalledWith('/admin/admin/item', {
        from: 'custom-nav',
      });
      expect(preCommitCustomSnap).toEqual({
        url: '/admin/admin/item',
        state: { from: 'custom-nav' },
      });
      expect('key' in (preCommitCustomSnap ?? {})).toBe(false);
    } finally {
      await act(async () => customView.unmount());
      helpers.global.resetFederationGlobalInfo();
    }
  });
});
