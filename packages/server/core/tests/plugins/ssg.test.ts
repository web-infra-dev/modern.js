import path from 'path';
import type { ServerRoute } from '@modern-js/types';
import {
  createDefaultPlugins,
  createServerBase,
  renderPlugin,
} from '../../src';
import { injectResourcePlugin } from '../../src/adapters/node';
import { getDefaultAppContext, getDefaultConfig } from '../helpers';

it('reads only the requested SSG page and keeps it out of shared templates in production', async () => {
  const pwd = path.join(__dirname, '../fixtures/render/ssr');
  const routes = ['index', 'user'].map(name => ({
    entryName: 'main',
    entryPath: `${name}.html`,
    urlPath: `/${name}`,
    isSSG: true,
  }));
  const server = createServerBase({
    pwd,
    routes,
    config: getDefaultConfig(),
    appContext: getDefaultAppContext(),
  });
  let templates: Record<string, string> | undefined;
  server.use(async (c, next) => {
    await next();
    templates = c.get('templates');
  });
  server.addPlugins([
    ...createDefaultPlugins({ logger: false }),
    injectResourcePlugin(),
    renderPlugin(),
  ]);

  rstest.stubEnv('NODE_ENV', 'production');
  const readFile = rstest.spyOn(server.fileReader, 'readFile');
  try {
    await server.init();
    expect(readFile).not.toHaveBeenCalled();

    const response = await server.request('/user', {}, {});
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<h3>User</h3>');
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(templates).toEqual({});
  } finally {
    readFile.mockRestore();
    rstest.unstubAllEnvs();
  }
});

it.each([false, true, undefined])(
  'matches SSG paths exactly with entry SSR=%s',
  async isSSR => {
    const pwd = path.join(__dirname, '../fixtures/render/ssr');
    const [entry, page]: ServerRoute[] = require(path.join(pwd, 'route.json'));
    const routes = [
      ...(isSSR === undefined ? [] : [{ ...entry, isSSR }]),
      { ...page, urlPath: '/blog', isSSR: false, isSSG: true },
    ];
    const server = createServerBase({
      pwd,
      routes,
      config: getDefaultConfig(),
      appContext: getDefaultAppContext(),
    });
    server.addPlugins([
      ...createDefaultPlugins({ logger: false }),
      injectResourcePlugin(),
      renderPlugin(),
    ]);
    await server.init();

    const pageResponse = await server.request('/blog', {}, {});
    expect(pageResponse.status).toBe(200);
    expect(await pageResponse.text()).toContain('<h3>User</h3>');

    for (const search of ['', '?preview=1&tag=a%2Fb&tag=c+d']) {
      const redirect = await server.request(`/blog/${search}`, {}, {});
      expect(redirect.status).toBe(308);
      const location = redirect.headers.get('location');
      expect(location).toBe(`/blog${search}`);
      const redirectedPage = await server.request(location!, {}, {});
      expect(redirectedPage.status).toBe(200);
      expect(await redirectedPage.text()).toContain('<h3>User</h3>');
    }

    const response = await server.request('/blog/does-not-exist', {}, {});
    expect(response.status).toBe(isSSR === undefined ? 404 : 200);
    if (isSSR !== undefined) {
      expect(await response.text()).toContain(
        isSSR ? 'SSR Render' : 'Hello Modern',
      );
    }
  },
);
