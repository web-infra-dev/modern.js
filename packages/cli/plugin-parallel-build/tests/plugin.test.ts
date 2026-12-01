import os from 'os';
import path from 'path';
import { fs } from '@modern-js/utils';
import { afterEach, beforeEach, describe, expect, it } from '@rstest/core';
import { parallelBuildPlugin } from '../src';

const FAKE_CLI = path.join(__dirname, 'fixtures', 'fake-cli.js');
const GIB = 1024 ** 3;

type Hook = (...args: any[]) => any;

const environments = () => ({
  client: { output: { target: 'web' }, source: { entry: {} } },
  server: { output: { target: 'node' }, source: { entry: {} } },
});

const setupPlugin = async (params: {
  options?: Parameters<typeof parallelBuildPlugin>[0];
  command?: string;
  appDirectory: string;
  normalizedConfig?: Record<string, any>;
}) => {
  const hooks: Record<string, Hook> = {};
  const updates: Record<string, unknown>[] = [];
  const appContext = {
    command: params.command ?? 'build',
    appDirectory: params.appDirectory,
    distDirectory: path.join(params.appDirectory, 'dist'),
    internalDirectory: path.join(
      params.appDirectory,
      'node_modules/.modern-js',
    ),
  };
  const api = new Proxy(
    {
      getAppContext: () => appContext,
      getNormalizedConfig: () =>
        params.normalizedConfig ?? { output: {}, server: {} },
      updateAppContext: (partial: Record<string, unknown>) => {
        updates.push(partial);
        Object.assign(appContext, partial);
      },
    } as Record<string, unknown>,
    {
      get: (target, key: string) =>
        key in target ? target[key] : (fn: Hook) => (hooks[key] = fn),
    },
  );
  const plugin = parallelBuildPlugin({
    cliPath: FAKE_CLI,
    ...params.options,
  });
  await plugin.setup?.(api as any);
  return { hooks, updates, appContext };
};

const readChildRecord = (appDirectory: string) =>
  fs.readJSONSync(path.join(appDirectory, 'child-record.json'));

