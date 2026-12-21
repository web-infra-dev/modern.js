import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execa, fs } from '@modern-js/utils';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  modernBuild,
} from '../../../utils/modernTestUtils';

const sourceAppDir = path.resolve(__dirname, '..');

async function expectDeployedApp(origin: string) {
  const name = 'deployed-user';
  const document = await fetch(`${origin}/?name=${name}`);
  expect(document.status).toBe(200);
  expect(document.headers.get('content-type')).toMatch(/text\/html/i);
  const html = await document.text();
  expect(html).toContain('User info:');
  expect(html.replace(/<!--.*?-->/gs, '')).toContain(`name: ${name}, age: 18`);

  const loader = await fetch(`${origin}/?__loader=page&name=${name}`);
  expect(loader.status).toBe(200);
  expect(loader.headers.get('content-type')).not.toMatch(/text\/html/i);
  expect(await loader.text()).toContain(JSON.stringify({ name, age: 18 }));

  const scripts = [...html.matchAll(/<script\b[^>]*\ssrc=["']([^"']+)["']/gi)];
  expect(scripts.length).toBeGreaterThan(0);
  for (const [, src] of scripts) {
    const url = new URL(src, origin);
    expect(url.origin).toBe(origin);
    const script = await fetch(url);
    expect(script.status, src).toBe(200);
    expect(script.headers.get('content-type'), src).toMatch(
      /(?:java|ecma)script/i,
    );
    const body = await script.text();
    expect(body.trim().length, src).toBeGreaterThan(0);
    expect(body, src).not.toMatch(/^\s*<(?:!doctype|html)\b/i);
  }

  const api = await fetch(`${origin}/api/info`);
  expect(api.status).toBe(200);
  expect(api.headers.get('content-type')).toMatch(/application\/json/i);
  expect(await api.json()).toEqual({
    company: 'bytedance',
    addRes: 3,
    url: '/api/info',
    user: 'modern.js',
  });
}

async function expectNoBareServerRuntimeRequire(output: string) {
  // Preserve #8875: the direct BFF dependency can mask a bare require in the
  // generated SSR bundle even when the relocated deployment starts correctly.
  for (const entry of await readdir(output, { recursive: true })) {
    if (
      !/\.(?:c?js|mjs)$/.test(entry) ||
      entry.split(path.sep).includes('node_modules')
    ) {
      continue;
    }
    const text = await fs.readFile(path.join(output, entry), 'utf-8');
    expect(text, entry).not.toMatch(
      /require\(["']@modern-js\/server-runtime["']\)/,
    );
  }
}

async function withDeployment(
  output: string,
  removeBuildSource: () => Promise<void>,
) {
  const deployed = await fs.mkdtemp(path.join(os.tmpdir(), 'modern-pure-esm-'));
  try {
    await fs.copy(output, deployed);
    const packageRoot = await fs.realpath(deployed);
    for (const entry of await readdir(deployed, {
      recursive: true,
      withFileTypes: true,
    })) {
      if (entry.isSymbolicLink()) {
        const target = await fs.realpath(
          path.join(entry.parentPath, entry.name),
        );
        expect(target.startsWith(`${packageRoot}${path.sep}`), entry.name).toBe(
          true,
        );
      }
    }
    await removeBuildSource();
    const port = await getPort();
    const origin = `http://127.0.0.1:${port}`;
    const app = spawn(
      process.execPath,
      ['--no-global-search-paths', 'index.js'],
      {
        cwd: deployed,
        env: {
          ...process.env,
          NODE_ENV: 'production',
          NODE_PATH: '',
          PORT: String(port),
        },
        stdio: 'inherit',
      },
    );
    const exited = once(app, 'close');
    try {
      await Promise.race([
        exited.then(([code, signal]) => {
          throw new Error(
            `Deployment exited before serving HTTP (${signal ?? code})`,
          );
        }),
        expect
          .poll(
            async () => {
              try {
                const response = await fetch(`${origin}/user`, {
                  method: 'HEAD',
                  signal: AbortSignal.timeout(1_000),
                });
                return response.ok;
              } catch {
                return false;
              }
            },
            { timeout: 15_000 },
          )
          .toBe(true),
      ]);
      await expectDeployedApp(origin);
      await expectNoBareServerRuntimeRequire(deployed);
    } finally {
      if (app.pid && app.exitCode === null && app.signalCode === null) {
        await killApp(app, true);
      }
      await exited.catch(() => {});
    }
  } finally {
    await fs.remove(deployed);
  }
}

test('serves the previously built ESM app from a standalone Node deployment', async () => {
  const { appDir, cleanup } = await createIsolatedTestApp(sourceAppDir);
  try {
    const build = await modernBuild(appDir);
    expect(build.code, build.stderr || build.stdout).toBe(0);

    // Distinguish reusing the original build from silently rebuilding source.
    await fs.writeFile(
      path.join(appDir, 'api/service/user.ts'),
      "export const getUser = () => ({ name: 'changed after build' });\n",
    );
    await execa('npm', ['run', 'deploy'], {
      cwd: appDir,
      stdio: 'inherit',
      env: { ...process.env, NODE_ENV: 'production', MODERNJS_DEPLOY: 'node' },
    });
    const output = path.join(appDir, '.output');
    await withDeployment(output, async () => {
      await cleanup();
      expect(await fs.pathExists(appDir)).toBe(false);
    });
  } finally {
    await cleanup();
  }
}, 120_000);
