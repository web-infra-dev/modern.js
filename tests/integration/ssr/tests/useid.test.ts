import path from 'node:path';
import puppeteer, { type Page } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const fixture = path.resolve(__dirname, '../fixtures/ssr-useid');

function fieldAssociations(page: Page) {
  return page.$$eval('main section', sections =>
    sections.map(section => {
      const input = section.querySelector('input');
      const label = section.querySelector('label');
      const hint = section.querySelector('p');
      const id = input?.id;
      const description = input?.getAttribute('aria-describedby');
      return {
        id,
        description,
        name: label?.textContent,
        linkedLabel: Boolean(id && label?.control === input),
        linkedHint: Boolean(
          description && document.getElementById(description) === hint,
        ),
      };
    }),
  );
}

test('keeps server-rendered useId associations through client interaction', async () => {
  const app = await createIsolatedTestApp(fixture);
  let server: Awaited<ReturnType<typeof launchApp>> | undefined;
  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;

  try {
    const port = await getPort();
    server = await launchApp(app.appDir, port);
    const origin = `http://localhost:${port}`;
    browser = await puppeteer.launch(launchOptions);

    const reader = await browser.newPage();
    let serverAssociations: Awaited<ReturnType<typeof fieldAssociations>>;
    try {
      await reader.setJavaScriptEnabled(false);
      expect((await reader.goto(origin))?.status()).toBe(200);
      serverAssociations = await fieldAssociations(reader);
      expect(serverAssociations).toMatchObject([
        { name: 'Address', linkedLabel: true, linkedHint: true },
        { name: 'Postcode', linkedLabel: true, linkedHint: true },
      ]);
      expect(
        new Set(
          serverAssociations.flatMap(({ id, description }) => [
            id,
            description,
          ]),
        ).size,
      ).toBe(4);
    } finally {
      await reader.close();
    }

    const page = await browser.newPage();
    try {
      await page.evaluateOnNewDocument(() => {
        const observer = new MutationObserver(() => {
          const fields = [...document.querySelectorAll('main input')];
          if (fields.length === 2) {
            Object.defineProperty(document, 'originalDeliveryFields', {
              value: fields,
            });
            observer.disconnect();
          }
        });
        observer.observe(document, { childList: true, subtree: true });
      });
      expect((await page.goto(origin))?.status()).toBe(200);
      for (const [index, field] of serverAssociations.entries()) {
        const section = `main section:nth-of-type(${index + 1})`;
        await page.locator(`${section} button`).click();
        await page.waitForSelector(`${section} a[href]`, { visible: true });
        expect(
          await page.$eval(`${section} a`, el => el.getAttribute('href')),
        ).toBe(`#${field.id}`);
        await page.locator(`${section} label`).click();
        expect(await page.evaluate(() => document.activeElement?.id)).toBe(
          field.id,
        );
      }
      expect(await fieldAssociations(page)).toEqual(serverAssociations);
      expect(
        await page.$$eval('main input', inputs => {
          const original = (
            document as Document & { originalDeliveryFields?: Element[] }
          ).originalDeliveryFields;
          return (
            original?.length === inputs.length &&
            inputs.every((input, i) => input === original[i])
          );
        }),
      ).toBe(true);
    } finally {
      await page.close();
    }
  } finally {
    try {
      await browser?.close();
    } finally {
      try {
        if (server) await killApp(server);
      } finally {
        await app.cleanup();
      }
    }
  }
});
