import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

const fixture = path.resolve(__dirname, '..');

async function expectHomepage(appDir: string) {
  const port = await getPort();
  const server = await modernServe(appDir, port);
  try {
    const browser = await puppeteer.launch({
      ...launchOptions,
      headless: true,
    });
    try {
      const page = await browser.newPage();
      const response = await page.goto(`http://127.0.0.1:${port}/`);
      expect(response?.status()).toBe(200);
      const heading = await page.waitForSelector('main h1', { visible: true });
      expect(await heading?.evaluate(element => element.innerText)).toBe(
        'Custom temporary directory example',
      );
    } finally {
      await browser.close();
    }
  } finally {
    await killApp(server);
  }
}

test('builds with the configured temporary directory and previews the homepage', async () => {
  const { appDir, cleanup } = await createIsolatedTestApp(fixture);
  try {
    const tempDir = path.join(appDir, 'node_modules', '.temp-dir');
    // The isolated copy can link an existing dependency-directory entry.
    fs.rmSync(tempDir, { recursive: true, force: true });
    expect(fs.lstatSync(tempDir, { throwIfNoEntry: false })).toBeUndefined();

    const build = await modernBuild(appDir);
    expect(build.code, build.stderr || build.stdout).toBe(0);
    // Check the directory before preview can create anything. Still check the
    // page when the directory assertion fails, so the two outcomes are separate.
    expect
      .soft(
        fs.lstatSync(tempDir, { throwIfNoEntry: false })?.isDirectory(),
        'Build should create the configured output.tempDir directory',
      )
      .toBe(true);

    await expectHomepage(appDir);
  } finally {
    await cleanup();
  }
});
