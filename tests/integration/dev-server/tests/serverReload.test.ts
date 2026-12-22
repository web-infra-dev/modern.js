import type { ChildProcess } from 'node:child_process';
import path from 'path';
import fs from 'fs-extra';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  launchApp,
} from '../../../utils/modernTestUtils';

const sourceAppDir = path.resolve(__dirname, '../');

// This fixture does not install ts-node, so the server files go through the
// built-in TypeScript runtime.
describe('server runtime reload without ts-node', () => {
  let app: ChildProcess | undefined;
  let output = '';
  let appPort: number;
  let appDir: string;
  let worktreesDir: string;

  const getReloadHeader = async () => {
    const res = await fetch(`http://localhost:${appPort}/`);
    expect(res.status).toBe(200);
    await res.text();
    return res.headers.get('x-server-reload');
  };

  // A retry after a failed edit must start with both the file and runtime at v1.
  beforeEach(async () => {
    output = '';
    // Exercise a normal app directory inside a hidden worktree parent, even in CI.
    worktreesDir = await fs.mkdtemp(
      path.resolve(sourceAppDir, '../../.worktrees-'),
    );
    ({ appDir } = await createIsolatedTestApp(sourceAppDir, {
      parentDir: worktreesDir,
      prefix: 'app-',
    }));
    // ESM-only packages that require() can't load, created in this copy only.
    const writePackage = async (
      name: string,
      pkg: Record<string, unknown>,
      code: string,
    ) => {
      const dir = path.join(appDir, 'node_modules', name);
      await fs.outputJSON(path.join(dir, 'package.json'), {
        name,
        type: 'module',
        ...pkg,
      });
      await fs.outputFile(path.join(dir, 'index.js'), code);
    };
    await writePackage(
      'dev-server-esm-only',
      { exports: { '.': { import: './index.js' } } },
      "export const value = 'esm-only';\n",
    );
    await writePackage(
      'dev-server-esm-tla',
      { main: './index.js' },
      "await Promise.resolve();\nexport const value = 'esm-tla';\n",
    );
    appPort = await getPort();
    app = (await launchApp(appDir, appPort, {
      onStdout: (message: string) => {
        output += message;
      },
    })) as ChildProcess;
    app.stderr?.on('data', chunk => {
      output += chunk.toString();
    });
  });

  afterEach(async () => {
    try {
      if (app) await killApp(app);
    } finally {
      app = undefined;
      if (worktreesDir) {
        await fs.rm(worktreesDir, {
          recursive: true,
          force: true,
          maxRetries: 5,
        });
      }
    }
  });

  test('serves the results of dynamic ESM and aliased TypeScript imports', async () => {
    const url = `http://localhost:${appPort}/`;
    const ordinary = await fetch(url);
    expect(ordinary.status).toBe(200);
    expect(ordinary.headers.has('x-esm-import')).toBe(false);
    await ordinary.text();

    const res = await fetch(url, { headers: { 'x-esm-import': '1' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-esm-import')).toBe('esm-only,esm-tla,v1');
    await res.text();
  });

  test('keeps serving the last working version after a bad edit and serves the repair without restarting', async () => {
    const poll = { interval: 250, timeout: 10000 };
    expect(await getReloadHeader()).toBe('v1');

    const sharedFile = path.join(appDir, 'shared/serverReload.ts');
    const content = await fs.readFile(sharedFile, 'utf-8');
    await fs.writeFile(sharedFile, content.replace("'v1'", "'v2'"));
    await expect.poll(getReloadHeader, poll).toBe('v2');

    const message = 'intentional-server-reload-failure';
    output = '';
    await fs.writeFile(
      sharedFile,
      `${content}\nthrow new Error('${message}');\n`,
    );
    // Wait for the user's error before checking that the old response still works.
    await expect.poll(() => output, poll).toContain(message);
    expect(await getReloadHeader()).toBe('v2');

    await fs.writeFile(sharedFile, content.replace("'v1'", "'recovered'"));
    await expect.poll(getReloadHeader, poll).toBe('recovered');
  });
});
