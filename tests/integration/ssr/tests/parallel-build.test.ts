import { createHash } from 'node:crypto';
import path from 'node:path';
import { fs } from '@modern-js/utils';
import {
  createIsolatedTestApp,
  modernBuild,
  runModernCommand,
} from '../../../utils/modernTestUtils';

const fixture = path.resolve(__dirname, '../fixtures/base');

// Sort object keys recursively while keeping array order intact, so JSON
// manifests are compared by structure rather than non-deterministic map
// enumeration order (such as Rspack's `assetsByChunkName` in
// `loadable-stats.json`).
const normalizeJson = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(normalizeJson);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map(key => [
          key,
          normalizeJson((value as Record<string, unknown>)[key]),
        ]),
    );
  }
  return value;
};

const digestFile = async (file: string): Promise<string> => {
  const content = await fs.readFile(file);
  const payload = file.endsWith('.json')
    ? JSON.stringify(normalizeJson(JSON.parse(content.toString('utf-8'))))
    : content;
  return createHash('md5').update(payload).digest('hex');
};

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
        digests[path.relative(root, file)] = await digestFile(file);
      }
    }
  };
  await walk(root);
  return digests;
};

/** The contents of every file under `dir` whose path matches `pattern`. */
const readFiles = async (dir: string, pattern: RegExp): Promise<string[]> => {
  const contents: string[] = [];
  const walk = async (current: string) => {
    for (const entry of await fs.readdir(current, { withFileTypes: true })) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(file);
      } else if (pattern.test(path.relative(dir, file))) {
        contents.push(await fs.readFile(file, 'utf-8'));
      }
    }
  };
  await walk(dir);
  return contents;
};

const WORKER_STARTED = 'Compiling the server environment in a worker process';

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

    expect(single.output).not.toContain(WORKER_STARTED);
    expect(parallel.output).toContain(WORKER_STARTED);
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

  test('forwards the whole worker log before the worker exits', async () => {
    const result = await run(true, 'large-worker-log');
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('[server] TEST_WORKER_LOG_END');
  });

  test('fails the build when the two processes evaluate the config differently', async () => {
    const result = await run(true, 'unstable-config');
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.code).not.toBe(0);
    expect(output).toContain('evaluated differently');
    expect(output).toContain('source.globalVars');
  });

  test('evaluates the config for the same command in both processes', async () => {
    const commands = async (parallel: boolean) => {
      const result = await runModernCommand(
        ['deploy', '-c', 'modern.parallel-build.config.ts'],
        {
          cwd: appDir,
          stdout: true,
          stderr: true,
          env: {
            NODE_ENV: 'production',
            // The deploy target otherwise follows the detected CI provider.
            MODERNJS_DEPLOY: 'node',
            TEST_PARALLEL_BUILD: String(parallel),
            TEST_PARALLEL_BUILD_CASE: 'command',
          },
        },
      );
      const output = `${result.stdout}\n${result.stderr}`;
      expect(result.code, output).toBe(0);
      const read = async (dir: string) =>
        (await readFiles(path.join(appDir, 'dist', dir), /\.js$/)).flatMap(
          content => content.match(/TEST_CONFIG_COMMAND=\w+/g) ?? [],
        );
      return {
        output,
        client: await read('static/js'),
        server: await read('bundles'),
      };
    };

    const single = await commands(false);
    const parallel = await commands(true);

    expect(single.output).not.toContain(WORKER_STARTED);
    expect(parallel.output).toContain(WORKER_STARTED);
    expect(single.client.length).toBeGreaterThan(0);
    expect(single.server.length).toBeGreaterThan(0);
    for (const result of [single, parallel]) {
      expect(new Set(result.client)).toEqual(
        new Set(['TEST_CONFIG_COMMAND=deploy']),
      );
      expect(new Set(result.server)).toEqual(
        new Set(['TEST_CONFIG_COMMAND=deploy']),
      );
    }
    expect(parallel.client).toHaveLength(single.client.length);
    expect(parallel.server).toHaveLength(single.server.length);
  });

  test('compiles the server environment after onBeforeBuild has prepared the inputs', async () => {
    const generatedModule = path.join(
      appDir,
      'node_modules/.parallel-build-test/generated.js',
    );
    const values = async (parallel: boolean, value: string) => {
      // A previous build leaves the generated module behind. Reset it to a
      // stale value, so a compile that starts too early is visible in the
      // output instead of passing with the file of the previous build.
      await fs.outputFile(
        generatedModule,
        'globalThis.__TEST_GENERATED__ = "STALE_VALUE";\n',
      );
      const result = await modernBuild(
        appDir,
        ['-c', 'modern.parallel-build.config.ts'],
        {
          env: {
            TEST_PARALLEL_BUILD: String(parallel),
            TEST_PARALLEL_BUILD_CASE: 'generated-module',
            TEST_GENERATED_VALUE: value,
          },
        },
      );
      const output = `${result.stdout}\n${result.stderr}`;
      expect(result.code, output).toBe(0);
      const read = async (dir: string) =>
        (
          await readFiles(
            path.join(appDir, 'dist', dir),
            /test-generated.*\.js$/,
          )
        ).flatMap(content => content.match(/(STALE|FRESH)_VALUE_?\w*/g) ?? []);
      return {
        output,
        client: await read('static/js'),
        server: await read('bundles'),
      };
    };

    const single = await values(false, 'FRESH_VALUE_SINGLE');
    expect(single.output).not.toContain(WORKER_STARTED);
    expect(single.client).toEqual(['FRESH_VALUE_SINGLE']);
    expect(single.server).toEqual(['FRESH_VALUE_SINGLE']);

    const parallel = await values(true, 'FRESH_VALUE_PARALLEL');
    expect(parallel.output).toContain(WORKER_STARTED);
    expect(parallel.client).toEqual(['FRESH_VALUE_PARALLEL']);
    expect(parallel.server).toEqual(['FRESH_VALUE_PARALLEL']);
  });

  test('resolves builderPlugins in the worker like the main process', async () => {
    const single = await run(false, 'nested-builder-plugins');
    const singleOutput = `${single.stdout}\n${single.stderr}`;
    expect(single.code, singleOutput).toBe(0);
    expect(singleOutput).not.toContain(WORKER_STARTED);
    expect(
      singleOutput.match(/test-nested-builder-plugin setup/g),
    ).toHaveLength(1);

    const parallel = await run(true, 'nested-builder-plugins');
    const parallelOutput = `${parallel.stdout}\n${parallel.stderr}`;
    expect(parallel.code, parallelOutput).toBe(0);
    expect(parallelOutput).toContain(WORKER_STARTED);
    // Once in the main process and once, with the log prefix, in the worker.
    expect(
      parallelOutput.match(/test-nested-builder-plugin setup/g),
    ).toHaveLength(2);
    expect(parallelOutput).toMatch(
      /\[server\].*test-nested-builder-plugin setup/,
    );
  });
});
