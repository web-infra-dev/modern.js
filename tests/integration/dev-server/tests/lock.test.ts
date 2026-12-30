import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
  modernBuild,
  runModernCommand,
  runModernCommandDev,
} from '../../../utils/modernTestUtils';

rstest.setConfig({ testTimeout: 1000 * 60 * 3, hookTimeout: 1000 * 60 * 3 });

const sourceDir = path.resolve(__dirname, '..');
const modernBin = path.resolve(
  __dirname,
  '../../../node_modules/@modern-js/app-tools/bin/modern.js',
);

const spawnWatchBuild = (
  appDir: string,
  env: Record<string, string> = {},
): Promise<any> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [modernBin, 'build', '--watch'], {
      cwd: appDir,
      env: { ...process.env, NODE_ENV: 'production', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let settled = false;
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (!settled && /built in/i.test(output)) {
        settled = true;
        resolve(child);
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('error', err => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    child.once('close', code => {
      if (!settled) {
        settled = true;
        reject(new Error(`watch build exited early (${code}):\n${output}`));
      }
    });
  });

const runDevCapture = (
  appDir: string,
  args: string[],
  env: Record<string, string> = {},
): Promise<{
  child?: any;
  output: string;
  exited: boolean;
  code: number | null;
}> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [modernBin, ...args], {
      cwd: appDir,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let settled = false;
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (!settled && /Local:\s+http/i.test(output)) {
        settled = true;
        resolve({ child, output, exited: false, code: null });
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('error', err => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    child.once('close', code => {
      if (!settled) {
        settled = true;
        resolve({ output, exited: true, code });
      }
    });
  });

describe('command lock end-to-end', () => {
  test('default warn mode logs structured warning on duplicate dev without breaking, and strict mode rejects before cleanup', async () => {
    const { appDir, cleanup } = await createIsolatedTestApp(sourceDir);
    let firstDev: any;
    let warnDev: any;
    try {
      const port = await getPort();
      firstDev = await launchApp(appDir, port);

      // Write a marker in dist to verify strict rejection never cleans it.
      const markerPath = path.join(appDir, 'dist', 'keep-me.txt');
      fs.writeFileSync(markerPath, 'alive');

      // 1. Strict mode rejects duplicate dev on the same port before cleanup.
      const strictAttempt = await runDevCapture(appDir, ['dev'], {
        PORT: String(port),
        MODERN_LOCK_MODE: 'strict',
      });
      expect(strictAttempt.exited).toBe(true);
      expect(strictAttempt.code).not.toBe(0);
      expect(strictAttempt.output).toMatch(/EDEV_SERVER_RUNNING/);
      expect(fs.readFileSync(markerPath, 'utf-8')).toBe('alive');

      // Existing dev server is still serving HTTP 200.
      const res = await fetch(`http://127.0.0.1:${port}`);
      expect(res.status).toBe(200);

      // 2. Default warn mode prints warning and starts without failing.
      const warnAttempt = await runDevCapture(appDir, ['dev'], {
        PORT: String(await getPort()),
      });
      warnDev = warnAttempt.child;
      expect(warnAttempt.exited).toBe(false);
      expect(warnAttempt.output).toMatch(/EDEV_SERVER_RUNNING/);
      expect(warnAttempt.output).toMatch(/output\.lockDistPath = 'strict'/);
    } finally {
      if (warnDev) await killApp(warnDev, true);
      if (firstDev) await killApp(firstDev, true);
      await cleanup();
    }
  });

  test('strict mode blocks build during dev, allows compound --help, and succeeds after dev stops', async () => {
    const { appDir, cleanup } = await createIsolatedTestApp(sourceDir);
    let app: any;
    try {
      app = await launchApp(appDir, await getPort());
      const markerPath = path.join(appDir, 'dist', 'dev-marker.txt');
      fs.writeFileSync(markerPath, 'intact');

      // Compound --help must skip lock and preserve dist.
      const helpRes = await runModernCommand(
        ['dev', '--config', 'modern.config.ts', '--help'],
        {
          cwd: appDir,
          stdout: true,
          stderr: true,
          env: { MODERN_LOCK_MODE: 'strict' },
        },
      );
      expect(helpRes.code).toBe(0);
      expect(`${helpRes.stdout}${helpRes.stderr}`).toContain('--config');
      expect(fs.readFileSync(markerPath, 'utf-8')).toBe('intact');

      // Strict build while dev is running fails fast without deleting dev's dist.
      const blocked = await modernBuild(appDir, [], {
        env: { MODERN_LOCK_MODE: 'strict' },
      });
      expect(blocked.code).not.toBe(0);
      expect(`${blocked.stdout}${blocked.stderr}`).toMatch(
        /EBUILD_BLOCKED_BY_DEV/,
      );
      expect(fs.readFileSync(markerPath, 'utf-8')).toBe('intact');

      await killApp(app);
      app = undefined;

      const ok = await modernBuild(appDir, [], {
        env: { MODERN_LOCK_MODE: 'strict' },
      });
      expect(ok.code).toBe(0);
    } finally {
      if (app) await killApp(app, true);
      await cleanup();
    }
  });

  test('strict mode allows isolated dev servers and blocks builds during build --watch', async () => {
    const { appDir, cleanup } = await createIsolatedTestApp(sourceDir);
    let firstDev: any;
    let secondDev: any;
    let watcher: any;
    try {
      firstDev = await launchApp(appDir, await getPort(), {
        env: { MODERN_LOCK_MODE: 'strict' },
      });

      const isolatedConfig = 'modern.isolated.config.ts';
      fs.writeFileSync(
        path.join(appDir, isolatedConfig),
        `import { appTools, defineConfig } from '@modern-js/app-tools';
export default defineConfig({
  plugins: [appTools()],
  output: { tempDir: 'tmp-sg', distPath: { root: 'dist-sg' } },
});
`,
      );
      const marker = path.join(appDir, 'dist', 'first-dev.txt');
      fs.writeFileSync(marker, 'intact');
      const secondPort = await getPort();
      secondDev = await runModernCommandDev(
        ['start', '--config', isolatedConfig],
        undefined,
        {
          cwd: appDir,
          env: {
            PORT: String(secondPort),
            MODERN_LOCK_MODE: 'strict',
          },
        },
      );

      expect(fs.readFileSync(marker, 'utf8')).toBe('intact');
      expect((await fetch(`http://127.0.0.1:${secondPort}`)).status).toBe(200);
      await killApp(secondDev);
      secondDev = undefined;
      await killApp(firstDev);
      firstDev = undefined;

      // build --watch holds a persistent exclusive lock in strict mode.
      watcher = await spawnWatchBuild(appDir, {
        MODERN_LOCK_MODE: 'strict',
      });
      const blocked = await modernBuild(appDir, [], {
        env: { MODERN_LOCK_MODE: 'strict' },
      });
      expect(blocked.code).not.toBe(0);
      expect(`${blocked.stdout}${blocked.stderr}`).toMatch(
        /EBUILD_IN_PROGRESS/,
      );
    } finally {
      if (watcher) await killApp(watcher, true);
      if (secondDev) await killApp(secondDev, true);
      if (firstDev) await killApp(firstDev, true);
      await cleanup();
    }
  });

  test('strict mode queues overlapping finite builds and succeeds under performance.parallelBuild', async () => {
    const { appDir, cleanup } = await createIsolatedTestApp(sourceDir);
    try {
      // 1. Two overlapping builds in strict mode queue and both finish with code 0.
      const [first, second] = await Promise.all([
        modernBuild(appDir, [], {
          env: {
            MODERN_LOCK_MODE: 'strict',
            MODERN_DEV_LOCK_QUEUE_POLL_MS: '100',
          },
        }),
        modernBuild(appDir, [], {
          env: {
            MODERN_LOCK_MODE: 'strict',
            MODERN_DEV_LOCK_QUEUE_POLL_MS: '100',
          },
        }),
      ]);
      expect(first.code).toBe(0);
      expect(second.code).toBe(0);
      expect(
        `${first.stdout}${first.stderr}${second.stdout}${second.stderr}`,
      ).toMatch(/waiting for build/i);

      // 2. Enable SSR + performance.parallelBuild in isolated copy: forked worker
      //    skips independent locking and parent holds & releases the build lock cleanly.
      const parallelConfigPath = path.join(appDir, 'modern.parallel.config.ts');
      fs.writeFileSync(
        parallelConfigPath,
        `import { appTools, defineConfig } from '@modern-js/app-tools';
export default defineConfig({
  plugins: [appTools()],
  server: { ssr: { mode: 'string' } },
  output: { lockDistPath: 'strict' },
  performance: { parallelBuild: true },
});
`,
      );
      const parallelRes = await modernBuild(appDir, [
        '--config',
        'modern.parallel.config.ts',
      ]);
      expect(
        parallelRes.code,
        `${parallelRes.stdout}\n${parallelRes.stderr}`,
      ).toBe(0);
      expect(`${parallelRes.stdout}${parallelRes.stderr}`).toMatch(
        /Compiling the server environment in a worker process/i,
      );
      // Lock directory should have no lingering lock file after parent finishes.
      const lockDir = path.join(
        appDir,
        'node_modules',
        '.cache',
        'modern-js',
        'locks',
        'v1',
      );
      const remainingLocks = fs.existsSync(lockDir)
        ? fs.readdirSync(lockDir).filter(f => f.endsWith('.lock'))
        : [];
      expect(remainingLocks).toEqual([]);

      // 3. Early main-build failure under performance.parallelBuild must abort
      //    the forked worker and release the build lock cleanly before exit.
      const failingParallelConfigPath = path.join(
        appDir,
        'modern.parallel-fail.config.ts',
      );
      const workerMarker = path.join(appDir, 'server-worker.pid');
      fs.writeFileSync(
        failingParallelConfigPath,
        `import { appTools, defineConfig } from '@modern-js/app-tools';
export default defineConfig({
  plugins: [appTools()],
  server: { ssr: { mode: 'string' } },
  output: { lockDistPath: 'strict' },
  performance: { parallelBuild: true },
  builderPlugins: [
    {
      name: 'fail-client-compile',
      setup(api) {
        api.onBeforeEnvironmentCompile(async ({ environment }) => {
          const fs = await import('node:fs');
          const marker = ${JSON.stringify(workerMarker)};
          if (environment.name === 'server') {
            fs.writeFileSync(marker, String(process.pid));
            await new Promise(resolve => setTimeout(resolve, 15000));
          }
          if (environment.name === 'client') {
            const deadline = Date.now() + 10000;
            while (!fs.existsSync(marker) && Date.now() < deadline) {
              await new Promise(resolve => setTimeout(resolve, 50));
            }
            throw new Error('simulated-client-build-failure');
          }
        });
      },
    },
  ],
});
`,
      );
      const failedRes = await modernBuild(appDir, [
        '--config',
        'modern.parallel-fail.config.ts',
      ]);
      expect(failedRes.code).not.toBe(0);
      const workerPid = Number(fs.readFileSync(workerMarker, 'utf8'));
      expect(workerPid).toBeGreaterThan(0);
      expect(() => process.kill(workerPid, 0)).toThrow(/ESRCH/);
      const remainingAfterError = fs.existsSync(lockDir)
        ? fs.readdirSync(lockDir).filter(f => f.endsWith('.lock'))
        : [];
      expect(remainingAfterError).toEqual([]);
    } finally {
      await cleanup();
    }
  });
});
