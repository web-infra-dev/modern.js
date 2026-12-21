import puppeteer, { type Browser } from 'puppeteer';
import { launchOptions } from '../../../utils/modernTestUtils';

export async function withBrowser(check: (browser: Browser) => Promise<void>) {
  const browser = await puppeteer.launch({ ...launchOptions, headless: true });
  try {
    await check(browser);
  } finally {
    await browser.close();
  }
}

async function visitorPage(browser: Browser) {
  const page = await browser.newPage();
  // HeadlessChrome is classified as a crawler and gets all-ready HTML instead of the visitor stream.
  await page.setUserAgent(
    (await browser.userAgent()).replace('HeadlessChrome/', 'Chrome/'),
  );
  return page;
}

export async function openServerRenderedHome(browser: Browser, url: string) {
  const shell = await visitorPage(browser);
  await shell.setJavaScriptEnabled(false);
  const response = await shell.goto(url);
  expect(response?.status()).toBe(200);
  expect(await shell.evaluate(() => document.body.innerText)).toContain(
    'User info:',
  );
  return shell;
}

export async function expectHomeData(
  browser: Browser,
  origin: string,
  name: string,
) {
  const page = await visitorPage(browser);
  const url = new URL('/', origin);
  url.searchParams.set('name', name);
  expect((await page.goto(url.href))?.status()).toBe(200);
  const data = await page.waitForSelector('#data', { visible: true });
  expect(await data!.evaluate(el => el.textContent)).toBe(
    `name: ${name}, age: 18`,
  );
}

export async function expectHomeNavigation(browser: Browser, origin: string) {
  const page = await visitorPage(browser);
  expect((await page.goto(`${origin}/user`))?.status()).toBe(200);
  const home = await page.waitForSelector('#home-btn[data-hydrated="true"]');
  const destination = new URL('/?name=modernjs', origin);
  const marker = await page.evaluate(() => {
    const value = crypto.randomUUID();
    document.documentElement.dataset.visit = value;
    return value;
  });
  const [response] = await Promise.all([
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return (
        url.origin === origin &&
        url.pathname === destination.pathname &&
        url.searchParams.get('name') === destination.searchParams.get('name')
      );
    }),
    home!.click(),
  ]);
  expect(response.request().resourceType()).toBe('fetch');
  expect(response.status()).toBe(200);
  expect(response.headers()['content-type']).not.toMatch(/text\/html/i);
  const data = await page.waitForSelector('#data', { visible: true });
  expect(page.url()).toBe(destination.href);
  expect(
    await page.evaluate(() => document.documentElement.dataset.visit),
  ).toBe(marker);
  expect(await data!.evaluate(el => el.textContent)).toBe(
    'name: modernjs, age: 18',
  );
}
