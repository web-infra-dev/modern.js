import path from 'node:path';
import os from 'node:os';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { stripVTControlCharacters } from 'node:util';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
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

async function mountCard(
  page: Page,
  source: { html: string } | { url: string },
  initialResult: unknown = { content: [], structuredContent: { todos: [] } },
) {
  await page.evaluate(
    ({ source, initialResult }) => {
      document.querySelector('iframe')?.remove();
      const iframe = document.createElement('iframe');
      iframe.setAttribute('sandbox', 'allow-scripts');
      window.onmessage = event => {
        if (event.source !== iframe.contentWindow) return;
        const message = event.data;
        if (message.method === 'ui/initialize') {
          iframe.dataset.cardName = message.params.appInfo.name;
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
              params: initialResult,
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
      if ('html' in source) iframe.srcdoc = source.html;
      else iframe.src = source.url;
      document.body.append(iframe);
    },
    { source, initialResult },
  );
  return page.waitForFrame(
    frame =>
      frame.parentFrame() === page.mainFrame() &&
      frame.url() === ('html' in source ? 'about:srcdoc' : source.url),
  );
}

async function openHost(browser: Browser, port: number) {
  const page = await browser.newPage();
  await page.setCacheEnabled(false);
  // Keep a real loopback origin without running the main application's scripts.
  await page.goto(`http://localhost:${port}/static/mf-manifest.json`);
  await page.setContent('<html><body></body></html>');
  return page;
}

describe('manifest-based MCP Apps', () => {
  let app: unknown;
  let port: number;
  let browser: Browser | undefined;
  afterEach(async () => {
    await browser?.close();
    browser = undefined;
    if (app) {
      await killApp(app);
      app = undefined;
    }
  });

  it('publishes usable and distinct production cards without running business code at build time', async () => {
    const build = await modernBuild(appDir, [], {
      env: { MCP_BUILD_ONLY: '1' },
    });
    expect(build.code, `${build.stdout}\n${build.stderr}`).toBe(0);
    port = await getPort();
    app = await modernServe(appDir, port);
    const origin = `http://localhost:${port}`;
    const tools = (await rpc(port, 'tools/list')).tools;
    for (const [toolName, uri] of [
      ['list_todos', 'ui://app/todos'],
      ['local_todos', 'ui://app/local'],
    ]) {
      const tool = tools.find(
        (tool: { name: string }) => tool.name === toolName,
      );
      expect(tool?._meta?.ui?.resourceUri).toBe(uri);
    }
    const list = () =>
      rpc(port, 'tools/call', { name: 'list_todos', arguments: {} });
    expect((await list()).structuredContent).toEqual({ todos: [] });
    const title = 'Production result delivered by the MCP service';
    const added = await rpc(port, 'tools/call', {
      name: 'add_todo',
      arguments: { title },
    });
    const result = await list();
    expect(result.structuredContent).toEqual({
      todos: [added.structuredContent.todo],
    });
    expect(added.structuredContent.todo).toMatchObject({
      title,
      completed: false,
    });
    expect(result._meta).toBeUndefined();

    const cards = [];
    for (const name of ['local', 'localAlt', 'todos']) {
      const uri = `ui://app/${name}`;
      const {
        contents: [resource],
      } = await rpc(port, 'resources/read', { uri });
      expect(resource).toMatchObject({
        uri,
        mimeType: 'text/html;profile=mcp-app',
      });
      expect(resource._meta.ui.csp.baseUriDomains).toContain(origin);
      cards.push({ name, html: resource.text as string });
    }
    browser = await puppeteer.launch({
      ...launchOptions,
      args: launchOptions.args.filter(arg => arg !== '--disable-web-security'),
    });
    const page = await openHost(browser, port);
    for (const { name, html } of cards) {
      const frame = await mountCard(page, { html }, result);
      await frame
        .waitForFunction(
          title =>
            Array.from(document.querySelectorAll('li')).some(
              row => row.textContent === title,
            ),
          { timeout: 15_000 },
          title,
        )
        .catch(async error => {
          const visible = await frame.evaluate(() => document.body.innerText);
          const initialized = await page.$eval(
            'iframe',
            iframe => iframe.dataset.cardName,
          );
          throw new Error(
            `Card ${name} did not render its result (initialized as ${initialized}): ${visible}`,
            { cause: error },
          );
        });
      expect(await frame.evaluate(() => document.baseURI)).toBe(`${origin}/`);
      expect(
        await page.$eval('iframe', iframe => iframe.dataset.cardName),
      ).toBe(name);
      const isLocal = name !== 'todos';
      expect(
        await frame.evaluate(() =>
          document.body.textContent?.includes('Local card initial label'),
        ),
      ).toBe(isLocal);
      const capabilities = await page.$eval('iframe', iframe =>
        JSON.parse(iframe.dataset.capabilities!),
      );
      expect(capabilities.experimental.fixture.source).toBe(
        isLocal ? 'local' : 'mf',
      );
    }
  });

  it('uses the printed stdio connector across a real development endpoint change', async () => {
    const isolated = await createIsolatedTestApp(appDir, {
      parentDir: path.resolve(appDir, '../..'),
    });
    const outside = await mkdtemp(path.join(os.tmpdir(), 'mcp-stdio-'));
    let bridge: ChildProcessWithoutNullStreams | undefined;
    let closed: Promise<{ code: number | null; error?: Error }> | undefined;
    let stderr = '';
    let stdout = '';
    type Connector = { command: string; args: string[] };
    async function startEndpoint(
      port: number,
      endpoint: string,
      restarted = false,
    ) {
      let output = '';
      app = await launchApp(
        isolated.appDir,
        port,
        { onStdout: (chunk: string) => (output += chunk) },
        {
          MCP_TEST_STDIO: '1',
          MCP_TEST_STDIO_ENDPOINT: endpoint,
          MCP_TEST_STDIO_RESTART: restarted ? '1' : undefined,
        },
      );
      const connectorText = () =>
        stripVTControlCharacters(output).match(
          /stdio connector:\s*(\{[\s\S]*?\r?\n\})/,
        )?.[1];
      await expect.poll(connectorText, { timeout: 15_000 }).toBeDefined();
      return JSON.parse(connectorText()!).mcpServers.app as Connector;
    }
    const protocolLines = () => stdout.split('\n').slice(0, -1);
    const listRequest = (id: number) =>
      `${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list' })}\n`;
    function expectTools(id: number, endpoint: string) {
      expect(JSON.parse(protocolLines()[id - 1]), stderr).toMatchObject({
        jsonrpc: '2.0',
        id,
        result: {
          tools: expect.arrayContaining([
            expect.objectContaining({
              name: 'list_todos',
              description: endpoint,
            }),
          ]),
        },
      });
    }
    async function listTools(id: number, endpoint: string) {
      bridge!.stdin.write(listRequest(id));
      await expect
        .poll(() => protocolLines().length, { timeout: 15_000 })
        .toBe(id);
      expectTools(id, endpoint);
    }
    try {
      const firstPort = await getPort();
      const first = await startEndpoint(firstPort, 'First development service');
      bridge = spawn(first.command, first.args, { cwd: outside });
      const child = bridge;
      child.stdout.setEncoding('utf8').on('data', chunk => (stdout += chunk));
      child.stderr.setEncoding('utf8').on('data', chunk => (stderr += chunk));
      closed = new Promise(resolve => {
        child.once('close', code => resolve({ code }));
        child.once('error', error => resolve({ code: null, error }));
      });
      await listTools(1, 'First development service');

      const stopping = once(app as ChildProcessWithoutNullStreams, 'exit');
      await killApp(app);
      await stopping;
      app = undefined;
      const secondPort = await getPort();
      expect(secondPort).not.toBe(firstPort);
      const second = await startEndpoint(
        secondPort,
        'Second development service',
        true,
      );
      expect((await rpc(secondPort, 'tools/list')).tools).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'list_todos',
            description: 'Second development service',
          }),
        ]),
      );
      await listTools(2, 'Second development service');
      expect(second).toEqual(first);

      child.stdin.end(listRequest(3));
      expect(await closed, stderr).toEqual({ code: 0 });
      expect(stdout.endsWith('\n')).toBe(true);
      expect(protocolLines()).toHaveLength(3);
      expectTools(3, 'Second development service');
    } finally {
      bridge?.kill();
      await closed;
      try {
        if (app) {
          await killApp(app);
          app = undefined;
        }
      } finally {
        await isolated.cleanup();
        await rm(outside, { recursive: true, force: true });
      }
    }
  });

  it('rejects a misplaced tools declaration in the views configuration', async () => {
    const isolated = await createIsolatedTestApp(appDir, {
      parentDir: path.resolve(appDir, '../..'),
    });
    try {
      const views = JSON.parse(
        await readFile(path.join(isolated.appDir, 'mcp-views.json'), 'utf8'),
      );
      await writeFile(
        path.join(isolated.appDir, 'invalid-mcp-views.json'),
        JSON.stringify({ ...views, tools: [] }),
      );
      const build = await modernBuild(isolated.appDir, [], {
        rejectOnCompileError: false,
        env: {
          MCP_BUILD_ONLY: '1',
          MCP_TEST_VIEWS: './invalid-mcp-views.json',
        },
      });
      const output = `${build.stdout}\n${build.stderr}`;
      expect(build.code, output).toBeGreaterThan(0);
      expect(output).toContain('Unknown MCP views option: tools');
    } finally {
      await isolated.cleanup();
    }
  });

  it.each([
    {
      name: 'normalized collision',
      names: ['sales_report', 'sales/report'],
      repaired: ['sales_report', 'sales/summary'],
      error: 'generate the same entry mcp-ui-sales-report',
    },
    {
      name: 'case collision',
      names: ['todos', 'Todos'],
      repaired: ['todos', 'TodosAlt'],
      error: 'generate the same entry mcp-ui-todos',
    },
    {
      name: 'empty normalized name',
      names: ['---'],
      repaired: ['a'],
      error: 'must normalize to 1-48',
    },
    {
      name: 'overlong normalized name',
      names: ['a'.repeat(49)],
      repaired: ['a'.repeat(48)],
      error: 'must normalize to 1-48',
    },
    {
      name: 'application entry collision',
      names: ['local'],
      repaired: ['localAlt'],
      error: 'MCP entry conflicts with application entry: mcp-ui-local',
    },
  ])(
    'rejects $name in normal and inline builds',
    async ({ name, names, repaired, error }) => {
      const isolated = await createIsolatedTestApp(appDir, {
        parentDir: path.resolve(appDir, '../..'),
      });
      const input = (names: string[]) =>
        JSON.stringify({
          views: Object.fromEntries(
            names.map(view => [view, './src/components/LocalTodos.tsx']),
          ),
        });
      try {
        await writeFile(
          path.join(isolated.appDir, 'invalid-mcp-views.json'),
          input(names),
        );
        await writeFile(
          path.join(isolated.appDir, 'repaired-mcp-views.json'),
          input(repaired),
        );
        for (const inline of [false, true]) {
          const build = await modernBuild(isolated.appDir, [], {
            rejectOnCompileError: false,
            env: {
              MCP_BUILD_ONLY: '1',
              MCP_TEST_APP_ENTRY_COLLISION:
                name === 'application entry collision' ? '1' : '',
              MCP_TEST_INLINE: inline ? '1' : '',
              MCP_TEST_VIEWS: './invalid-mcp-views.json',
              MCP_TEST_FIXED_VIEWS: './repaired-mcp-views.json',
            },
          });
          const output = `${build.stdout}\n${build.stderr}`;
          expect(build.code, output).toBeGreaterThan(0);
          expect(output).toContain(error);
          expect(output).toContain('Rename');
        }
      } finally {
        await isolated.cleanup();
      }
    },
  );

  it('delivers the deployed MF address and scopes the remote CSP to its resource', async () => {
    const isolated = await createIsolatedTestApp(appDir);
    try {
      const views = JSON.parse(
        await readFile(path.join(isolated.appDir, 'mcp-views.json'), 'utf8'),
      );
      const remote = new URL('https://ui.example/mf-manifest.json');
      const csp = {
        resourceDomains: ['https://images.example'],
        connectDomains: ['https://api.example'],
      };
      await writeFile(
        path.join(isolated.appDir, 'deployed-mcp-views.json'),
        JSON.stringify({ ...views, remote: remote.href, csp }),
      );
      await writeFile(
        path.join(isolated.appDir, 'same-app-mcp-views.json'),
        JSON.stringify({ ...views, csp }),
      );
      const build = await modernBuild(isolated.appDir, [], {
        env: {
          MCP_BUILD_ONLY: '1',
          MCP_TEST_VIEWS: './deployed-mcp-views.json',
          MCP_TEST_LOCAL_REMOTE_VIEWS: './same-app-mcp-views.json',
        },
      });
      expect(build.code, `${build.stdout}\n${build.stderr}`).toBe(0);

      port = await getPort();
      app = await modernServe(isolated.appDir, port);
      const local = (
        await rpc(port, 'resources/read', { uri: 'ui://app/local' })
      ).contents[0];
      const mf = (await rpc(port, 'resources/read', { uri: 'ui://app/todos' }))
        .contents[0];
      for (const resource of [local, mf]) {
        expect(resource.mimeType).toBe('text/html;profile=mcp-app');
        expect(resource.text).toMatch(/<html\b/i);
        expect(resource._meta.ui.csp).toMatchObject({
          resourceDomains: expect.arrayContaining(csp.resourceDomains),
          connectDomains: expect.arrayContaining(csp.connectDomains),
        });
      }
      for (const key of ['resourceDomains', 'connectDomains'] as const) {
        expect(local._meta.ui.csp[key]).not.toContain(remote.origin);
        expect(mf._meta.ui.csp[key]).toContain(remote.origin);
      }

      const output = path.join(isolated.appDir, 'dist/mcp-apps');
      const manifest = JSON.parse(
        await readFile(path.join(output, 'ui-manifest.json'), 'utf8'),
      );
      expect(manifest.version).toBe(1);
      const localView = manifest.views.local;
      const mfView = manifest.views.todos;
      for (const view of [localView, mfView]) {
        expect(view.ui.csp).toMatchObject({
          resourceDomains: expect.arrayContaining(csp.resourceDomains),
          connectDomains: expect.arrayContaining(csp.connectDomains),
        });
      }
      expect(mfView.expose).toBe('./Todos');
      const remoteOutput = manifest.remotes[mfView.remote];
      expect(remoteOutput.entry).toBe(remote.href);
      for (const file of [localView.html, remoteOutput.shell]) {
        expect(file).toMatch(/^\.\/ui\/.+\.html$/);
        expect(await readFile(path.join(output, file), 'utf8')).toMatch(
          /<html\b/i,
        );
      }
      expect(localView.html).not.toBe(remoteOutput.shell);
    } finally {
      try {
        if (app) {
          await killApp(app);
          app = undefined;
        }
      } finally {
        await isolated.cleanup();
      }
    }
  });

  it('maps the readable component entry without changing the resource URI', async () => {
    const isolated = await createIsolatedTestApp(appDir);
    const route = '/people/mcp-apps/app-123/todos';
    try {
      const build = await modernBuild(isolated.appDir, [], {
        env: { MCP_BUILD_ONLY: '1', MCP_TEST_CUSTOM_ROUTE: route },
      });
      expect(build.code, `${build.stdout}\n${build.stderr}`).toBe(0);
      port = await getPort();
      app = await modernServe(isolated.appDir, port, {
        env: {
          NODE_ENV: 'production',
          PORT: port,
          MCP_TEST_CUSTOM_ROUTE: route,
        },
      });
      browser = await puppeteer.launch({
        ...launchOptions,
        args: launchOptions.args.filter(
          arg => arg !== '--disable-web-security',
        ),
      });
      const page = await openHost(browser, port);
      const expectCard = async (
        source: Parameters<typeof mountCard>[1],
        name: string,
      ) => {
        const frame = await mountCard(page, source);
        await frame.waitForFunction(() =>
          document.body.textContent?.includes('Local card initial label'),
        );
        expect(
          await page.$eval('iframe', iframe => iframe.dataset.cardName),
        ).toBe(name);
      };
      const uri = 'ui://app/local';
      const {
        contents: [resource],
      } = await rpc(port, 'resources/read', { uri });
      expect(resource.uri).toBe(uri);
      // Keep this assertion before the custom route so OFF must still serve the card.
      await expectCard({ html: resource.text }, 'local');
      const origin = `http://localhost:${port}`;
      await expectCard({ url: `${origin}/mcp-ui-localalt` }, 'localAlt');
      const response = await fetch(`${origin}${route}`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/html');
      await expectCard({ url: `${origin}${route}` }, 'local');
    } finally {
      try {
        await browser?.close();
        browser = undefined;
        if (app) {
          await killApp(app);
          app = undefined;
        }
      } finally {
        await isolated.cleanup();
      }
    }
  });

  it('isolates each tool result in the local resource card', async () => {
    const isolated = await createIsolatedTestApp(appDir);
    try {
      const viewsPath = path.join(isolated.appDir, 'mcp-views.json');
      const configuration = JSON.parse(await readFile(viewsPath, 'utf8'));
      // Keep both tool resources available, without building any unrelated MF assets.
      configuration.views.todos = './src/components/Todos.tsx';
      await writeFile(viewsPath, JSON.stringify(configuration));
      const publicDir = path.join(isolated.appDir, 'public');
      await mkdir(publicDir, { recursive: true });
      await writeFile(
        path.join(publicDir, 'mcp-test-host.html'),
        '<!doctype html><html><body></body></html>',
      );
      port = await getPort();
      app = await launchApp(
        isolated.appDir,
        port,
        {},
        { MCP_TEST_LOCAL_LIFECYCLE: '1' },
      );
      const {
        contents: [resource],
      } = await rpc(port, 'resources/read', { uri: 'ui://app/local' });
      browser = await puppeteer.launch({
        ...launchOptions,
        args: launchOptions.args.filter(
          arg => arg !== '--disable-web-security',
        ),
      });
      const page = await browser.newPage();
      const host = await page.goto(
        `http://localhost:${port}/mcp-test-host.html`,
      );
      expect(host?.status()).toBe(200);
      const initialFrame = await mountCard(page, { html: resource.text });
      await initialFrame.waitForSelector('input[aria-label="Todo title"]');
      expect(
        await page.$eval('iframe', iframe => iframe.dataset.cardName),
      ).toBe('local');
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
        [
          'tool-input',
          {
            arguments: {
              todos: [
                {
                  id: 'input',
                  title: 'Input is not a result',
                  completed: false,
                },
              ],
            },
          },
          '',
        ],
      ] as const) {
        // Start each call with an unmounted view, then render a successful result.
        await notify('tool-input', { arguments: {} });
        await initialFrame.waitForFunction(
          () => !document.querySelector('section'),
        );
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
          {},
          status,
        );
        const text = await initialFrame.evaluate(
          () => document.body.textContent,
        );
        expect(text).not.toContain(previousTitle);
        expect(text).not.toContain(errorTitle);
        expect(text).not.toContain('Input is not a result');
      }
      await notify('tool-result', {
        content: [],
        structuredContent: { todos: [] },
      });
      await initialFrame.waitForSelector('input[aria-label="Todo title"]');
      expect(await initialFrame.$$('li')).toHaveLength(0);
      expect(
        await initialFrame.$('[role="alert"], [role="status"]'),
      ).toBeNull();
    } finally {
      try {
        try {
          await browser?.close();
        } finally {
          browser = undefined;
          if (app) {
            await killApp(app);
            app = undefined;
          }
        }
      } finally {
        await isolated.cleanup();
      }
    }
  });

  it('rebuilds the shared dependency for both local cards and the component page', async () => {
    const isolated = await createIsolatedTestApp(appDir);
    try {
      port = await getPort();
      app = await launchApp(isolated.appDir, port);
      browser = await puppeteer.launch({
        ...launchOptions,
        args: launchOptions.args.filter(
          arg => arg !== '--disable-web-security',
        ),
      });
      let page = await openHost(browser, port);
      const origin = `http://localhost:${port}`;
      const pageUrl = `${origin}/mcp-ui-local`;
      const names = ['local', 'localAlt'];
      const initial = 'Local card initial label';
      const updated = 'Local card updated label';
      const read = async (name: string) => {
        const uri = `ui://app/${name}`;
        const {
          contents: [resource],
        } = await rpc(port, 'resources/read', { uri });
        expect(resource.uri).toBe(uri);
        return resource;
      };
      const visible = async (source: Parameters<typeof mountCard>[1]) => {
        const frame = await mountCard(page, source);
        await frame.waitForSelector('input[aria-label="Todo title"]');
        await page.waitForNetworkIdle();
        return frame.evaluate(() => document.body.innerText);
      };
      for (const name of names) {
        expect(await visible({ html: (await read(name)).text })).toContain(
          initial,
        );
        expect(
          await page.$eval('iframe', iframe => iframe.dataset.cardName),
        ).toBe(name);
      }
      const labelPath = path.join(
        isolated.appDir,
        'src/components/local-label.ts',
      );
      const source = await readFile(labelPath, 'utf8');
      // This contract covers a fresh read, not HMR of a mounted card.
      await page.close();
      await writeFile(labelPath, source.replace(initial, updated));
      page = await openHost(browser, port);
      for (const name of names) {
        await expect
          .poll(
            async () => {
              const text = await visible({ html: (await read(name)).text });
              return {
                updated: text.includes(updated),
                stale: text.includes(initial),
              };
            },
            { timeout: 24_000 },
          )
          .toEqual({ updated: true, stale: false });
        expect(
          await page.$eval('iframe', iframe => iframe.dataset.cardName),
        ).toBe(name);
      }
      const currentResource = await read('local');
      const currentPage = await fetch(pageUrl);
      expect(currentPage.status).toBe(200);
      const scripts = (html: string, base: string) =>
        Array.from(
          html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g),
          match => new URL(match[1], base).href,
        ).sort();
      const assets = scripts(currentResource.text, origin);
      expect(assets.length).toBeGreaterThan(0);
      expect(assets).toEqual(scripts(await currentPage.text(), pageUrl));
      expect(await visible({ url: pageUrl })).toContain(updated);
      expect(currentResource._meta.ui.csp.connectDomains).toContain(
        `ws://localhost:${port}`,
      );
    } finally {
      try {
        try {
          await browser?.close();
        } finally {
          browser = undefined;
          if (app) {
            await killApp(app);
            app = undefined;
          }
        }
      } finally {
        await isolated.cleanup();
      }
    }
  });

  const mountLegacyMfCard = (page: Page, html: string) =>
    mountCard(page, { html });

  it('opens the same-app MF card in the host and adds a todo', async () => {
    port = await getPort();
    app = await launchApp(appDir, port);
    browser = await puppeteer.launch({
      ...launchOptions,
      args: launchOptions.args.filter(arg => arg !== '--disable-web-security'),
    });
    const page = await openHost(browser, port);
    await page.exposeFunction('forwardToolCall', (params: unknown) =>
      rpc(port, 'tools/call', params),
    );
    const mountCard = mountLegacyMfCard;
    const remote = await rpc(port, 'resources/read', { uri: 'ui://app/todos' });
    expect(remote.contents[0].text).toContain('modern-mcp-config');
    const mfFrame = await mountCard(page, remote.contents[0].text);
    await mfFrame.waitForSelector('input[aria-label="Todo title"]');
    // Hosts sandbox cards without allow-forms, so adding must not submit a form.
    await mfFrame.type('input[aria-label="Todo title"]', 'Added from the card');
    await mfFrame.click('button');
    await mfFrame.waitForFunction(() =>
      document.body.textContent?.includes('Added from the card'),
    );
    expect(
      await page.$eval('iframe', iframe =>
        JSON.parse(iframe.dataset.capabilities!),
      ),
    ).toEqual({
      availableDisplayModes: ['inline', 'fullscreen'],
      experimental: { fixture: { source: 'mf' } },
    });
  });
});
