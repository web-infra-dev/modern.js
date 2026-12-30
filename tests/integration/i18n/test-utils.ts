import type { Browser, Page } from 'puppeteer';

export async function newCleanPage(
  browser: Browser,
  origin: string,
  acceptLanguage = 'en-US,en;q=0.9',
): Promise<Page> {
  const page = await browser.newPage();
  const client = await page.createCDPSession();
  await client.send('Storage.clearDataForOrigin', {
    origin,
    storageTypes: 'all',
  });
  await client.detach();
  await page.setExtraHTTPHeaders({ 'Accept-Language': acceptLanguage });
  return page;
}

export async function waitForText(
  page: Page,
  selector: string,
  expectedText: string,
  timeout?: number,
): Promise<void> {
  await page.waitForFunction(
    (sel, text) => document.querySelector(sel)?.textContent?.trim() === text,
    timeout === undefined ? {} : { timeout },
    selector,
    expectedText,
  );
}

export async function waitForTextIncludes(
  page: Page,
  selector: string,
  expectedText: string,
  timeout?: number,
): Promise<void> {
  await page.waitForFunction(
    (sel, text) =>
      document.querySelector(sel)?.textContent?.includes(text) ?? false,
    timeout === undefined ? {} : { timeout },
    selector,
    expectedText,
  );
}

export async function waitForPath(
  page: Page,
  pathname: string,
  timeout?: number,
): Promise<void> {
  await page.waitForFunction(
    path => window.location.pathname === path,
    timeout === undefined ? {} : { timeout },
    pathname,
  );
}

export async function clickUntilText(
  page: Page,
  buttonSelector: string,
  selector: string,
  expectedText: string,
  timeout = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeout;
  let lastError: unknown;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    try {
      await page.click(buttonSelector);
      await page.waitForFunction(
        (sel, text) =>
          document.querySelector(sel)?.textContent?.trim() === text,
        { timeout: Math.min(2_000, remaining) },
        selector,
        expectedText,
      );
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`Timed out waiting for ${selector} to show ${expectedText}`);
}

export async function waitForIdle(page: Page): Promise<void> {
  try {
    await page.waitForNetworkIdle({ idleTime: 500, timeout: 5_000 });
  } catch {
    // Navigation or a failing assertion may leave no idle window.
  }
}

export async function sameDocument(
  page: Page,
  action: () => Promise<void>,
): Promise<boolean> {
  const documentHandle = await page.evaluateHandle(() => window.document);
  try {
    await action();
    return await documentHandle.evaluate(node => node === window.document);
  } finally {
    await documentHandle.dispose();
  }
}
