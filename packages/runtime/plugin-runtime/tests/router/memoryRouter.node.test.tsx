import { storage } from '@modern-js/runtime-utils/node';
import {
  Outlet,
  useLoaderData,
  useLocation,
} from '@modern-js/runtime-utils/router';
import React from 'react';
import { renderToString } from 'react-dom/server';
import {
  InternalRuntimeContext,
  getInitialContext,
  setGlobalContext,
} from '../../src/core/context';
import { registerPlugin } from '../../src/core/plugin';
import { useMemoryRoute } from '../../src/router';
import { type RouterConfig, routerPlugin } from '../../src/router/internal';

async function renderMemoryRoute(
  routerConfig: Partial<RouterConfig>,
  mode: 'string' | 'stream' = 'string',
) {
  const runtime = registerPlugin([routerPlugin(routerConfig)], {
    router: routerConfig,
  });
  const context = getInitialContext(false);
  context.ssrContext = {
    mode,
    baseUrl: '/',
    request: { raw: new Request('http://localhost/host-page') },
  } as any;
  runtime.pluginAPI.updateRuntimeContext(context);
  const html = await storage.run(
    { headers: new Headers(), activeDeferreds: new Map() } as any,
    async () => {
      await runtime.hooks.onBeforeRender.call(context);
      const ServerRoot = runtime.hooks.wrapRoot.call(undefined as any);
      return renderToString(
        <InternalRuntimeContext.Provider value={context}>
          <ServerRoot />
        </InternalRuntimeContext.Provider>,
      );
    },
  );
  return { html, context };
}

describe('Modern.js memory router SSR (Node)', () => {
  it('renders SSR memory route at activePath and populates loaderData', async () => {
    let serverLoads = 0;

    function Page() {
      const location = useLocation();
      const memory = useMemoryRoute();
      const data = useLoaderData() as { item: string };
      return (
        <p data-testid="ssr-memory">
          {data.item}:{location.pathname}:{String(memory.enabled)}
        </p>
      );
    }

    const serverRoutes = [
      {
        id: 'detail',
        type: 'nested',
        isRoot: true,
        path: '/detail/:item',
        component: Page,
        loader: ({ params }: any) => {
          serverLoads++;
          return { item: `server-${params.item}` };
        },
      },
    ];

    const routerConfig: Partial<RouterConfig> = {
      memory: {
        initialEntries: ['/detail/first', '/detail/second'],
        initialIndex: 1,
      },
    };

    setGlobalContext({ routes: serverRoutes });
    const { html: ssrHtml, context: serverContext } =
      await renderMemoryRoute(routerConfig);

    expect(serverLoads).toBe(1);
    expect(ssrHtml).toContain('server-second');
    expect(ssrHtml).toContain('/detail/second');
    expect(ssrHtml).toContain('true');
    expect(serverContext.routerContext?.loaderData).toEqual({
      detail: { item: 'server-second' },
    });
  });

  describe.each(['string', 'stream'] as const)('%s SSR', mode => {
    it.each([undefined, null, false, 0, ''])(
      'renders the shell for loader result %j',
      async value => {
        function Detail() {
          const data = useLoaderData();
          return <p>{`Value: ${data}`}</p>;
        }
        const { html } = await renderMemoryRoute(
          {
            memory: { initialEntries: ['/detail'] },
            createRoutes: () => [
              {
                path: '/',
                element: (
                  <main>
                    <Outlet />
                  </main>
                ),
                children: [
                  {
                    path: 'detail',
                    loader: () => value,
                    element: <Detail />,
                    hydrateFallbackElement: <p>Loading detail</p>,
                  },
                ],
              },
            ],
          },
          mode,
        );
        const expected =
          value === undefined ? 'Loading detail' : `Value: ${value}`;
        expect(html).toContain(`<main><p>${expected}</p></main>`);
      },
    );
  });

  it('preserves active entry location.state during SSR to match client memory hydration', async () => {
    function DetailStatePage() {
      const location = useLocation();
      const from = (location.state as { from?: string } | null)?.from ?? 'none';
      return (
        <div data-testid="ssr-state">
          {location.pathname}:{from}
        </div>
      );
    }

    const routes = [
      {
        id: 'detail',
        type: 'nested',
        isRoot: true,
        path: '/detail/:item',
        component: DetailStatePage,
      },
    ];
    const routerConfig: Partial<RouterConfig> = {
      memory: {
        initialEntries: [
          '/',
          { pathname: '/detail/alpha', state: { from: 'catalog' } },
        ],
        initialIndex: 1,
      },
    };

    setGlobalContext({ routes });
    const { html } = await renderMemoryRoute(routerConfig);

    expect(html).toContain('/detail/alpha');
    expect(html).toContain('catalog');
  });
});
