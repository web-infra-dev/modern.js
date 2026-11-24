import React from 'react';
import { useLoaderData, useLocation } from '@modern-js/runtime-utils/router';
import { createRuntime } from '../../src/core/plugin';
import { useMemoryRoute } from '../../src/router';
import { createScopedRoot } from '../../src/core/react/scope.node';
import { routerPlugin } from '../../src/router/internal';
import {
  createModernBridgeComponent,
  hydrate,
  render,
  renderStream,
} from '../../src/mf.node';
import { createBridgeComponent } from '@module-federation/bridge-react/server';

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

it('renders memoryRoute initialEntries/initialIndex/basename and follows same-origin 3xx loader redirects internally', async () => {
  function DetailPage() {
    const data = useLoaderData() as { id: string; tab: string };
    const location = useLocation();
    const memory = useMemoryRoute();
    return (
      <p>
        {data.id}:{data.tab}:{location.pathname}:{memory.basename}:
        {String(memory.enabled)}
      </p>
    );
  }
  const Root = createScopedRoot({
    routes: [
      { id: 'home', type: 'nested', path: '/', component: () => <p>Home</p> },
      {
        id: 'redir',
        type: 'nested',
        path: 'redirect',
        component: () => <p>Redirect</p>,
        loader: () =>
          new Response(null, {
            status: 302,
            headers: { Location: '/detail/42?tab=landed' },
          }),
      },
      {
        id: 'detail',
        type: 'nested',
        path: 'detail/:id',
        component: DetailPage,
        loader: ({ params, request }: any) => ({
          id: params.id,
          tab: new URL(request.url).searchParams.get('tab') || '',
        }),
      },
    ],
    selected: true,
    dataRoute: '/product',
    basename: '/',
    serverLoaders: true,
    getDataBase: () => 'http://remote',
    createRuntime: (context, instancePlugins) =>
      createRuntime([routerPlugin({})], undefined, context, instancePlugins),
  });

  const result = await renderStream(<Root />, {
    rootComponent: Root,
    url: 'http://host/unrelated-page',
    memoryRoute: {
      initialEntries: ['/', '/redirect'],
      initialIndex: 1,
      basename: '/shop',
    },
    identifierPrefix: 'memory-redirect-',
    props: {},
    signal: new AbortController().signal,
  });
  const html = (await new Response(result.stream).text()).replace(
    /<!--\s*-->/g,
    '',
  );
  expect(html).toContain('42:landed:/detail/42:/shop:true');
  const snapshot = (await result.hydration.snapshot) as any;
  expect(snapshot.basename).toBe('/shop');
  expect(snapshot.memoryRoute).toMatchObject({
    entryPath: '/shop/detail/42?tab=landed',
    initialEntries: ['/shop', '/shop/detail/42?tab=landed'],
    initialIndex: 1,
    basename: '/shop',
  });
});

it('rejects cross-origin 3xx redirects and redirect loops in memoryRoute SSR mode', async () => {
  const CrossOriginRoot = createScopedRoot({
    routes: [
      {
        id: 'ext',
        type: 'nested',
        path: 'external',
        component: () => <p>Ext</p>,
        loader: () =>
          new Response(null, {
            status: 302,
            headers: { Location: 'https://evil.example/steal' },
          }),
      },
    ],
    selected: true,
    dataRoute: '/product',
    basename: '/',
    serverLoaders: true,
    getDataBase: () => 'http://remote',
    createRuntime: (context, instancePlugins) =>
      createRuntime([routerPlugin({})], undefined, context, instancePlugins),
  });

  await expect(
    renderStream(<CrossOriginRoot />, {
      rootComponent: CrossOriginRoot,
      url: 'http://host/page',
      memoryRoute: { entryPath: '/external' },
      identifierPrefix: 'ext-redirect-',
      props: {},
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow();

  const LoopRoot = createScopedRoot({
    routes: [
      {
        id: 'loop',
        type: 'nested',
        path: 'loop',
        component: () => <p>Loop</p>,
        loader: () =>
          new Response(null, {
            status: 302,
            headers: { Location: '/loop' },
          }),
      },
    ],
    selected: true,
    dataRoute: '/product',
    basename: '/',
    serverLoaders: true,
    getDataBase: () => 'http://remote',
    createRuntime: (context, instancePlugins) =>
      createRuntime([routerPlugin({})], undefined, context, instancePlugins),
  });

  await expect(
    renderStream(<LoopRoot />, {
      rootComponent: LoopRoot,
      url: 'http://host/page',
      memoryRoute: { entryPath: '/loop' },
      identifierPrefix: 'loop-redirect-',
      props: {},
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow();
});
