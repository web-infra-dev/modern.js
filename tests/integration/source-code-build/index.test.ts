import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import puppeteer, { type Page } from 'puppeteer';
import {
  getPort,
  killApp,
  launchApp,
  launchOptions,
} from '../../utils/modernTestUtils';

rstest.setConfig({ testTimeout: 120_000 });

const appDir = path.join(__dirname, 'app');

async function withPage(run: (page: Page) => Promise<void>) {
  const port = await getPort();
  let output = '';
  const app = await launchApp(appDir, port, {
    onStdout: (message: string) => {
      output += message;
    },
  });
  try {
    // The dev server can fall back to another port after getPort releases it.
    const localUrl = () =>
      stripVTControlCharacters(output).match(
        /> Local:\s+(http:\/\/[^\s]+\/)/i,
      )?.[1];
    await expect.poll(localUrl).toBeDefined();
    const browser = await puppeteer.launch(launchOptions);
    try {
      const page = await browser.newPage();
      await page.goto(localUrl()!);
      await run(page);
    } finally {
      await browser.close();
    }
  } finally {
    await killApp(app);
  }
}

test('renders a workspace component and its transitive dependency from source', async () => {
  await withPage(async page => {
    await page.waitForSelector('main article', { visible: true });
    expect(await page.$eval('main h2', el => el.innerText)).toBe(
      'Card-Comp Title: App',
    );
    expect(await page.$eval('main article', el => el.innerText)).toBe(
      'CARD-COMP CONTENT:hello world',
    );
  });
});

test('hot-updates a workspace component without losing page input', async () => {
  const cardFile = path.join(__dirname, 'components/src/card/index.tsx');
  const original = await readFile(cardFile, 'utf8');
  const updatedTitle = 'Updated workspace card:';
  const notesSelector = 'input[name="notes"]';
  const notes = 'Unsaved note';
  let edited = false;

  try {
    await withPage(async page => {
      await page.waitForSelector('main h2', { visible: true });
      const heading = () =>
        page.evaluate(() => document.querySelector('main h2')?.textContent);
      expect(await heading()).toBe('Card-Comp Title: App');
      await page.type(notesSelector, notes);

      let reloaded = false;
      page.on('framenavigated', frame => {
        if (frame === page.mainFrame()) reloaded = true;
      });

      edited = true;
      await writeFile(
        cardFile,
        original.replace('Card-Comp Title:', updatedTitle),
      );

      await expect
        .poll(heading, { timeout: 10_000 })
        .toBe(`${updatedTitle} App`);
      expect(reloaded).toBe(false);
      expect(await page.$eval(notesSelector, el => el.value)).toBe(notes);
    });
  } finally {
    if (edited) await writeFile(cardFile, original);
  }
});
