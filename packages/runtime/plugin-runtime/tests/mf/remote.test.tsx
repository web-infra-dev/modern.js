import React, { useEffect, useState } from 'react';
import { act, render, waitFor } from '@testing-library/react';
import {
  createMemoryRouter,
  MemoryRouter,
  Outlet,
  RouterProvider,
} from '@modern-js/runtime-utils/router';
import { createBridgeComponent } from '@module-federation/bridge-react/v18';
import {
  ReactRemote as ActualCoreReactRemote,
  useBridgeRouter,
  type BridgeNavigation,
  type CreateReactRemoteOptions,
  type ReactRemoteProps,
} from '@module-federation/bridge-react/base';
import { ReactRemote, useRemoteBasename } from '../../src/mf';

const { spyProps } = rstest.hoisted(() => ({
  spyProps: { last: undefined as ReactRemoteProps | undefined, intercept: false },
}));

rstest.mock('@module-federation/bridge-react/base', () => {
  const actual = rstest.requireActual('@module-federation/bridge-react/base');
  return {
    ...actual,
    ReactRemote: (props: ReactRemoteProps) => {
      spyProps.last = props;
      if (spyProps.intercept) return null;
      return React.createElement(actual.ReactRemote, props);
    },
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
});