describe('parallelBuildPlugin', () => {
  const savedEnv = { ...process.env };
  const savedArgv = process.argv;
  let appDirectory: string;

  beforeEach(() => {
    appDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'parallel-plugin-'));
    process.argv = ['node', '/not/used/by/tests.js', 'build'];
    delete process.env.MODERN_BUILD_PROCESS_MODE;
    delete process.env.MODERN_BUILD_PROCESS_ROLE;
    delete process.env.RAYON_NUM_THREADS;
    delete process.env.RSDOCTOR;
    delete process.env.FAKE_CHILD_FAIL;
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    process.argv = savedArgv;
    fs.removeSync(appDirectory);
  });

  it('keeps the single-process build when mode is single', async () => {
    const { hooks } = await setupPlugin({
      options: { mode: 'single' },
      appDirectory,
    });
    const envs = environments();
    expect(
      await hooks.modifyBuilderEnvironments({ environments: envs }),
    ).toEqual({
      environments: envs,
    });
    await hooks.onAfterBuild({});
    expect(fs.existsSync(path.join(appDirectory, 'child-record.json'))).toBe(
      false,
    );
  });

  it('keeps the single-process build for dev', async () => {
    const { hooks } = await setupPlugin({
      options: { mode: 'multi' },
      command: 'dev',
      appDirectory,
    });
    const envs = environments();
    expect(
      await hooks.modifyBuilderEnvironments({ environments: envs }),
    ).toEqual({
      environments: envs,
    });
    expect(fs.existsSync(path.join(appDirectory, 'child-record.json'))).toBe(
      false,
    );
  });

  it('lets the environment variable override the option', async () => {
    process.env.MODERN_BUILD_PROCESS_MODE = 'single';
    const { hooks } = await setupPlugin({
      options: { mode: 'multi' },
      appDirectory,
    });
    const envs = environments();
    expect(
      await hooks.modifyBuilderEnvironments({ environments: envs }),
    ).toEqual({
      environments: envs,
    });
    expect(fs.existsSync(path.join(appDirectory, 'child-record.json'))).toBe(
      false,
    );
  });

  it('rejects an unknown mode value', async () => {
    process.env.MODERN_BUILD_PROCESS_MODE = 'fast';
    const { hooks } = await setupPlugin({ appDirectory });
    expect(() =>
      hooks.modifyBuilderEnvironments({ environments: environments() }),
    ).toThrow('MODERN_BUILD_PROCESS_MODE');
  });

  it('builds the server in a child process and merges its bundles', async () => {
    process.argv = [
      'node',
      '/not/used/by/tests.js',
      'deploy',
      '-c',
      'modern.prod.ts',
    ];
    process.env.NODE_OPTIONS = '--max-old-space-size=8192 --enable-source-maps';
    const stageDir = path.join(appDirectory, 'dist.server-stage');
    fs.outputFileSync(path.join(stageDir, 'leftover.txt'), 'stale');
    fs.outputFileSync(
      path.join(appDirectory, 'dist', 'bundles', 'stale.js'),
      'old',
    );
    fs.outputFileSync(path.join(appDirectory, 'dist', 'html', 'main.html'), '');

    const { hooks } = await setupPlugin({
      options: {
        mode: 'multi',
        // Two effective cores whatever the host has, so the split is fixed.
        maxEffectiveCores: 2,
        clientThreadShare: 0.75,
        childMaxOldSpaceMB: 4096,
      },
      command: 'deploy',
      appDirectory,
    });
    const result = await hooks.modifyBuilderEnvironments({
      environments: environments(),
    });
    expect(Object.keys(result.environments)).toEqual(['client']);
    expect(process.env.RAYON_NUM_THREADS).toBe('2');
    expect(fs.existsSync(path.join(stageDir, 'leftover.txt'))).toBe(false);

    await hooks.onAfterBuild({});

    const record = readChildRecord(appDirectory);
    expect(record.argv).toEqual(['build', '-c', 'modern.prod.ts']);
    expect(record.role).toBe('server');
    expect(record.rayonThreads).toBe('1');
    expect(record.nodeOptions).toBe(
      '--enable-source-maps --max-old-space-size=4096',
    );

    const distDirectory = path.join(appDirectory, 'dist');
    expect(
      fs.readFileSync(path.join(distDirectory, 'bundles', 'main.js'), 'utf8'),
    ).toBe('server bundle');
    expect(fs.existsSync(path.join(distDirectory, 'bundles', 'stale.js'))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(distDirectory, 'html', 'main.html'))).toBe(
      true,
    );
    expect(fs.existsSync(stageDir)).toBe(false);
  });

  it('keeps an existing RAYON_NUM_THREADS of the main process', async () => {
    process.env.RAYON_NUM_THREADS = '7';
    const { hooks } = await setupPlugin({
      options: { mode: 'multi' },
      appDirectory,
    });
    await hooks.modifyBuilderEnvironments({ environments: environments() });
    await hooks.onAfterBuild({});
    expect(process.env.RAYON_NUM_THREADS).toBe('7');
    expect(readChildRecord(appDirectory).rayonThreads).not.toBe('7');
  });

  it('fails the build with the child log tail when the child fails', async () => {
    process.env.FAKE_CHILD_FAIL = '1';
    const { hooks } = await setupPlugin({
      options: { mode: 'multi' },
      appDirectory,
    });
    await hooks.modifyBuilderEnvironments({ environments: environments() });
    await expect(hooks.onAfterBuild({})).rejects.toThrow(
      /code=3[\s\S]*fake server build failure/,
    );
    expect(
      fs.existsSync(path.join(appDirectory, 'dist', 'bundles', 'main.js')),
    ).toBe(false);
  });

  it('falls back in auto mode when memory is short', async () => {
    const { hooks } = await setupPlugin({
      options: { mode: 'auto', minMemoryGiB: os.totalmem() / GIB + 1 },
      appDirectory,
    });
    const envs = environments();
    expect(
      await hooks.modifyBuilderEnvironments({ environments: envs }),
    ).toEqual({
      environments: envs,
    });
    expect(fs.existsSync(path.join(appDirectory, 'child-record.json'))).toBe(
      false,
    );
  });

  it('falls back when Rsdoctor, SSG, RSC or an extra environment is present', async () => {
    process.env.RSDOCTOR = 'true';
    let setup = await setupPlugin({ options: { mode: 'multi' }, appDirectory });
    let envs = environments();
    expect(
      await setup.hooks.modifyBuilderEnvironments({ environments: envs }),
    ).toEqual({ environments: envs });
    delete process.env.RSDOCTOR;

    for (const normalizedConfig of [
      { output: { ssg: false, ssgByEntries: { index: true } }, server: {} },
      { output: {}, server: { rsc: true } },
    ]) {
      setup = await setupPlugin({
        options: { mode: 'multi' },
        appDirectory,
        normalizedConfig,
      });
      envs = environments();
      expect(
        await setup.hooks.modifyBuilderEnvironments({ environments: envs }),
      ).toEqual({ environments: envs });
    }

    setup = await setupPlugin({ options: { mode: 'multi' }, appDirectory });
    const withWorker = {
      ...environments(),
      workerSSR: { output: { target: 'web-worker' } },
    };
    expect(
      await setup.hooks.modifyBuilderEnvironments({ environments: withWorker }),
    ).toEqual({ environments: withWorker });
    expect(fs.existsSync(path.join(appDirectory, 'child-record.json'))).toBe(
      false,
    );
  });

  it('finds the server environment by target when it is not named server', async () => {
    const { hooks } = await setupPlugin({
      options: { mode: 'multi' },
      appDirectory,
    });
    const result = await hooks.modifyBuilderEnvironments({
      environments: {
        web: { output: { target: 'web' } },
        ssr: { output: { target: 'node' } },
      },
    });
    expect(Object.keys(result.environments)).toEqual(['web']);
    await hooks.onAfterBuild({});
    expect(readChildRecord(appDirectory).role).toBe('server');
  });

  describe('in the server build process', () => {
    beforeEach(() => {
      process.env.MODERN_BUILD_PROCESS_ROLE = 'server';
    });

    it('redirects dist and the temp directory', async () => {
      const { hooks, updates } = await setupPlugin({ appDirectory });
      const resolved: any = {
        output: { distPath: { root: 'dist' }, tempDir: undefined },
      };
      const result = await hooks.modifyResolvedConfig(resolved);
      expect(result.output.distPath.root).toBe('dist.server-stage');
      expect(result.output.tempDir).toBe(
        path.join('node_modules', '.modern-js-server'),
      );
      expect(updates[0]).toEqual({
        distDirectory: path.join(appDirectory, 'dist.server-stage'),
        internalDirectory: path.join(
          appDirectory,
          'node_modules/.modern-js-server',
        ),
      });
    });

    it('keeps only the server environment and never spawns', async () => {
      const { hooks } = await setupPlugin({
        options: { mode: 'multi' },
        appDirectory,
      });
      const result = await hooks.modifyBuilderEnvironments({
        environments: environments(),
      });
      expect(Object.keys(result.environments)).toEqual(['server']);
      await hooks.onAfterBuild({});
      expect(fs.existsSync(path.join(appDirectory, 'child-record.json'))).toBe(
        false,
      );
    });

    it('drops excluded Rspack plugins by constructor name', async () => {
      class PerfseePlugin {}
      class KeepMePlugin {}
      const { hooks } = await setupPlugin({
        appDirectory,
        options: { childExcludePlugins: ['PerfseePlugin'] },
      });
      const config = {
        plugins: [new PerfseePlugin(), new KeepMePlugin(), null],
      };
      const result = await hooks.modifyRspackConfig(config, {});
      expect(result.plugins.map((p: any) => p?.constructor?.name)).toEqual([
        'KeepMePlugin',
        undefined,
      ]);
    });
  });
});
