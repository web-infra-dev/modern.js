import type { ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

const sourceAppDir = path.resolve(__dirname, '../');

// BFF modules imported during the pure ESM server build use tsconfig paths.
test('compiles the server separately and serves the pure ESM app with BFF', async () => {
  const fixture = await createIsolatedTestApp(sourceAppDir);
  const observationFile = path.join(fixture.appDir, 'compiler-pids.log');
  let app: ChildProcess | undefined;
  let buildPid: number | undefined;
  try {
    const build = await modernBuild(fixture.appDir, [], {
      env: {
        TEST_PARALLEL_BUILD: 'true',
        TEST_PURE_ESM_COMPILE_PIDS: observationFile,
      },
      instance: (child: ChildProcess) => {
        buildPid = child.pid;
      },
      rejectOnCompileError: false,
    });
    expect(build.code, `${build.stdout}\n${build.stderr}`).toBe(0);

    const port = await getPort();
    app = await modernServe(fixture.appDir, port);
    const origin = `http://127.0.0.1:${port}`;
    const page = await fetch(`${origin}/?name=parallel-visitor`, {
      signal: AbortSignal.timeout(10_000),
    });
    expect(page.status, 'homepage preview').toBe(200);
    expect(page.headers.get('content-type')).toMatch(/^text\/html\b/i);
    const html = (await page.text()).replace(/<!--.*?-->/gs, '');
    expect(html).toContain('<div id="item">User info:');
    expect(html).toContain(
      '<div id="data">name: parallel-visitor, age: 18</div>',
    );

    const route = '/api/info?increment=7';
    const bff = await fetch(`${origin}${route}`, {
      signal: AbortSignal.timeout(10_000),
    });
    expect(bff.status, `GET ${route}`).toBe(200);
    expect(bff.headers.get('content-type')).toMatch(/^application\/json\b/i);
    expect(await bff.json(), `GET ${route}`).toEqual({
      company: 'bytedance',
      addRes: 8,
      url: route,
      user: 'modern.js',
    });

    // A valid serial build passes the same preview checks before reaching this
    // assertion. The fixture records these PIDs only when each compiler runs.
    const observations = (await readFile(observationFile, 'utf8'))
      .trim()
      .split('\n');
    const pids = (environment: string) =>
      observations
        .map(line => line.split('|'))
        .filter(([name]) => name === environment)
        .map(([, pid]) => Number(pid));
    const serverPids = pids('server');
    expect(pids('client'), 'client compiler runs in the build process').toEqual(
      [buildPid],
    );
    expect(serverPids, 'server compiler completed').toHaveLength(1);
    expect(
      serverPids[0],
      'server compiler runs in a separate process',
    ).not.toBe(buildPid);
  } finally {
    if (app) await killApp(app, true);
    await fixture.cleanup();
  }
}, 120_000);
