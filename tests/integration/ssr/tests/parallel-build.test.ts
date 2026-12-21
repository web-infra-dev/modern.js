import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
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
  let payload: string | Buffer = content;
  if (file.endsWith('.json')) {
    const value = JSON.parse(content.toString('utf-8'));
    // The resolved config publishes the explicitly chosen build option.
    if (path.basename(file) === 'modern.config.json') {
      // References in the published config are serialized as a table. Leave
      // every record and reference intact except for the selected option.
      const records = Array.isArray(value) ? value : [value.performance];
      for (const record of records) {
        if (typeof record?.parallelBuild === 'boolean') {
          delete record.parallelBuild;
        }
      }
    }
    payload = JSON.stringify(normalizeJson(value));
  }
  return createHash('sha256').update(payload).digest('hex');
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

function expectCompilerProcesses(
  output: string,
  parallel: boolean,
  mainPid?: string,
) {
  const ids = (environment: string) =>
    [
      ...output.matchAll(new RegExp(`APP_COMPILE ${environment} (\\d+)`, 'g')),
    ].map(match => match[1]);
  const client = ids('client');
  const server = ids('server');
  expect(client).toHaveLength(1);
  expect(server).toHaveLength(1);
  if (mainPid) expect(client[0]).toBe(mainPid);
  expect(client[0] !== server[0]).toBe(parallel);
}

async function provideBuildInput(
  value: string,
  run: (url: string) => ReturnType<typeof modernBuild>,
) {
  let announce!: (response: ServerResponse) => void;
  const requested = new Promise<ServerResponse>(resolve => {
    announce = resolve;
  });
  const server = createServer((_request, response) => {
    announce(response);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('No build input server port');
  try {
    const result = run(`http://127.0.0.1:${address.port}/input`);
    const response = await Promise.race([
      requested,
      result.then(build => {
        throw new Error(
          `Build finished without requesting its input\n${build.stdout}\n${build.stderr}`,
        );
      }),
    ]);
    response.writeHead(200, { 'content-type': 'text/plain' }).end(value);
    return await result;
  } finally {
    await new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
}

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

  const run = async (
    parallel: boolean,
    scenario = '',
    extraEnv: Record<string, string> = {},
  ) => {
    await fs.remove(path.join(appDir, 'dist'));
    let mainPid: string | undefined;
    const result = await modernBuild(
      appDir,
      ['-c', 'modern.parallel-build.config.ts'],
      {
        rejectOnCompileError: !['server-error', 'unstable-config'].includes(
          scenario,
        ),
        instance: (child: ChildProcess) => {
          mainPid = child.pid?.toString();
        },
        env: {
          TEST_PARALLEL_BUILD: String(parallel),
          TEST_PARALLEL_BUILD_CASE: scenario,
          ...extraEnv,
        },
      },
    );
    expect(mainPid).toBeDefined();
    return { ...result, mainPid };
  };

  const build = async (parallel: boolean) => {
    const result = await run(parallel);
    expect(result.code, `${result.stdout}\n${result.stderr}`).toBe(0);
    const digests = await digestDirectory(path.join(appDir, 'dist'));
    return {
      digests,
      output: `${result.stdout}\n${result.stderr}`,
      mainPid: result.mainPid,
    };
  };

  test('emits the same files as the single-process build', async () => {
    const single = await build(false);
    const parallel = await build(true);

    expectCompilerProcesses(single.output, false, single.mainPid);
    expectCompilerProcesses(parallel.output, true, parallel.mainPid);
    const paths = Object.keys(parallel.digests);
    expect(paths.some(file => file.startsWith(`static${path.sep}`))).toBe(true);
    expect(paths.some(file => file.startsWith(`bundles${path.sep}`))).toBe(
      true,
    );
    expect(parallel.digests).toEqual(single.digests);
    const serverBuilds = parallel.output
      .split('\n')
      .filter(line => line.includes('Compiling server code'));
    expect(serverBuilds).toHaveLength(1);
    expect(serverBuilds[0]).not.toMatch(/\[server\]/);
    expect(paths).toContain(path.join('server', 'cache.js'));
  });

  test('fails the build when the server environment fails in the worker', async () => {
    await fs.outputFile(
      path.join(appDir, '.build-input/server-fault.js'),
      "import './missing-catalog-server-dependency';\n",
    );
    const result = await run(true, 'server-error');
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.code, output).toBeGreaterThan(0);
    expect(output).toMatch(/\[server\][^\n]*missing-catalog-server-dependency/);
    expect(output).toContain('The server environment failed to compile');
  });

  test('fails the build when the two processes evaluate the config differently', async () => {
    const result = await run(true, 'unstable-config');
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.code, output).toBeGreaterThan(0);
    expect(output).toContain('evaluated differently');
    expect(output).toContain('source.globalVars');
  });

  test('evaluates the config for the same command in both processes', async () => {
    const commands = async (parallel: boolean) => {
      await fs.remove(path.join(appDir, 'dist'));
      await fs.remove(path.join(appDir, 'dist-deploy'));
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

    expectCompilerProcesses(single.output, false);
    expectCompilerProcesses(parallel.output, true);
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
    const generatedModule = path.join(appDir, '.build-input/generated.js');
    const values = async (parallel: boolean, value: string) => {
      // A previous build leaves the generated module behind. Reset it to a
      // stale value, so a compile that starts too early is visible in the
      // output instead of passing with the file of the previous build.
      await fs.outputFile(
        generatedModule,
        'globalThis.__TEST_GENERATED__ = "STALE_VALUE";\n',
      );
      const result = await provideBuildInput(value, url =>
        run(parallel, 'generated-module', { TEST_PREPARED_INPUT_URL: url }),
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
    expectCompilerProcesses(single.output, false);
    for (const environment of ['client', 'server']) {
      expect(single.output).toContain(
        `APP_BUILD_INPUT ${environment} FRESH_VALUE_SINGLE`,
      );
    }
    expect(single.client).toEqual(['FRESH_VALUE_SINGLE']);
    expect(single.server).toEqual(['FRESH_VALUE_SINGLE']);

    const parallel = await values(true, 'FRESH_VALUE_PARALLEL');
    expectCompilerProcesses(parallel.output, true);
    for (const environment of ['client', 'server']) {
      expect(parallel.output).toContain(
        `APP_BUILD_INPUT ${environment} FRESH_VALUE_PARALLEL`,
      );
    }
    expect(parallel.client).toEqual(['FRESH_VALUE_PARALLEL']);
    expect(parallel.server).toEqual(['FRESH_VALUE_PARALLEL']);
  });

  test('applies nested builderPlugins to the client and server artifacts', async () => {
    for (const parallel of [false, true]) {
      const result = await run(parallel, 'nested-builder-plugins');
      const output = `${result.stdout}\n${result.stderr}`;
      expect(result.code, output).toBe(0);
      expectCompilerProcesses(output, parallel, result.mainPid);
      const [client, server] = await Promise.all([
        readFiles(path.join(appDir, 'dist/static/js'), /\.js$/),
        readFiles(path.join(appDir, 'dist/bundles'), /\.js$/),
      ]);
      expect(
        client.some(artifact => artifact.includes('NESTED_PLUGIN_CLIENT')),
      ).toBe(true);
      expect(
        client.some(artifact => artifact.includes('NESTED_PLUGIN_SERVER')),
      ).toBe(false);
      expect(
        server.some(artifact => artifact.includes('NESTED_PLUGIN_SERVER')),
      ).toBe(true);
      expect(
        server.some(artifact => artifact.includes('NESTED_PLUGIN_CLIENT')),
      ).toBe(false);
    }
  });
});
