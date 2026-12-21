import path from 'node:path';
import { fs } from '@modern-js/utils';
import {
  createIsolatedTestApp,
  getPort,
  killApp,
  modernBuild,
  modernServe,
} from '../../../utils/modernTestUtils';

const sourceAppDir = path.resolve(__dirname, '..');

test('compiles client and server separately and serves the resulting ESM app', async () => {
  const { appDir, cleanup } = await createIsolatedTestApp(sourceAppDir);
  try {
    const trace = path.join(appDir, 'compiler-trace.txt');
    const build = await modernBuild(appDir, [], {
      env: {
        TEST_PARALLEL_BUILD: 'true',
        PURE_ESM_TEST_COMPILER_TRACE: trace,
      },
    });
    expect(build.code, build.stderr || build.stdout).toBe(0);
    const compilers = Object.fromEntries(
      (await fs.readFile(trace, 'utf8'))
        .trim()
        .split('\n')
        .map(line => line.split(' ')),
    );
    expect(compilers.client).toMatch(/^[1-9]\d*$/);
    expect(compilers.server).toMatch(/^[1-9]\d*$/);

    const port = await getPort();
    const app = await modernServe(appDir, port);
    try {
      const origin = `http://127.0.0.1:${port}`;
      const home = await fetch(`${origin}/?name=parallel-user`);
      expect(home.status).toBe(200);
      expect(home.headers.get('content-type')).toMatch(/text\/html/i);
      const html = await home.text();
      expect(html).toContain('User info:');
      expect(html.replace(/<!--.*?-->/gs, '')).toContain(
        'name: parallel-user, age: 18',
      );

      const loader = await fetch(`${origin}/?__loader=page&name=parallel-user`);
      expect(loader.status).toBe(200);
      expect(loader.headers.get('content-type')).not.toMatch(/text\/html/i);
      expect(await loader.text()).toContain(
        JSON.stringify({ name: 'parallel-user', age: 18 }),
      );

      const api = await fetch(`${origin}/api/info`);
      expect(api.status).toBe(200);
      expect(await api.json()).toEqual({
        company: 'bytedance',
        addRes: 3,
        url: '/api/info',
        user: 'modern.js',
      });
    } finally {
      await killApp(app);
    }

    // Both build modes must produce a usable app before comparing compiler PIDs.
    expect(compilers.server).not.toBe(compilers.client);
  } finally {
    await cleanup();
  }
}, 120_000);
