import { rm } from 'node:fs/promises';
import path from 'node:path';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import {
  getPort,
  killApp,
  launchOptions,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

const appDir = path.resolve(__dirname, '..');
let app: Awaited<ReturnType<typeof modernServe>>;
let browser: Browser;
let page: Page;
let url: string;

beforeAll(async () => {
  await rm(path.join(appDir, 'dist'), { recursive: true, force: true });
  const build = await modernBuild(appDir);
  expect(build.code, build.stderr || build.stdout).toBe(0);
  const port = await getPort();
  app = await modernServe(appDir, port);
  url = `http://127.0.0.1:${port}`;
  browser = await puppeteer.launch({ ...launchOptions, headless: true });
});

afterAll(async () => {
  try {
    await browser?.close();
  } finally {
    if (app) await killApp(app);
  }
});

beforeEach(async () => {
  page = await browser.newPage();
});

afterEach(async () => {
  await page?.close();
});

test('applies the configured Less theme color to the page', async () => {
  await page.goto(url, { waitUntil: 'load' });
  expect(await page.$eval('.less-box', el => getComputedStyle(el).color)).toBe(
    'rgb(40, 100, 160)',
  );
});

test('loads the Sass entry image instead of the partial image', async () => {
  await page.goto(url, { waitUntil: 'load' });
  const size = await page.$eval('.scss-box', async el => {
    const background = getComputedStyle(el).backgroundImage;
    const src = /^url\("(.+)"\)$/.exec(background)?.[1];
    if (!src) throw new Error(`Expected a background image, got ${background}`);
    const image = new Image();
    image.src = src;
    await image.decode();
    return [image.naturalWidth, image.naturalHeight];
  });
  // Both directories have a logo.svg: the entry's is 16×16, the partial's 8×24.
  expect(size).toEqual([16, 16]);
});

async function expectInlineLogo() {
  const logo = await page.$('button[aria-label="Select logo"] svg');
  if (!logo) throw new Error('Expected an inline SVG inside the logo button');
  const png = await logo.screenshot();
  const pixels = await page.evaluate(async bytes => {
    const image = await createImageBitmap(new Blob([Uint8Array.from(bytes)]));
    const ctx = new OffscreenCanvas(image.width, image.height).getContext(
      '2d',
    )!;
    ctx.drawImage(image, 0, 0);
    const rgb = (x: number, y: number) =>
      Array.from(ctx.getImageData(x, y, 1, 1).data.slice(0, 3));
    return {
      center: rgb(8, 8),
      top: rgb(8, 3),
      corner: rgb(2, 2),
      background: rgb(0, 2),
    };
  }, Array.from(png));
  // A filled circle has ink in the middle and near the top, not in its bounds' corner.
  expect(pixels.center).not.toEqual(pixels.background);
  expect(pixels.top).toEqual(pixels.center);
  expect(pixels.corner).toEqual(pixels.background);
}

test('renders the default SVG component on the server and after interaction', async () => {
  await page.setJavaScriptEnabled(false);
  const response = await page.goto(url, { waitUntil: 'load' });
  expect(response?.status()).toBe(200);
  await expectInlineLogo();

  await page.setJavaScriptEnabled(true);
  await page.reload({ waitUntil: 'load' });
  const button = 'button[aria-label="Select logo"]';
  await page.click(`${button}[aria-pressed="false"]`);
  await page.waitForSelector(`${button}[aria-pressed="true"]`);
  await expectInlineLogo();
});
