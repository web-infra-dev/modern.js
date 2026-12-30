import { appendFile, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import spawn from 'cross-spawn';
import puppeteer, { type LaunchOptions } from 'puppeteer';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchOptions,
} from '../../../utils/modernTestUtils';

const missingDependency = './missing-entry-dependency';

async function withDevServer(
  appDir: string,
  visit: (port: number) => Promise<void>,
) {
  const port = await getPort();
  const server = spawn('pnpm', ['run', 'dev'], {
    cwd: appDir,
    env: { ...process.env, NODE_ENV: 'development', PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = new Promise<void>(resolve =>
    server.once('close', () => resolve()),
  );
  let output = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const collect = (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes(missingDependency)) reject(new Error(output));
        else if (/> Local:/i.test(output)) resolve();
      };
      server.stdout!.on('data', collect);
      server.stderr!.on('data', collect);
      server.once('error', reject);
      server.once('close', code =>
        reject(new Error(`Dev server exited (${code})\n${output}`)),
      );
      timer = setTimeout(
        () => reject(new Error(`Dev server did not start:\n${output}`)),
        30_000,
      );
    });
    await visit(port);
  } finally {
    clearTimeout(timer);
    if (server.pid && server.exitCode === null && server.signalCode === null)
      await killApp(server);
    await closed;
  }
  // A partial compilation can serve the selected pages while still reporting
  // an error in a different entry. Check both CLI streams through shutdown.
  expect(output).not.toContain(missingDependency);
}

export async function verifySelectedPages(
  fixture: string,
  pages: Record<string, string>,
  excluded: string[],
) {
  const { appDir, cleanup } = await createIsolatedTestApp(fixture);
  try {
    // With valid sources, the no-selection control can compile successfully.
    await withDevServer(appDir, async () => {
      expect((await readdir(path.join(appDir, 'dist/html'))).sort()).toEqual(
        Object.keys(pages).sort(),
      );
    });
    await rm(path.join(appDir, 'dist'), { recursive: true });

    for (const entry of excluded) {
      await appendFile(
        path.join(appDir, 'src', entry, 'App.tsx'),
        `\nimport '${missingDependency}';\n`,
      );
    }
    await withDevServer(appDir, async port => {
      const browser = await puppeteer.launch(launchOptions as LaunchOptions);
      try {
        const page = await browser.newPage();
        for (const [entry, heading] of Object.entries(pages)) {
          const response = await page.goto(`http://localhost:${port}/${entry}`);
          expect(response?.ok()).toBe(true);
          const title = await page.waitForSelector('h1', { visible: true });
          expect(await title?.evaluate(el => el.innerText)).toBe(heading);
        }
      } finally {
        await browser.close();
      }
    });
  } finally {
    await cleanup();
  }
}
