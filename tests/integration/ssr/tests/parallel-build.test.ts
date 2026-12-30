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
        digests[path.relative(root, file).split(path.sep).join('/')] =
          await digestFile(file);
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

type Observation = {
  event: string;
  pid: string;
  command: string;
};

const parseObservations = (content: string): Observation[] =>
  content
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const [event, pid, command] = line.split('|');
      return { event, pid, command };
    });

describe('performance.parallelBuild', () => {
  let appDir: string;
  let cleanup: (() => Promise<void>) | undefined;
  let observationFile: string;

  beforeAll(async () => {
    const isolated = await createIsolatedTestApp(fixture);
    appDir = isolated.appDir;
    cleanup = isolated.cleanup;
    observationFile = path.join(
      appDir,
      'node_modules/.parallel-build-test/observations.log',
    );
  });

  afterAll(async () => {
    await cleanup?.();
  });

  const resetObservations = async () => {
    await fs.remove(observationFile);
  };

  const readObservations = async (): Promise<Observation[]> => {
    if (!fs.existsSync(observationFile)) {
      return [];
    }
    return parseObservations(await fs.readFile(observationFile, 'utf-8'));
  };

  const run = async (parallel: boolean, scenario = '') => {
    await resetObservations();
    const result = await modernBuild(
      appDir,
      ['-c', 'modern.parallel-build.config.ts'],
      {
        env: {
          TEST_PARALLEL_BUILD: String(parallel),
          TEST_PARALLEL_BUILD_CASE: scenario,
        },
      },
    );
    return {
      result,
      observations: await readObservations(),
    };
  };

  const build = async (parallel: boolean) => {
    const { result, observations } = await run(parallel);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    const digests = await digestDirectory(path.join(appDir, 'dist'));
    // The resolved config dump records the option itself.
    delete digests['modern.config.json'];
    return {
      digests,
      output: `${result.stdout}\n${result.stderr}`,
      observations,
    };
  };

  test('emits the same release files and compiles the server in a separate process only when enabled', async () => {
    const single = await build(false);
    const parallel = await build(true);

    expect(single.output).not.toContain('[parallel-build]');
    expect(parallel.output).toContain(
      'Main: [client]. Assigned to worker: [server].',
    );
    expect(parallel.output).not.toContain(
      'Worker environments after plugin setup',
    );
    expect(Object.keys(parallel.digests).length).toBeGreaterThan(0);
    expect(parallel.digests).toEqual(single.digests);
    expect(
      Object.keys(parallel.digests).filter(file => file.startsWith('server/')),
    ).toEqual(['server/cache.js']);
    expect(single.output.match(/Compiling server code/g)).toHaveLength(1);
    expect(parallel.output.match(/Compiling server code/g)).toHaveLength(1);

    const events = (observations: Observation[], event: string) =>
      observations.filter(observation => observation.event === event);
    for (const [label, observations] of [
      ['single', single.observations],
      ['parallel', parallel.observations],
    ] as const) {
      expect(
        events(observations, 'rspack:client'),
        `${label} client compile`,
      ).toHaveLength(1);
      expect(
        events(observations, 'rspack:server'),
        `${label} server compile`,
      ).toHaveLength(1);
      expect(
        events(observations, 'onBeforeBuild'),
        `${label} main-process build hook`,
      ).toHaveLength(1);
      expect(
        events(observations, 'onAfterBuild'),
        `${label} main-process build hook`,
      ).toHaveLength(1);
    }

    const singleClientPid = events(single.observations, 'rspack:client')[0].pid;
    const singleServerPid = events(single.observations, 'rspack:server')[0].pid;
    expect(singleServerPid).toBe(singleClientPid);

    const parallelClientPid = events(parallel.observations, 'rspack:client')[0]
      .pid;
    const parallelServerPid = events(parallel.observations, 'rspack:server')[0]
      .pid;
    expect(parallelServerPid).not.toBe(parallelClientPid);
    for (const hook of ['onBeforeBuild', 'onAfterBuild']) {
      expect(events(parallel.observations, hook)[0].pid).toBe(
        parallelClientPid,
      );
    }
  });

  test('explains why an extra environment at planning time keeps the build in one process', async () => {
    const { result } = await run(true, 'early-helper');
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.code, output).toBe(0);
    expect(output).not.toContain(
      'Compiling the server environment in a worker process',
    );
    expect(output).toContain(
      'expected exactly the client and server environments',
    );
    expect(output).toContain('Environments: [client, server, helper]');
  });

  test('allows a client dependency on a compiler added to the main process', async () => {
    const { result } = await run(true, 'late-helper');
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.code, output).toBe(0);
    expect(output).toContain(
      'Main: [client, helper]. Assigned to worker: [server].',
    );
  });

  test('reports environments added by a plugin in the worker', async () => {
    const { result } = await run(true, 'worker-helper');
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.code, output).toBe(0);
    expect(output).toContain(
      'Worker environments after plugin setup: [server, helper]',
    );
  });

  test.each([
    ['client', 'server'],
    ['server', 'client'],
  ])('rejects a dependency from %s to %s only when split', async (from, to) => {
    const scenario = `${from}-depends-on-${to}`;
    const { result: single } = await run(false, scenario);
    expect(single.code, `${single.stdout}\n${single.stderr}`).toBe(0);

    const { result: parallel } = await run(true, scenario);
    const output = `${parallel.stdout}\n${parallel.stderr}`;
    expect(parallel.code).not.toBe(0);
    expect(output).toContain(`"${from}" depends on "${to}"`);
    expect(output).toContain('set performance.parallelBuild to false');
  });

  test('fails the build with the original reason when the server environment fails in the worker', async () => {
    const { result, observations } = await run(true, 'server-error');
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.code).not.toBe(0);
    expect(output).toContain('server environment config error');
    const pids = (event: string) =>
      observations
        .filter(observation => observation.event === event)
        .map(observation => observation.pid);
    expect(pids('rspack:client')).toHaveLength(1);
    expect(pids('rspack:server')).toHaveLength(1);
    expect(pids('rspack:server')[0]).not.toBe(pids('rspack:client')[0]);
  });

  test('forwards the whole worker log before the worker exits', async () => {
    const { result } = await run(true, 'large-worker-log');
    expect(result.code, result.stderr).toBe(0);
    // Other build messages can interleave with the worker's output.
    const lines = result.stdout
      .split(/\r?\n/)
      .filter(
        (line: string) =>
          line.includes('test-worker-log') ||
          line.includes('TEST_WORKER_LOG_END'),
      );
    expect(lines.length).toBe(40001);
    const payload = 'x'.repeat(100);
    const mismatch = lines.findIndex((line: string, index: number) =>
      index < 40000
        ? line !== `[server] test-worker-log ${index} ${payload}`
        : line !== '[server] TEST_WORKER_LOG_END',
    );
    expect(
      mismatch,
      `Unexpected worker log at ${mismatch}: ${lines[mismatch]}`,
    ).toBe(-1);
  });

  test('fails the build and identifies the conflicting field when the two processes evaluate config differently', async () => {
    const { result } = await run(true, 'unstable-config');
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.code).not.toBe(0);
    expect(output).toContain('evaluated differently');
    expect(output).toContain('source.globalVars');
  });

  test('evaluates deploy for the same command in both processes', async () => {
    const commands = async (parallel: boolean) => {
      await resetObservations();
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
        observations: await readObservations(),
        client: await read('static/js'),
        server: await read('bundles'),
      };
    };

    const single = await commands(false);
    const parallel = await commands(true);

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
    const pids = (observations: Observation[], event: string) =>
      observations
        .filter(observation => observation.event === event)
        .map(observation => observation.pid);
    expect(pids(single.observations, 'rspack:server')).toHaveLength(1);
    expect(pids(single.observations, 'rspack:client')).toHaveLength(1);
    expect(pids(single.observations, 'rspack:server')).toEqual(
      pids(single.observations, 'rspack:client'),
    );
    expect(pids(parallel.observations, 'rspack:server')).toHaveLength(1);
    expect(pids(parallel.observations, 'rspack:client')).toHaveLength(1);
    expect(pids(parallel.observations, 'rspack:server')).not.toEqual(
      pids(parallel.observations, 'rspack:client'),
    );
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
      await resetObservations();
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
        observations: await readObservations(),
        client: await read('static/js'),
        server: await read('bundles'),
      };
    };

    const single = await values(false, 'FRESH_VALUE_SINGLE');
    expect(single.client).toEqual(['FRESH_VALUE_SINGLE']);
    expect(single.server).toEqual(['FRESH_VALUE_SINGLE']);

    const parallel = await values(true, 'FRESH_VALUE_PARALLEL');
    expect(parallel.client).toEqual(['FRESH_VALUE_PARALLEL']);
    expect(parallel.server).toEqual(['FRESH_VALUE_PARALLEL']);
    const pids = (observations: Observation[], event: string) =>
      observations
        .filter(observation => observation.event === event)
        .map(observation => observation.pid);
    expect(pids(single.observations, 'rspack:server')).toHaveLength(1);
    expect(pids(single.observations, 'rspack:client')).toHaveLength(1);
    expect(pids(single.observations, 'rspack:server')).toEqual(
      pids(single.observations, 'rspack:client'),
    );
    expect(pids(parallel.observations, 'rspack:server')).toHaveLength(1);
    expect(pids(parallel.observations, 'rspack:client')).toHaveLength(1);
    expect(pids(parallel.observations, 'rspack:server')).not.toEqual(
      pids(parallel.observations, 'rspack:client'),
    );
  });

  test('runs nested asynchronous builderPlugins once per relevant process', async () => {
    const single = await run(false, 'nested-builder-plugins');
    const singleOutput = `${single.result.stdout}\n${single.result.stderr}`;
    expect(single.result.code, singleOutput).toBe(0);
    expect(
      singleOutput.match(/test-nested-builder-plugin setup/g),
    ).toHaveLength(1);
    expect(
      single.observations.filter(
        observation => observation.event === 'nested-builder-plugin-setup',
      ),
    ).toHaveLength(1);

    const parallel = await run(true, 'nested-builder-plugins');
    const parallelOutput = `${parallel.result.stdout}\n${parallel.result.stderr}`;
    expect(parallel.result.code, parallelOutput).toBe(0);
    // Once in the main process and once, with the documented worker prefix,
    // in the server worker process.
    expect(
      parallelOutput.match(/test-nested-builder-plugin setup/g),
    ).toHaveLength(2);
    expect(parallelOutput).toMatch(
      /\[server\].*test-nested-builder-plugin setup/,
    );
    const nestedSetups = parallel.observations.filter(
      observation => observation.event === 'nested-builder-plugin-setup',
    );
    expect(nestedSetups).toHaveLength(2);
    expect(new Set(nestedSetups.map(observation => observation.pid)).size).toBe(
      2,
    );
    const clientPid = parallel.observations.find(
      observation => observation.event === 'rspack:client',
    )!.pid;
    expect(nestedSetups.map(observation => observation.pid)).toContain(
      clientPid,
    );
  });
});
