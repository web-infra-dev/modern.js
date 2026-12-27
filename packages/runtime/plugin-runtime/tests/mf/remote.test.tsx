import React, { useEffect, useState } from 'react';
import { act, render, waitFor } from '@testing-library/react';
import {
  createMemoryRouter,
  MemoryRouter,
  Outlet,
  RouterProvider,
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
    spyProps.intercept = true;
    const original = window.location.href;
    window.history.replaceState(
      null,
      '',
      '/inventory/product?tab=stock#summary',
    );
    const view = render(
      <ReactRemote remote={() => null} basename="/inventory" />,
    );
    try {
      const navigation = spyProps.last!.navigation!;
      const listener = rstest.fn();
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

      const card = render(<ReactRemote remote={() => null} />);
      expect(spyProps.last!.navigation).toBeUndefined();
      card.unmount();

      const customNav = {
        getLocation: () => '/inventory/product',
        subscribe: () => () => {},
        navigate: rstest.fn(),
      };
      const custom = render(
        <ReactRemote
          remote={() => null}
          basename="/inventory"
          navigation={customNav}
        />,
      );
      expect(spyProps.last!.navigation).toBe(customNav);
      custom.unmount();
    } finally {
      spyProps.intercept = false;
      view.unmount();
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

  it('auto-injects active MF instance, route basename, and BridgeNavigation by default', async () => {
    spyProps.intercept = true;
    spyProps.last = undefined;
    spyProps.nativeCreateCalls.length = 0;
    const activeInstance = init({ name: 'auto_inject_host', remotes: [] });
    const Remote = createReactRemote<{ label: string }>({
      remote: () => null,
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
    const view = render(<RouterProvider router={host} />);
    try {
      expect(spyProps.nativeCreateCalls).toHaveLength(0);
      expect(spyProps.last?.instance).toBe(activeInstance);
      expect(spyProps.last?.basename).toBe('/admin/stores/100/inventory');
      expect(spyProps.last?.navigation).toBeDefined();
      expect(spyProps.last?.navigation?.getLocation()).toBe(
        '/admin/stores/100/inventory/detail/42',
      );
      expect(spyProps.last?.props).toEqual({ label: 'auto' });
    } finally {
      spyProps.intercept = false;
      view.unmount();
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

  it('supports granular autoInject dimensions and always prioritizes explicit user options', () => {
    spyProps.intercept = true;
    spyProps.last = undefined;
    spyProps.nativeCreateCalls.length = 0;
    const activeInstance = init({ name: 'override_host', remotes: [] });
    const explicitInstance = {
      name: 'explicit-instance',
    } as unknown as NonNullable<CreateReactRemoteOptions['instance']>;
    const explicitNav: BridgeNavigation = {
      getLocation: () => '/explicit-location',
      subscribe: () => () => {},
      navigate: rstest.fn(),
    };

    const NoRouterRemote = createReactRemote({
      remote: () => null,
      autoInject: { router: false },
    });
    const NoInstanceRemote = createReactRemote({
      remote: () => null,
      autoInject: { instance: false },
    });
    const ExplicitOverrideRemote = createReactRemote({
      remote: () => null,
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

    const renderInRouter = (element: React.ReactElement) => {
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
      const view = render(<RouterProvider router={host} />);
      return () => {
        view.unmount();
        host.dispose();
      };
    };

    let cleanup = renderInRouter(<NoRouterRemote />);
    try {
      expect(spyProps.last?.instance).toBe(activeInstance);
      expect(spyProps.last?.basename).toBeUndefined();
      expect(spyProps.last?.navigation).toBeUndefined();
      cleanup();

      cleanup = renderInRouter(<NoInstanceRemote />);
      expect(spyProps.last?.instance).toBeUndefined();
      expect(spyProps.last?.basename).toBe('/admin/stores/100/inventory');
      expect(spyProps.last?.navigation).toBeDefined();
      cleanup();

      cleanup = renderInRouter(<ExplicitOverrideRemote />);
      expect(spyProps.last?.instance).toBe(explicitInstance);
      expect(spyProps.last?.basename).toBe('/custom-base');
      expect(spyProps.last?.navigation).toBe(explicitNav);
      expect(spyProps.last?.noSSR).toBe(true);
      expect('ssr' in (spyProps.last as Record<string, unknown>)).toBe(false);
      expect('autoInject' in (spyProps.last as Record<string, unknown>)).toBe(
        false,
      );
      cleanup();

      cleanup = renderInRouter(<ExplicitNullInstanceRemote />);
      expect(spyProps.last?.instance).toBeNull();
      expect(spyProps.last?.basename).toBeUndefined();
      expect(spyProps.last?.navigation).toBeUndefined();
      expect(spyProps.last?.memoryRoute).toEqual({ entryPath: '/card' });
    } finally {
      spyProps.intercept = false;
      cleanup();
      helpers.global.resetFederationGlobalInfo();
    }
  });
});
