import { createHash } from 'node:crypto';
import path from 'node:path';
import { fs } from '@modern-js/utils';
import {
  createIsolatedTestApp,
  modernBuild,
} from '../../../utils/modernTestUtils';

const fixture = path.resolve(__dirname, '../fixtures/base');

const digestDirectory = async (
  root: string,
): Promise<Record<string, string>> => {
  const digests: Record<string, string> = {};
  const walk = async (dir: string) => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(file);
      } else {
        digests[path.relative(root, file)] = createHash('md5')
          .update(await fs.readFile(file))
          .digest('hex');
      }
    }
  };
  await walk(root);
  return digests;
};

describe('performance.parallelBuild', () => {
  let appDir: string;
  let cleanup: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const isolated = await createIsolatedTestApp(fixture);
    appDir = isolated.appDir;
    cleanup = isolated.cleanup;
  });

  afterAll(async () => {
    await cleanup?.();
  });

  const run = (parallel: boolean, scenario = '') =>
    modernBuild(appDir, ['-c', 'modern.parallel-build.config.ts'], {
      env: {
        TEST_PARALLEL_BUILD: String(parallel),
        TEST_PARALLEL_BUILD_CASE: scenario,
      },
    });

  const build = async (parallel: boolean) => {
    const result = await run(parallel);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    const digests = await digestDirectory(path.join(appDir, 'dist'));
    // The resolved config dump records the option itself.
    delete digests['modern.config.json'];
    return { digests, output: `${result.stdout}\n${result.stderr}` };
  };

  test('emits the same files as the single-process build', async () => {
    const single = await build(false);
    const parallel = await build(true);

    expect(single.output).not.toContain('in a worker process');
    expect(parallel.output).toContain(
      'Compiling the server environment in a worker process',
    );
    expect(Object.keys(parallel.digests).length).toBeGreaterThan(0);
    expect(parallel.digests).toEqual(single.digests);
    // The server directory is compiled once, by the main process only.
    expect(parallel.output.match(/Compiling server code/g)).toHaveLength(1);
  });

  test('fails the build when the server environment fails in the worker', async () => {
    const result = await run(true, 'server-error');
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.code).not.toBe(0);
    expect(output).toContain('server environment config error');
    expect(output).toContain('The server environment failed to compile');
  });

  test('fails the build when the two processes evaluate the config differently', async () => {
    const result = await run(true, 'unstable-config');
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.code).not.toBe(0);
    expect(output).toContain('evaluated differently');
    expect(output).toContain('source.globalVars');
  });
});
