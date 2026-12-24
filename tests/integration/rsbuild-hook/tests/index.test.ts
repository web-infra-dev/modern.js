import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import puppeteer, { type LaunchOptions } from 'puppeteer';
import {
  createIsolatedTestApp,
  launchOptions,
  modernBuild,
} from '../../../utils/modernTestUtils';
import manifest from '../package.json';

let app: Awaited<ReturnType<typeof createIsolatedTestApp>>;
let entry: { title: string; titleCount: number; scripts: string[] };

beforeAll(async () => {
  app = await createIsolatedTestApp(path.resolve(__dirname, '..'));
  const build = await modernBuild(app.appDir);
  expect(build.code, `${build.stdout}\n${build.stderr}`).toBe(0);
  const html = await readFile(
    path.join(app.appDir, 'dist/html/index/index.html'),
    'utf8',
  );
  const browser = await puppeteer.launch(launchOptions as LaunchOptions);
  try {
    const page = await browser.newPage();
    entry = await page.evaluate(source => {
      const doc = new DOMParser().parseFromString(source, 'text/html');
      return {
        title: doc.title,
        titleCount: doc.getElementsByTagNameNS(
          doc.documentElement.namespaceURI,
          'title',
        ).length,
        scripts: Array.from(doc.querySelectorAll('script[src]'), script =>
          script.getAttribute('src')!,
        ),
      };
    }, html);
  } finally {
    await browser.close();
  }
});

afterAll(async () => {
  await app?.cleanup();
});

test('publishes only the plugin title in the entry HTML', () => {
  expect(entry.title).toBe(manifest.name);
  expect(entry.titleCount).toBe(1);
});

test('publishes the entry and its scripts under the final release path', async () => {
  expect(entry.scripts).toContain('/releases/v1/web/scripts/index.bundle.js');
  for (const src of entry.scripts) {
    expect(src).toMatch(/^\/releases\/v1\/web\/scripts\/[^/]+\.bundle\.js$/);
    const file = await stat(path.join(app.appDir, 'dist', src));
    expect(file.isFile(), src).toBe(true);
    expect(file.size, src).toBeGreaterThan(0);
  }
});
