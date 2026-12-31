import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { stripVTControlCharacters } from 'node:util';
import puppeteer, {
  type Browser,
  type Frame,
  type LaunchOptions,
  type Page,
} from 'puppeteer';
import {
  readFile,
  writeFile,
  mkdtemp,
  mkdir,
  copyFile,
  realpath,
  rm,
} from 'node:fs/promises';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

const appDir = path.resolve(__dirname, '..');
const headers = {
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};
async function rpc(port: number, method: string, params?: unknown) {
  const response = await fetch(`http://localhost:${port}/api/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await response.text();
  expect(response.status, text).toBe(200);
  const message = JSON.parse(
    text.startsWith('event:')
      ? text
          .split('\n')
          .find(line => line.startsWith('data:'))!
          .slice(5)
      : text,
  );
  expect(message.error).toBeUndefined();
  return message.result;
}

const sandboxedLaunchOptions = {
  ...launchOptions,
  args: launchOptions.args.filter(
    (arg: string) => arg !== '--disable-web-security',
  ),
} as LaunchOptions;

async function openTestHost(
  page: Page,
  port: number,
  entry = '/static/mf-manifest.json',
) {
  // Loopback navigation keeps Chromium's local address-space classification.
  await page.goto(`http://localhost:${port}${entry}`);
  await page.setContent('<html><body></body></html>');
}

async function mountCard(
  page: Page,
  source: { html: string } | { url: string },
  result: unknown = { content: [], structuredContent: { todos: [] } },
) {
  await page.evaluate(
    (source, result) => {
      document.querySelector('iframe')?.remove();
      const iframe = document.createElement('iframe');
      iframe.setAttribute('sandbox', 'allow-scripts');
      window.onmessage = event => {
        if (event.source !== iframe.contentWindow) return;
        const message = event.data;
        if (message.method === 'ui/initialize') {
          iframe.dataset.viewName = message.params.appInfo.name;
          iframe.dataset.capabilities = JSON.stringify(
            message.params.appCapabilities,
          );
          iframe.contentWindow!.postMessage(
            {
              jsonrpc: '2.0',
              id: message.id,
              result: {
                protocolVersion: message.params.protocolVersion,
                hostInfo: { name: 'integration-test', version: '1' },
                hostCapabilities: { serverTools: {} },
                hostContext: { theme: 'light', displayMode: 'inline' },
              },
            },
            '*',
          );
        } else if (message.method === 'ui/notifications/initialized') {
          iframe.contentWindow!.postMessage(
            {
              jsonrpc: '2.0',
              method: 'ui/notifications/tool-result',
              params: result,
            },
            '*',
          );
        } else if (message.method === 'tools/call') {
          // Forward card tool calls to the MCP server, like a real host.
          const { forwardToolCall } = window as unknown as {
            forwardToolCall: (params: unknown) => Promise<unknown>;
          };
          void forwardToolCall(message.params).then(result =>
            iframe.contentWindow!.postMessage(
              { jsonrpc: '2.0', id: message.id, result },
              '*',
            ),
          );
        }
      };
      if ('url' in source) iframe.src = source.url;
      else iframe.srcdoc = source.html;
      document.body.append(iframe);
    },
    source,
    result,
  );
  const target = 'url' in source ? source.url : 'about:srcdoc';
  return page.waitForFrame(
    frame => frame.parentFrame() === page.mainFrame() && frame.url() === target,
  );
}

async function expectFederationManifest(frame: Frame, port: number) {
  const resources = await frame.evaluate(() =>
    performance.getEntriesByType('resource').map(entry => {
      const url = new URL(entry.name);
      return `${url.origin}${url.pathname}`;
    }),
  );
  expect(resources).toContain(
    `http://localhost:${port}/static/mf-manifest.json`,
  );
}

describe('manifest-based MCP Apps', () => {
  let app: unknown;
  let port: number;
  let browser: Browser | undefined;

  async function startDev(
    directory: string,
    options: {
      env?: Record<string, string>;
      onStdout?: (chunk: string) => void;
    } = {},
  ) {
    const requestedPort = await getPort();
    let output = '';
    let listeningPort: number | undefined;
    app = await launchApp(
      directory,
      requestedPort,
      {
        onStdout(chunk: string) {
          const text = stripVTControlCharacters(chunk);
          options.onStdout?.(text);
          if (listeningPort === undefined) {
            output += chunk;
            // A port can be taken after getPort() releases it. Modern's local
            // URL reports the port that actually won, including fallback.
            const local = stripVTControlCharacters(output).match(
              /> Local:([\s\S]*?)(?:> Network:|$)/,
            )?.[1];
            const announced = local?.match(
              /https?:\/\/localhost:(\d+)(?=[/\s])/,
            )?.[1];
            if (announced) listeningPort = Number(announced);
          }
        },
      },
      options.env,
    );
    await expect.poll(() => listeningPort).toBeDefined();
    port = listeningPort!;
  }

  afterEach(async () => {
    await browser?.close();
    browser = undefined;
    if (app) {
      await killApp(app);
      app = undefined;
    }
  });

  it('deploys and opens local and federated tool cards', async () => {
    const isolated = await createIsolatedTestApp(appDir, {
      parentDir: path.resolve(appDir, '../..'),
    });
    try {
      const serverDir = path.join(isolated.appDir, 'server');
      await mkdir(serverDir, { recursive: true });
      // The opaque host sandbox needs CORS on the deployment's public assets.
      // Do not extend that policy to the MCP endpoint.
      await writeFile(
        path.join(serverDir, 'modern.server.ts'),
        `
        import { defineServerConfig } from '@modern-js/server-runtime';
        export default defineServerConfig({
          middlewares: [{
            name: 'public-card-assets-cors',
            path: '/static/*',
            async handler(c, next) {
              c.header('Access-Control-Allow-Origin', '*');
              await next();
            },
          }],
        });
      `,
      );
      const build = await modernBuild(isolated.appDir, [], {
        env: { MCP_BUILD_ONLY: '1' },
      });
      const diagnostics = `${build.stdout}\n${build.stderr}`;
      expect(build.code, diagnostics).toBe(0);
      expect(diagnostics).not.toContain('TypeScript compilation failed');
      const dist = path.join(isolated.appDir, 'dist');
      const manifest = JSON.parse(
        await readFile(path.join(dist, 'mcp-apps/ui-manifest.json'), 'utf8'),
      );
      const { routes } = JSON.parse(
        await readFile(path.join(dist, 'route.json'), 'utf8'),
      );
      const pageEntries = routes.flatMap((route: { entryName?: string }) =>
        route.entryName ? [route.entryName] : [],
      );
      expect(
        pageEntries.filter(entry => entry.toLowerCase().includes('inspector')),
      ).toEqual([]);

      port = await getPort();
      app = await modernServe(isolated.appDir, port);
      browser = await puppeteer.launch(sandboxedLaunchOptions);
      const page = await browser.newPage();
      await openTestHost(page, port);
      const { tools } = await rpc(port, 'tools/list');
      for (const [name, view] of [
        ['local_todos', 'local'],
        ['list_todos', 'todos'],
      ]) {
        expect(
          tools.find((tool: { name: string }) => tool.name === name),
        ).toMatchObject({ _meta: { ui: { resourceUri: `ui://app/${view}` } } });
      }
      for (const [view, tool] of [
        ['local', 'local_todos'],
        ['localAlt', 'local_todos'],
        ['todos', 'list_todos'],
      ]) {
        const uri = `ui://app/${view}`;
        const result = await rpc(port, 'tools/call', {
          name: tool,
          arguments: {},
        });
        expect(result.structuredContent).toEqual({ todos: [] });
        expect(result._meta).toBeUndefined();
        const { contents } = await rpc(port, 'resources/read', { uri });
        expect(contents).toHaveLength(1);
        expect(contents[0]).toMatchObject({
          uri,
          mimeType: 'text/html;profile=mcp-app',
        });
        const frame = await mountCard(page, { html: contents[0].text }, result);
        await frame.waitForSelector('input[aria-label="Todo title"]', {
          visible: true,
        });
        expect(await frame.evaluate(() => document.baseURI)).toBe(
          `http://localhost:${port}/`,
        );
        expect(
          await page.$eval('iframe', iframe => iframe.dataset.viewName),
        ).toBe(view);
        const cardText = await frame.evaluate(() => document.body.innerText);
        expect(cardText.includes('Local card initial label')).toBe(
          view !== 'todos',
        );
        if (view === 'todos') {
          await expectFederationManifest(frame, port);
        } else {
          const entry = `mcp-ui-${view.toLowerCase()}`;
          const html = `./ui/${entry}.html`;
          expect(pageEntries).toContain(entry);
          expect(manifest.views[view].html).toBe(html);
          expect(
            await readFile(path.join(dist, 'mcp-apps', html), 'utf8'),
          ).toMatch(/<!doctype html>/i);
        }
      }

      const spec = await rpc(port, 'tools/call', {
        name: 'get_openui_spec',
        arguments: {},
      });
      expect(spec.content[0].text).toContain(
        'Product(name: string, price: number)',
      );
      expect(spec.content[0].text).toContain('root = Product("降噪耳机", 299)');

      const render = tools.find(
        (tool: { name: string }) => tool.name === 'render_ui',
      );
      const uri = render?._meta.ui.resourceUri;
      expect(uri).toBe('ui://app/product');
      const renderProduct = (ui: string) =>
        rpc(port, 'tools/call', { name: render.name, arguments: { ui } });
      const invalid = await renderProduct('root = Product("蓝牙音箱", -1)');
      expect(invalid.isError).toBe(true);
      expect(invalid.structuredContent).toBeUndefined();

      // A different product proves the card uses the tool result, not the example.
      const ui = 'root = Product("蓝牙音箱", 129)';
      const result = await renderProduct(ui);
      expect(result.structuredContent).toEqual({ ui });
      const { contents } = await rpc(port, 'resources/read', { uri });
      const frame = await mountCard(page, { html: contents[0].text }, result);
      await frame.waitForSelector('article', { visible: true });
      const product = await frame.$eval('article', el => el.innerText);
      expect(product).toContain('蓝牙音箱');
      expect(product).toContain('¥129');
    } finally {
      await browser?.close();
      browser = undefined;
      if (app) {
        await killApp(app);
        app = undefined;
      }
      await isolated.cleanup();
    }
  });

  it('connects with the printed stdio command from an unrelated working directory', async () => {
    const isolated = await createIsolatedTestApp(appDir, {
      parentDir: path.resolve(appDir, '../..'),
    });
    const temporary = await mkdtemp(path.join(os.tmpdir(), 'mcp-stdio-'));
    const wrapperServer = createServer((request, response) => {
      let body = '';
      request.setEncoding('utf8').on('data', chunk => {
        body += chunk;
      });
      request.on('end', () => {
        const { id, method } = JSON.parse(body);
        if (request.url !== '/api/mcp' || method !== 'tools/list') {
          response.writeHead(400).end();
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: { tools: [{ name: 'wrapper_only' }] },
          }),
        );
      });
    });
    try {
      let output = '';
      const connector = () => {
        const snippet = output.match(
          /MCP Apps \(inline\) stdio connector:\s*(\{[\s\S]*?\n\})/,
        );
        return snippet
          ? (JSON.parse(snippet[1]).mcpServers.app as {
              command: string;
              args: string[];
            })
          : null;
      };
      await startDev(isolated.appDir, {
        env: { MCP_INLINE: 'dev' },
        onStdout(chunk) {
          output += chunk;
        },
      });
      const http = await rpc(port, 'tools/list');
      const toolNames = (result: { tools: { name: string }[] }) =>
        result.tools.map(tool => tool.name).sort();
      expect(toolNames(http)).toContain('list_todos');
      await expect.poll(connector, { timeout: 10000 }).not.toBeNull();
      const { command, args } = connector()!;
      expect(args).toHaveLength(1);
      expect(path.isAbsolute(args[0])).toBe(true);
      const launcher = await realpath(args[0]);
      const appPath = await realpath(isolated.appDir);
      expect(path.relative(appPath, launcher)).not.toMatch(/^\.\./);
      expect(launcher.split(path.sep)).not.toContain('.pnpm');
      const request = `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })}\n`;
      const listTools = (args: string[]) =>
        new Promise<string[]>((resolve, reject) => {
          const bridge = execFile(
            command,
            args,
            { cwd: temporary, timeout: 15000 },
            (error, stdout) => {
              if (error) {
                reject(error);
                return;
              }
              try {
                const message = JSON.parse(stdout);
                expect(message).toMatchObject({ jsonrpc: '2.0', id: 1 });
                expect(message.error).toBeUndefined();
                resolve(toolNames(message.result));
              } catch (error) {
                reject(error);
              }
            },
          );
          bridge.stdin!.end(request);
        });
      expect(await listTools(args)).toEqual(toolNames(http));

      // Use a different endpoint so reading the original launcher directory cannot pass.
      wrapperServer.listen(0);
      await once(wrapperServer, 'listening');
      const address = wrapperServer.address();
      if (!address || typeof address === 'string')
        throw new Error('No wrapper port');
      const wrapped = path.join(temporary, 'wrapper', 'mcp-apps');
      const wrapperLauncher = path.join(wrapped, path.basename(launcher));
      await mkdir(wrapped, { recursive: true });
      await copyFile(launcher, wrapperLauncher);
      for (const host of ['127.0.0.1', 'localhost']) {
        await writeFile(
          path.join(wrapped, 'dev-server.json'),
          JSON.stringify({
            url: `http://${host}:${address.port}/api/mcp`,
          }),
        );
        expect(await listTools([wrapperLauncher])).toEqual(['wrapper_only']);
      }
    } finally {
      if (wrapperServer.listening)
        await new Promise<void>(resolve =>
          wrapperServer.close(() => resolve()),
        );
      if (app) {
        await killApp(app);
        app = undefined;
      }
      await isolated.cleanup();
      await rm(temporary, { recursive: true, force: true });
    }
  });

  it('names the unsupported tools field when rejecting a views config', async () => {
    const isolated = await createIsolatedTestApp(appDir, {
      parentDir: path.resolve(appDir, '../..'),
    });
    try {
      const views = JSON.parse(
        await readFile(path.join(isolated.appDir, 'mcp-views.json'), 'utf8'),
      );
      const viewsFile = './invalid-views.json';
      await writeFile(
        path.join(isolated.appDir, viewsFile),
        JSON.stringify({ ...views, tools: [] }),
      );
      const build = await modernBuild(isolated.appDir, [], {
        rejectOnCompileError: false,
        env: { MCP_BUILD_ONLY: '1', MCP_VIEWS_FILE: viewsFile },
      });
      const output = `${build.stdout}\n${build.stderr}`;
      expect(build.code, output).not.toBe(0);
      expect(output).toContain('Unknown MCP views option: tools');
    } finally {
      await isolated.cleanup();
    }
  });

  it.each([
    {
      name: 'normalized collision',
      names: ['sales_report', 'sales/report'],
      error: 'generate the same entry mcp-ui-sales-report',
    },
    {
      name: 'case collision',
      names: ['todos', 'Todos'],
      error: 'generate the same entry mcp-ui-todos',
    },
    {
      name: 'empty normalized name',
      names: ['---'],
      error: 'must normalize to 1-48',
    },
    {
      name: 'overlong normalized name',
      names: ['a'.repeat(49)],
      error: 'must normalize to 1-48',
    },
    {
      name: 'application entry collision',
      names: ['local'],
      error: 'MCP entry conflicts with application entry: mcp-ui-local',
    },
  ])(
    'rejects $name in normal and inline builds',
    async ({ name, names, error }) => {
      const isolated = await createIsolatedTestApp(appDir, {
        parentDir: path.resolve(appDir, '../..'),
      });
      try {
        const writeViews = (file: string, viewNames: string[]) =>
          writeFile(
            path.join(isolated.appDir, file),
            JSON.stringify({
              views: Object.fromEntries(
                viewNames.map(view => [
                  view,
                  './src/components/LocalTodos.tsx',
                ]),
              ),
            }),
          );
        const viewsFile = './invalid-entry-views.json';
        await writeViews(viewsFile, names);
        await writeViews(
          './valid-entry-views.json',
          names.map((_, i) => `card-${i}`),
        );
        if (name === 'application entry collision') {
          const configPath = path.join(isolated.appDir, 'modern.config.ts');
          const config = await readFile(configPath, 'utf8');
          await writeFile(
            configPath,
            config.replace(
              'server: {',
              "source: { entries: { 'mcp-ui-local': './src/components/LocalTodos.tsx' } }, server: {",
            ),
          );
        }
        for (const inline of [false, true]) {
          const build = await modernBuild(isolated.appDir, [], {
            rejectOnCompileError: false,
            env: {
              MCP_BUILD_ONLY: '1',
              MCP_VIEWS_FILE: viewsFile,
              MCP_INLINE: String(inline),
            },
          });
          const output = `${build.stdout}\n${build.stderr}`;
          expect(build.code, output).not.toBe(0);
          expect(output).toContain(error);
        }
      } finally {
        await isolated.cleanup();
      }
    },
  );

  it('routes the readable page entry without changing the MCP resource URI', async () => {
    const isolated = await createIsolatedTestApp(appDir, {
      parentDir: path.resolve(appDir, '../..'),
    });
    try {
      const build = await modernBuild(isolated.appDir, [], {
        env: { MCP_BUILD_ONLY: '1' },
      });
      expect(build.code, `${build.stdout}\n${build.stderr}`).toBe(0);
      const { routes } = JSON.parse(
        await readFile(path.join(isolated.appDir, 'dist/route.json'), 'utf8'),
      );
      const entry = routes.find(
        (row: { entryName?: string }) => row.entryName === 'mcp-ui-local',
      );
      expect(entry).toBeDefined();
      port = await getPort();
      app = await modernServe(isolated.appDir, port);
      const origin = `http://localhost:${port}`;
      const { tools } = await rpc(port, 'tools/list');
      const local = tools.find(
        (tool: { name: string }) => tool.name === 'local_todos',
      );
      const uri = local?._meta.ui.resourceUri;
      expect(uri).toBe('ui://app/local');
      const { contents } = await rpc(port, 'resources/read', { uri });
      expect(contents[0].uri).toBe(uri);
      const result = await rpc(port, 'tools/call', {
        name: local.name,
        arguments: {},
      });
      browser = await puppeteer.launch(sandboxedLaunchOptions);
      const page = await browser.newPage();
      await openTestHost(page, port);
      const url = `${origin}${entry.urlPath}`;
      const [response, pageFrame] = await Promise.all([
        page.waitForResponse(
          response =>
            response.url() === url && response.request().isNavigationRequest(),
        ),
        mountCard(page, { url }, result),
      ]);
      expect(response.status()).toBe(200);
      await pageFrame.waitForSelector('input[aria-label="Todo title"]', {
        visible: true,
      });
      expect(
        await page.$eval('iframe', iframe => iframe.dataset.viewName),
      ).toBe('local');
      const resourceFrame = await mountCard(
        page,
        { html: contents[0].text },
        result,
      );
      await resourceFrame.waitForSelector('input[aria-label="Todo title"]', {
        visible: true,
      });
      expect(
        await page.$eval('iframe', iframe => iframe.dataset.viewName),
      ).toBe('local');
      expect(new URL(response.url()).pathname).toBe(
        '/people/mcp-apps/app-123/todos',
      );
    } finally {
      await browser?.close();
      browser = undefined;
      if (app) {
        await killApp(app);
        app = undefined;
      }
      await isolated.cleanup();
    }
  });

  it('publishes the deployed MF manifest URL and per-card CSP', async () => {
    const isolated = await createIsolatedTestApp(appDir, {
      parentDir: path.resolve(appDir, '../..'),
    });
    try {
      const views = JSON.parse(
        await readFile(path.join(isolated.appDir, 'mcp-views.json'), 'utf8'),
      );
      const remote = 'https://ui.example/mf-manifest.json';
      const remoteOrigin = new URL(remote).origin;
      const csp = {
        resourceDomains: ['https://images.example'],
        connectDomains: ['https://api.example'],
      };
      const viewsFile = './deployed-views.json';
      await writeFile(
        path.join(isolated.appDir, viewsFile),
        JSON.stringify({ ...views, remote, csp }),
      );
      const build = await modernBuild(isolated.appDir, [], {
        env: { MCP_BUILD_ONLY: '1', MCP_VIEWS_FILE: viewsFile },
      });
      expect(build.code, `${build.stdout}\n${build.stderr}`).toBe(0);
      const deployment = path.join(isolated.appDir, 'dist/mcp-apps');
      const manifest = JSON.parse(
        await readFile(path.join(deployment, 'ui-manifest.json'), 'utf8'),
      );
      const local = manifest.views.local;
      const mf = manifest.views.todos;
      const remoteArtifact = manifest.remotes[mf.remote];
      const shell = await readFile(
        path.join(deployment, remoteArtifact.shell),
        'utf8',
      );

      port = await getPort();
      app = await modernServe(isolated.appDir, port);
      const scope = async (name: string) => {
        const { contents } = await rpc(port, 'resources/read', {
          uri: `ui://app/${name}`,
        });
        return contents[0]._meta.ui.csp;
      };
      const localCsp = await scope('local');
      const mfCsp = await scope('todos');
      expect(manifest.version).toBe(1);
      expect(local.ui.csp).toEqual(csp);
      expect(mf.ui.csp).toEqual(csp);
      expect(mf.expose).toBe('./Todos');
      expect(remoteArtifact.entry).toBe(remote);
      expect(shell).toMatch(/<!doctype html>/i);
      for (const key of ['resourceDomains', 'connectDomains'] as const) {
        expect(localCsp[key]).toEqual(expect.arrayContaining(csp[key]));
        expect(localCsp[key]).not.toContain(remoteOrigin);
        expect(mfCsp[key]).toEqual(
          expect.arrayContaining([...csp[key], remoteOrigin]),
        );
      }
    } finally {
      if (app) {
        await killApp(app);
        app = undefined;
      }
      await isolated.cleanup();
    }
  });

  it('reopens both local cards with a saved dependency edit', async () => {
    const isolated = await createIsolatedTestApp(appDir, {
      parentDir: path.resolve(appDir, '../..'),
    });
    try {
      await startDev(isolated.appDir);
      browser = await puppeteer.launch(sandboxedLaunchOptions);
      const page = await browser.newPage();
      await page.setCacheEnabled(false);
      await openTestHost(page, port);
      const origin = `http://localhost:${port}`;
      const cards = [
        { view: 'local', route: '/people/mcp-apps/app-123/todos' },
        { view: 'localAlt', route: '/mcp-ui-localalt' },
      ];
      const readCard = async (view: string) => {
        const uri = `ui://app/${view}`;
        const { contents } = await rpc(port, 'resources/read', { uri });
        expect(contents[0].uri).toBe(uri);
        return contents[0];
      };
      const showCard = async (view: string, html: string) => {
        const frame = await mountCard(page, { html });
        await frame.waitForSelector('input[aria-label="Todo title"]', {
          visible: true,
        });
        expect(
          await page.$eval('iframe', iframe => iframe.dataset.viewName),
        ).toBe(view);
        return frame.evaluate(() => document.body.innerText);
      };
      for (const { view } of cards) {
        const card = await readCard(view);
        expect(await showCard(view, card.text)).toContain(
          'Local card initial label',
        );
      }
      await page.$eval('iframe', iframe => iframe.remove());
      const labelPath = path.join(
        isolated.appDir,
        'src/components/local-label.ts',
      );
      const oldLabel = await readFile(labelPath, 'utf8');
      const newLabel = 'Local card updated label';
      await writeFile(
        labelPath,
        oldLabel.replace('Local card initial label', newLabel),
      );
      const scripts = (html: string) =>
        Array.from(
          html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g),
          match => match[1],
        );
      for (const { view, route } of cards) {
        await expect
          .poll(
            async () => {
              const card = await readCard(view);
              return showCard(view, card.text);
            },
            { timeout: 20000 },
          )
          .toContain(newLabel);
        const card = await readCard(view);
        const displayed = await showCard(view, card.text);
        expect(displayed).not.toContain('Local card initial label');
        expect(card._meta.ui.csp.connectDomains).toContain(
          `ws://localhost:${port}`,
        );
        const entry = await fetch(`${origin}${route}`);
        expect(entry.status).toBe(200);
        const cardScripts = scripts(card.text);
        expect(cardScripts.length).toBeGreaterThan(0);
        expect(cardScripts.map(src => new URL(src, origin).href)).toEqual(
          scripts(await entry.text()).map(src => new URL(src, entry.url).href),
        );
      }
    } finally {
      await browser?.close();
      browser = undefined;
      if (app) {
        await killApp(app);
        app = undefined;
      }
      await isolated.cleanup();
    }
  });

  it('clears successful card data on new input, cancellation, or failure', async () => {
    const isolated = await createIsolatedTestApp(appDir, {
      parentDir: path.resolve(appDir, '../..'),
    });
    try {
      // This contract is independent of how MF loads a view.
      const configFile = path.join(isolated.appDir, 'modern.config.ts');
      const config = await readFile(configFile, 'utf8');
      await writeFile(
        configFile,
        config.replace('moduleFederationPlugin(),', ''),
      );
      const viewsFile = path.join(isolated.appDir, 'mcp-views.json');
      const viewsConfig = JSON.parse(await readFile(viewsFile, 'utf8'));
      viewsConfig.views.todos = './src/components/Todos.tsx';
      await writeFile(viewsFile, JSON.stringify(viewsConfig));
      await startDev(isolated.appDir);
      const { contents } = await rpc(port, 'resources/read', {
        uri: 'ui://app/local',
      });
      // Compare the two public delivery modes. A URL view keeps its latest data
      // during new input. A resource view replaces it with an empty card state.
      const urlView = await fetch(`http://localhost:${port}/mcp-views/local`);
      expect([200, 404]).toContain(urlView.status);
      const html = urlView.ok ? await urlView.text() : contents[0].text;
      browser = await puppeteer.launch(sandboxedLaunchOptions);
      const page = await browser.newPage();
      await openTestHost(page, port, '/');
      const initialFrame = await mountCard(page, { html });
      await initialFrame.waitForSelector('input[aria-label="Todo title"]', {
        visible: true,
      });
      expect(
        await page.$eval('iframe', iframe =>
          JSON.parse(iframe.dataset.capabilities!),
        ),
      ).toEqual({
        availableDisplayModes: ['inline'],
        experimental: { fixture: { source: 'local' } },
      });
      const notify = (method: string, params: unknown) =>
        page.$eval(
          'iframe',
          (iframe, method, params) =>
            iframe.contentWindow!.postMessage(
              { jsonrpc: '2.0', method, params },
              '*',
            ),
          `ui/notifications/${method}`,
          params,
        );
      // Start the first tool call from a cleared view in both delivery modes.
      await notify('tool-cancelled', { reason: 'Cancelled by host' });
      await initialFrame.waitForSelector('[role="status"]', { visible: true });
      const previousTitle = 'Previous tool result';
      const errorTitle = 'Error structured content must not render';
      for (const [method, params, status] of [
        [
          'tool-result',
          {
            isError: true,
            content: [],
            structuredContent: {
              todos: [{ id: 'error', title: errorTitle, completed: false }],
            },
          },
          'Tool execution failed',
        ],
        ['tool-cancelled', { reason: 'Cancelled by host' }, 'Tool cancelled'],
        ['tool-input', { arguments: {} }, ''],
      ] as const) {
        await notify('tool-result', {
          content: [],
          structuredContent: {
            todos: [{ id: 'previous', title: previousTitle, completed: false }],
          },
        });
        await initialFrame.waitForFunction(
          title => document.querySelector('li')?.textContent === title,
          {},
          previousTitle,
        );
        await notify(method, params);
        await initialFrame.waitForFunction(
          status =>
            !document.querySelector('section') &&
            (document.querySelector('[role="alert"], [role="status"]')
              ?.textContent ?? '') === status,
          { timeout: 5000 },
          status,
        );
        const text = await initialFrame.evaluate(
          () => document.body.textContent,
        );
        expect(text).not.toContain(previousTitle);
        expect(text).not.toContain(errorTitle);
      }
      await notify('tool-result', {
        content: [],
        structuredContent: { todos: [] },
      });
      await initialFrame.waitForSelector('input[aria-label="Todo title"]');
      expect(await initialFrame.$$('li')).toHaveLength(0);
      expect(
        await initialFrame.$$('[role="alert"], [role="status"]'),
      ).toHaveLength(0);
    } finally {
      await browser?.close();
      browser = undefined;
      if (app) {
        await killApp(app);
        app = undefined;
      }
      await isolated.cleanup();
    }
  });

  it('opens the federated card and adds a todo from the sandbox', async () => {
    await startDev(appDir);
    browser = await puppeteer.launch(sandboxedLaunchOptions);
    const page = await browser.newPage();
    await page.exposeFunction('forwardToolCall', (params: unknown) =>
      rpc(port, 'tools/call', params),
    );
    await openTestHost(page, port);
    const { tools } = await rpc(port, 'tools/list');
    const tool = tools.find(
      (tool: { name: string }) => tool.name === 'list_todos',
    );
    expect(tool?._meta.ui.resourceUri).toBe('ui://app/todos');
    const { contents } = await rpc(port, 'resources/read', {
      uri: tool._meta.ui.resourceUri,
    });
    const list = () =>
      rpc(port, 'tools/call', { name: tool.name, arguments: {} });
    const initial = await list();
    expect(initial.structuredContent).toEqual({ todos: [] });
    const mfFrame = await mountCard(page, { html: contents[0].text }, initial);
    await mfFrame.waitForSelector('input[aria-label="Todo title"]', {
      visible: true,
    });
    expect(await page.$eval('iframe', iframe => iframe.dataset.viewName)).toBe(
      'todos',
    );
    expect(
      await page.$eval('iframe', iframe =>
        JSON.parse(iframe.dataset.capabilities!),
      ),
    ).toEqual({
      availableDisplayModes: ['inline', 'fullscreen'],
      experimental: { fixture: { source: 'mf' } },
    });
    // The host allows script execution but not form submission.
    const title = 'Added from the card';
    await mfFrame.type('input[aria-label="Todo title"]', title);
    await mfFrame.locator('::-p-aria(Add todo)').click();
    await mfFrame.waitForFunction(
      title =>
        Array.from(document.querySelectorAll('li')).some(
          item => item.innerText === title,
        ),
      {},
      title,
    );
    expect((await list()).structuredContent.todos).toEqual([
      expect.objectContaining({ title, completed: false }),
    ]);
    await expectFederationManifest(mfFrame, port);
  });
});
