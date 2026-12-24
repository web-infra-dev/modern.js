// Adapted from rstackjs/storybook-rsbuild's Modern.js e2e suite (v3.6.3, MIT).
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import { createRsbuild } from '@rsbuild/core';
import { afterEach, beforeEach, expect, test } from '@rstest/core';
import puppeteer from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
} from '../../../utils/modernTestUtils';

const fixture = path.resolve(__dirname, '..');
const storybook = createRequire(path.join(fixture, 'package.json')).resolve(
  'storybook/internal/bin/dispatcher',
);
const env = { ...process.env, CI: 'true', STORYBOOK_DISABLE_TELEMETRY: '1' };
let app: Awaited<ReturnType<typeof createIsolatedTestApp>>;

beforeEach(async () => {
  app = await createIsolatedTestApp(fixture, {
    prefix: 'modern-storybook-',
    exclude: ['storybook-static'],
  });
});

afterEach(async () => {
  await app?.cleanup();
});

function addButtonStory(componentImport: string) {
  return writeFile(
    path.join(app.appDir, 'src/Design.stories.js'),
    `import { Button } from '${componentImport}';
     export default { title: 'Design', component: Button };
     export const Preview = { args: { buttonLabel: 'New preview' } };`,
  );
}

test('renders component docs and hot-updates a newly added story', async () => {
  const port = await getPort();
  const url = `http://127.0.0.1:${port}`;
  const server = spawn(
    process.execPath,
    [
      storybook,
      'dev',
      '--ci',
      '--exact-port',
      '--no-open',
      '--host',
      '127.0.0.1',
      '-p',
      String(port),
    ],
    {
      cwd: app.appDir,
      env: { ...env, NODE_ENV: 'development' },
      stdio: 'inherit',
    },
  );
  const closed = once(server, 'exit');
  try {
    await Promise.race([
      closed.then(([code]) => {
        throw new Error(`Storybook exited with code ${code}`);
      }),
      expect
        .poll(async () => (await fetch(`${url}/index.json`)).ok, {
          timeout: 90_000,
          interval: 500,
        })
        .toBe(true),
    ]);
    const browser = await puppeteer.launch({ args: ['--no-sandbox'] });
    try {
      const page = await browser.newPage();
      await page.goto(`${url}/?path=/docs/components-button--docs`);
      const frame = await page.waitForFrame(frame =>
        frame.url().includes('/iframe.html'),
      );
      await frame.waitForFunction(
        () =>
          document.body.innerText.includes('Button') &&
          document.body.innerText.includes('buttonLabel'),
      );

      await addButtonStory('@components/Button');
      await expect
        .poll(
          async () =>
            (await (await fetch(`${url}/index.json`)).json()).entries[
              'design--preview'
            ],
          { timeout: 30_000 },
        )
        .toBeDefined();
      await page.goto(`${url}/iframe.html?id=design--preview&viewMode=story`);
      await expect
        .poll(() => page.$eval('#storybook-root', root => root.textContent), {
          timeout: 30_000,
        })
        .toContain('New preview');
      await page.evaluate(() => {
        document.documentElement.dataset.hmr = 'mounted';
      });
      const componentPath = path.join(app.appDir, 'src/Button.tsx');
      const component = await readFile(componentPath, 'utf8');
      await writeFile(
        componentPath,
        component.replace('{buttonLabel}', '{buttonLabel.toUpperCase()}'),
      );
      await expect
        .poll(() => page.$eval('#storybook-root', root => root.textContent), {
          timeout: 30_000,
        })
        .toContain('NEW PREVIEW');
      expect(
        await page.evaluate(() => document.documentElement.dataset.hmr),
      ).toBe('mounted');
    } finally {
      await browser.close();
    }
  } finally {
    if (server.exitCode === null && server.signalCode === null) {
      await killApp(server);
    }
    await closed;
  }
}, 180_000);

test('serves the built client story without changing the application output', async () => {
  const file = (name: string) => path.join(app.appDir, name);
  // The other environments still build and render a button if selected by mistake.
  await writeFile(
    file('src/HostButton.tsx'),
    `export function Button() { return <button>Host button</button> }`,
  );
  await addButtonStory('@preview-button');
  await mkdir(file('dist'));
  await writeFile(file('dist/sentinel.txt'), 'existing application build');
  await promisify(execFile)(process.execPath, [storybook, 'build'], {
    cwd: app.appDir,
    env: { ...env, NODE_ENV: 'production' },
    timeout: 240_000,
    maxBuffer: 10 * 1024 * 1024,
  }).catch(error => {
    throw new Error(`${error.message}\n${error.stdout}\n${error.stderr}`, {
      cause: error,
    });
  });
  expect(await readdir(file('dist'))).toEqual(['sentinel.txt']);
  expect(await readFile(file('dist/sentinel.txt'), 'utf8')).toBe(
    'existing application build',
  );
  const publishPath = '/reviews/42/';
  const host = await createRsbuild({
    cwd: file('storybook-static'),
    rsbuildConfig: {
      output: { distPath: { root: '.' } },
      server: {
        base: publishPath,
        host: '127.0.0.1',
        port: await getPort(),
        htmlFallback: false,
        publicDir: false,
        printUrls: false,
      },
    },
  });
  const { server, port } = await host.preview();
  try {
    const browser = await puppeteer.launch({ args: ['--no-sandbox'] });
    try {
      const page = await browser.newPage();
      const hostAssetRequests: string[] = [];
      page.on('request', request => {
        const { pathname } = new URL(request.url());
        if (pathname.includes('/host-only-')) hostAssetRequests.push(pathname);
      });
      await page.goto(
        `http://127.0.0.1:${port}${publishPath}?path=/story/design--preview`,
      );
      const preview = await page.waitForFrame(frame =>
        frame.url().includes('/iframe.html'),
      );
      const button = await preview.waitForSelector('#storybook-root button', {
        visible: true,
      });
      expect(await button!.evaluate(el => el.textContent?.trim())).toBe(
        'New preview',
      );
      expect(hostAssetRequests).toEqual([]);
    } finally {
      await browser.close();
    }
  } finally {
    await server.close();
  }
}, 300_000);
