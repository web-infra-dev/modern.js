import { readFile } from 'node:fs/promises';
import path from 'node:path';
import puppeteer, { type Browser, type HTTPResponse } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

test('loads the app component through an async boundary and renders it in production', async () => {
  const { appDir, cleanup } = await createIsolatedTestApp(
    path.resolve(__dirname, '..'),
  );
  let server: Awaited<ReturnType<typeof modernServe>>;
  let browser: Browser | undefined;
  try {
    const build = await modernBuild(appDir);
    expect(build.code, build.stderr).toBe(0);

    const port = await getPort();
    server = await modernServe(appDir, port);
    browser = await puppeteer.launch({
      ...launchOptions,
      headless: 'shell',
      pipe: true,
      args:
        process.platform === 'darwin'
          ? [...launchOptions.args, '--single-process']
          : launchOptions.args,
    });
    const page = await browser.newPage();
    const scripts: HTTPResponse[] = [];
    page.on('response', response => {
      if (response.request().resourceType() === 'script') {
        scripts.push(response);
      }
    });

    await page.goto(`http://localhost:${port}`, { waitUntil: 'networkidle0' });
    const renderedText = await page.evaluate(() =>
      document.getElementById('root')?.innerText.trim(),
    );
    expect(renderedText).toBeTruthy();

    // Identify the actual app payload independently of chunk names and text.
    const appScripts = [];
    for (const script of scripts) {
      expect(script.ok(), script.url()).toBe(true);
      const { pathname } = new URL(script.url());
      const map = await readFile(
        path.join(appDir, 'dist', `${pathname}.map`),
        'utf8',
      );
      const { sources } = JSON.parse(map) as { sources: string[] };
      if (sources.some(source => source.endsWith('/src/App.tsx'))) {
        appScripts.push(script);
      }
    }
    expect(appScripts.length).toBeGreaterThan(0);
    for (const script of appScripts) {
      expect(script.request().initiator().type, script.url()).toBe('script');
    }
  } finally {
    try {
      await browser?.close();
    } finally {
      try {
        if (server) {
          await killApp(server);
        }
      } finally {
        await cleanup();
      }
    }
  }
});
