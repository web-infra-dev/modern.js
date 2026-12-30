import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createCli } from '@modern-js/plugin/cli';
import {
  type AppTools,
  type AppUserConfig,
  type CliPlugin,
  appTools,
  resolveModernRsbuildConfig,
} from '../src';
import { run } from '../src/run';
const getLockDir = (appDir: string, metaName = 'modern-js') =>
  path.join(appDir, 'node_modules', '.cache', metaName, 'locks', 'v1');

const getProcessStartTimeForTest = (pid: number): number => {
  if (process.platform === 'linux') {
    try {
      return fs.statSync(`/proc/${pid}`).ctimeMs;
    } catch {
      // fall through
    }
  }
  return Date.now();
};

const spawnSleeper = (): ChildProcess =>
  spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], {
    stdio: 'ignore',
  });

const killChild = async (child: ChildProcess | undefined) => {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const closed = new Promise<void>(resolve => {
    child.once('close', () => resolve());
    setTimeout(resolve, 3000).unref?.();
  });
  try {
    if (process.platform !== 'win32') {
      try {
        child.kill('SIGCONT');
      } catch {
        // ignore
      }
    }
    child.kill('SIGKILL');
  } catch {
    // ignore
  }
  await closed;
};

const createTempApiApp = (configBody = 'export default {};') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modern-lock-test-'));
  fs.mkdirSync(path.join(dir, 'api'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'dist', 'marker.txt'), 'existing-dist');
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'lock-test-app', version: '1.0.0' }),
  );
  fs.writeFileSync(path.join(dir, 'modern.config.mjs'), configBody);
  return dir;
};

const writeExternalLock = (
  appDir: string,
  lock: Record<string, unknown>,
  metaName = 'modern-js',
) => {
  const lockDir = getLockDir(appDir, metaName);
  fs.mkdirSync(lockDir, { recursive: true });
  const filePath = path.join(lockDir, `${lock.pid}.lock`);
  fs.writeFileSync(filePath, JSON.stringify(lock, null, 2));
  return filePath;
};

const runCliInit = async ({
  appDir,
  argv,
  metaName = 'modern-js',
  config = {},
  extraPlugins = [],
  cli = createCli<AppTools>(),
}: {
  cli?: ReturnType<typeof createCli<AppTools>>;
  appDir: string;
  argv: string;
  metaName?: string;
  config?: AppUserConfig;
  extraPlugins?: CliPlugin<AppTools>[];
}) => {
  process.env.MODERN_ARGV = argv;
  const configPlugin: CliPlugin<AppTools> = {
    name: 'test-inline-config',
    setup(api) {
      api.config(() => config);
    },
  };
  const { appContext } = await cli.init({
    cwd: appDir,
    configFile: 'modern.config.mjs',
    metaName,
    version: '3.18.0',
    internalPlugins: [appTools(), configPlugin, ...extraPlugins],
    command: argv.split(/\s+/)[2] || 'dev',
  } as Parameters<typeof cli.init>[0]);
  return { hooks: appContext.hooks, appContext };
};

describe('output.lockDistPath & command lock', () => {
  const originalArgv = process.env.MODERN_ARGV;
  const originalLockMode = process.env.MODERN_LOCK_MODE;
  const originalPollMs = process.env.MODERN_DEV_LOCK_QUEUE_POLL_MS;
  const originalMutexWaitMs = process.env.MODERN_DEV_LOCK_MUTEX_WAIT_MS;
  const originalNodeEnv = process.env.NODE_ENV;
  const originalPort = process.env.PORT;
  const tempDirs: string[] = [];
  const children: ChildProcess[] = [];

  const trackDir = (dir: string) => {
    tempDirs.push(dir);
    return dir;
  };
  const trackChild = (child: ChildProcess) => {
    children.push(child);
    return child;
  };

  beforeEach(() => {
    delete process.env.MODERN_LOCK_MODE;
    delete process.env.PORT;
    process.env.MODERN_DEV_LOCK_QUEUE_POLL_MS = '50';
  });

  afterEach(async () => {
    for (const child of children.splice(0)) {
      await killChild(child);
    }
    for (const dir of tempDirs.splice(0)) {
      try {
        fs.chmodSync(path.join(dir, 'node_modules', '.cache'), 0o755);
      } catch {
        // ignore
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
    if (originalArgv === undefined) delete process.env.MODERN_ARGV;
    else process.env.MODERN_ARGV = originalArgv;
    if (originalLockMode === undefined) delete process.env.MODERN_LOCK_MODE;
    else process.env.MODERN_LOCK_MODE = originalLockMode;
    if (originalPollMs === undefined)
      delete process.env.MODERN_DEV_LOCK_QUEUE_POLL_MS;
    else process.env.MODERN_DEV_LOCK_QUEUE_POLL_MS = originalPollMs;
    if (originalMutexWaitMs === undefined)
      delete process.env.MODERN_DEV_LOCK_MUTEX_WAIT_MS;
    else process.env.MODERN_DEV_LOCK_MUTEX_WAIT_MS = originalMutexWaitMs;
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalPort === undefined) delete process.env.PORT;
    else process.env.PORT = originalPort;
    process.exitCode = undefined;
  });

  it('strips output.lockDistPath before passing output config to Rsbuild', async () => {
    const cwd = path.join(__dirname, 'fixtures/subcommand');
    const { rsbuildConfig } = await resolveModernRsbuildConfig({
      command: 'build',
      cwd,
      configPath: path.join(cwd, 'config.ts'),
      modifyModernConfig: () => ({
        output: { lockDistPath: 'strict' },
        plugins: [appTools()],
      }),
    });
    expect(rsbuildConfig.output).not.toHaveProperty('lockDistPath');
  });

  it('defaults to warn mode: prints structured warning with heartbeat age and continues without throwing', async () => {
    const appDir = trackDir(createTempApiApp());
    const holder = trackChild(spawnSleeper());
    writeExternalLock(appDir, {
      schemaVersion: 1,
      operation: 'dev',
      mode: 'shared',
      state: 'ready',
      persistent: true,
      hostname: os.hostname(),
      pid: holder.pid!,
      processStartedAt: getProcessStartTimeForTest(holder.pid!),
      port: 8080,
      urls: ['http://localhost:8080'],
      appDirectory: appDir,
      internalDirectory: path.join(appDir, 'node_modules', '.modern-js'),
      distDirectory: path.join(appDir, 'dist'),
      heartbeatAt: Date.now() - 4000,
    });

    const warnSpy = rstest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { hooks } = await runCliInit({
        appDir,
        argv: 'node modern dev',
      });
      const warnings = warnSpy.mock.calls.map(c => c.join(' ')).join('\n');
      expect(warnings).toContain('[EDEV_SERVER_RUNNING]');
      expect(warnings).toContain(`PID: ${holder.pid}`);
      expect(warnings).toContain('http://localhost:8080');
      expect(warnings).toContain('last heartbeat');
      expect(warnings).toContain('modern dev');
      expect(warnings).toContain('output.tempDir');
      expect(warnings).toContain('output.distPath.root');
      expect(warnings).toContain("output.lockDistPath = 'strict'");
      expect(warnings).toContain('MODERN_LOCK_MODE=strict');
      // Own lock file was still written so strict newcomers can observe it.
      expect(
        fs.existsSync(path.join(getLockDir(appDir), `${process.pid}.lock`)),
      ).toBe(true);
      await hooks.onBeforeExit.call();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('strict start needs both output and temporary directories isolated from dev', async () => {
    const appDir = trackDir(createTempApiApp());
    const holder = trackChild(spawnSleeper());
    writeExternalLock(appDir, {
      schemaVersion: 1,
      operation: 'dev',
      mode: 'shared',
      state: 'ready',
      persistent: true,
      hostname: os.hostname(),
      pid: holder.pid!,
      processStartedAt: getProcessStartTimeForTest(holder.pid!),
      appDirectory: appDir,
      internalDirectory: path.join(appDir, 'node_modules', '.modern-js'),
      distDirectory: path.join(appDir, 'dist'),
      heartbeatAt: Date.now(),
    });

    const start = (tempDir: string, root: string) => {
      fs.writeFileSync(
        path.join(appDir, 'modern.config.mjs'),
        `export default { output: { tempDir: ${JSON.stringify(tempDir)} } };`,
      );
      return runCliInit({
        appDir,
        argv: 'node modern start',
        config: {
          output: { lockDistPath: 'strict', tempDir, distPath: { root } },
        },
      });
    };
    const conflict = { code: 'EDEV_SERVER_RUNNING' };
    await expect(
      start('node_modules/.modern-js', 'dist-sg'),
    ).rejects.toMatchObject(conflict);
    await expect(start('tmp-sg', 'dist')).rejects.toMatchObject(conflict);
    const { hooks } = await start('tmp-sg', 'dist-sg');
    await hooks.onBeforeExit.call();
    expect(
      fs.readFileSync(path.join(appDir, 'dist', 'marker.txt'), 'utf8'),
    ).toBe('existing-dist');
  });

  it('protects the lock directory from cleanup even without another writer', async () => {
    const appDir = trackDir(createTempApiApp());
    const cache = path.join(appDir, 'node_modules', '.cache');
    const alias = path.join(appDir, 'alias');
    fs.mkdirSync(cache, { recursive: true });
    fs.symlinkSync(cache, alias, 'junction');
    const lockDir = getLockDir(appDir);
    const init = (tempDir: string, root = 'dist', command = 'dev') => {
      fs.writeFileSync(
        path.join(appDir, 'modern.config.mjs'),
        `export default { output: ${JSON.stringify({ tempDir, distPath: { root } })} };`,
      );
      return runCliInit({
        appDir,
        argv: `node modern ${command}`,
        config: { output: { lockDistPath: 'strict' } },
      });
    };

    for (const attempt of [
      () => init('node_modules/.cache'),
      () => init('alias/modern-js'),
      () => init('tmp', lockDir, 'build'),
      () => init('tmp', 'dist', 'inspect --output ../node_modules/.cache'),
    ]) {
      await expect(attempt()).rejects.toMatchObject({
        code: 'ELOCK_DIRECTORY_OVERLAP',
      });
      expect(fs.existsSync(lockDir)).toBe(false);
      expect(
        fs.readFileSync(path.join(appDir, 'dist', 'marker.txt'), 'utf8'),
      ).toBe('existing-dist');
    }

    const { hooks } = await init('node_modules/.cache/modern-js/tmp');
    expect(fs.existsSync(path.join(lockDir, `${process.pid}.lock`))).toBe(true);
    await hooks.onBeforeExit.call();
  });

  it('warns and continues without a lock when cleanup would delete it', async () => {
    const appDir = trackDir(
      createTempApiApp(
        "export default { output: { tempDir: 'node_modules/.cache' } };",
      ),
    );
    const warn = rstest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { hooks } = await runCliInit({ appDir, argv: 'node modern dev' });
      const warnings = warn.mock.calls.flat().join(' ');
      expect(warnings).toContain('[ELOCK_DIRECTORY_OVERLAP]');
      expect(warnings).toContain('output.tempDir');
      expect(fs.existsSync(getLockDir(appDir))).toBe(false);
      await hooks.onBeforeExit.call();
    } finally {
      warn.mockRestore();
    }
  });

  it('off mode skips the entire lock subsystem with zero disk IO', async () => {
    const appDir = trackDir(createTempApiApp());
    process.env.MODERN_LOCK_MODE = 'off';
    const { hooks } = await runCliInit({
      appDir,
      argv: 'node modern dev',
      config: { output: { lockDistPath: 'strict' } },
    });
    expect(fs.existsSync(getLockDir(appDir))).toBe(false);
    await hooks.onBeforeExit.call();
  });

  it('keeps unverified lock records and degrades only in warn mode', async () => {
    const appDir = trackDir(createTempApiApp());
    const dir = getLockDir(appDir);
    fs.mkdirSync(dir, { recursive: true });
    const broken = path.join(dir, 'unknown.lock');
    fs.writeFileSync(broken, '{');
    const init = (lockDistPath: 'strict' | 'warn') =>
      runCliInit({
        appDir,
        argv: 'node modern build',
        config: { output: { lockDistPath } },
      });
    await expect(init('strict')).rejects.toMatchObject({
      code: 'EUNSUPPORTED_LEASE',
    });
    expect(
      fs.readFileSync(path.join(appDir, 'dist', 'marker.txt'), 'utf8'),
    ).toBe('existing-dist');
    const { hooks } = await init('warn');
    await hooks.onBeforeExit.call();
    expect(fs.readFileSync(broken, 'utf8')).toBe('{');
  });

  it('refuses unsafe lock records before cleanup and accepts a repaired record', async () => {
    const appDir = trackDir(createTempApiApp());
    const holder = trackChild(spawnSleeper());
    const record = {
      schemaVersion: 1,
      operation: 'dev',
      mode: 'shared',
      state: 'ready',
      persistent: true,
      hostname: os.hostname(),
      pid: holder.pid!,
      processStartedAt: getProcessStartTimeForTest(holder.pid!),
      appDirectory: appDir,
      internalDirectory: path.join(appDir, 'tmp'),
      distDirectory: path.join(appDir, 'dist'),
    };
    const cli = createCli<AppTools>();
    const init = (lockDistPath: 'strict' | 'warn' = 'strict') =>
      runCliInit({
        cli,
        appDir,
        argv: 'node modern build',
        config: { output: { lockDistPath, cleanDistPath: true } },
      });
    const marker = path.join(appDir, 'dist', 'marker.txt');
    // Match each file name to its invalid PID to exercise identity checks.
    for (const pid of [0, 1.5]) {
      const invalid = writeExternalLock(appDir, { ...record, pid });
      await expect(init()).rejects.toMatchObject({
        code: 'EUNSUPPORTED_LEASE',
      });
      fs.unlinkSync(invalid);
    }
    const file = writeExternalLock(appDir, record);
    for (const patch of [
      { mode: undefined },
      { mode: 'exclusive' },
      { operation: 'unknown' },
      { operation: 'build' },
      { operation: 'unknown', mode: 'exclusive' },
      { hostname: 1 },
      { bootId: false },
      { processStartedAt: 0 },
      { additionalDirectories: [path.join(appDir, 'bad\0dir')] },
      { persistent: 'false' },
      { internalDirectory: 42 },
      { distDirectory: 'relative' },
      { additionalDirectories: 'dist' },
      { additionalDirectories: [null] },
      { schemaVersion: 2 },
      { pid: record.pid + 1 },
      { processStartedAt: null },
    ]) {
      const content = JSON.stringify({ ...record, ...patch });
      fs.writeFileSync(file, content);
      await expect(init()).rejects.toMatchObject({
        code: 'EUNSUPPORTED_LEASE',
        message: expect.stringContaining(file),
      });
      expect(fs.readFileSync(marker, 'utf8')).toBe('existing-dist');
      expect(fs.readFileSync(file, 'utf8')).toBe(content);
    }

    writeExternalLock(appDir, { ...record, schemaVersion: '1' });
    await expect(init()).rejects.toMatchObject({
      code: 'EUNSUPPORTED_LEASE',
      message: expect.stringContaining('Invalid lock format'),
    });

    // Older writers without a write set must still protect the whole app.
    writeExternalLock(appDir, {
      ...record,
      internalDirectory: undefined,
      distDirectory: undefined,
    });
    await expect(init()).rejects.toMatchObject({
      code: 'EBUILD_BLOCKED_BY_DEV',
    });
    writeExternalLock(appDir, record);
    await expect(init()).rejects.toMatchObject({
      code: 'EBUILD_BLOCKED_BY_DEV',
    });
    expect(fs.readFileSync(marker, 'utf8')).toBe('existing-dist');

    writeExternalLock(appDir, { ...record, mode: undefined });
    const warn = rstest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { hooks } = await init('warn');
      const warning = warn.mock.calls.flat().join(' ');
      expect(warning).toContain('[EUNSUPPORTED_LEASE]');
      expect(warning).toContain(file);
      expect(fs.existsSync(marker)).toBe(false);
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).not.toHaveProperty(
        'mode',
      );
      await hooks.onBeforeExit.call();
    } finally {
      warn.mockRestore();
    }
  });

  it('preserves an unverifiable registry owner even after the old grace period', async () => {
    const appDir = trackDir(createTempApiApp());
    const mutex = path.join(getLockDir(appDir), '.mutex');
    fs.mkdirSync(mutex, { recursive: true });
    const owner = path.join(mutex, 'owner.json');
    fs.writeFileSync(owner, '{');
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(mutex, past, past);
    process.env.MODERN_DEV_LOCK_MUTEX_WAIT_MS = '10';
    await expect(
      runCliInit({
        appDir,
        argv: 'node modern build',
        config: { output: { lockDistPath: 'strict', cleanDistPath: true } },
      }),
    ).rejects.toMatchObject({
      code: 'EDEVLOCK_BUSY',
      message: expect.stringContaining(mutex),
    });
    expect(fs.readFileSync(owner, 'utf8')).toBe('{');
    expect(
      fs.readFileSync(path.join(appDir, 'dist', 'marker.txt'), 'utf8'),
    ).toBe('existing-dist');
  });

  it('checks the inspect output path even when the default roots are isolated', async () => {
    const appDir = trackDir(createTempApiApp());
    const holder = trackChild(spawnSleeper());
    writeExternalLock(appDir, {
      schemaVersion: 1,
      operation: 'dev',
      mode: 'shared',
      state: 'ready',
      persistent: true,
      hostname: os.hostname(),
      pid: holder.pid!,
      processStartedAt: getProcessStartTimeForTest(holder.pid!),
      appDirectory: appDir,
      internalDirectory: path.join(appDir, 'tmp-dev'),
      distDirectory: path.join(appDir, 'dist'),
    });
    const inspect = (output: string) =>
      runCliInit({
        appDir,
        argv: `node modern inspect --output ${output}`,
        config: {
          output: { lockDistPath: 'strict', distPath: { root: 'other' } },
        },
      });
    for (const target of ['../dist/config', path.join(appDir, 'dist')]) {
      await expect(inspect(target)).rejects.toMatchObject({
        code: 'EBUILD_BLOCKED_BY_DEV',
      });
    }
    const { hooks } = await inspect('isolated');
    await hooks.onBeforeExit.call();
  });

  it('leaves a replacement session intact when an older command exits', async () => {
    const appDir = trackDir(createTempApiApp());
    const { hooks } = await runCliInit({
      appDir,
      argv: 'node modern build',
      config: { output: { lockDistPath: 'strict' } },
    });
    const file = path.join(getLockDir(appDir), `${process.pid}.lock`);
    const record = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(record.sessionId).toBeTruthy();
    fs.writeFileSync(
      file,
      JSON.stringify({ ...record, sessionId: 'replacement' }),
    );
    await hooks.onBeforeExit.call();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).sessionId).toBe(
      'replacement',
    );
  });

  it('strict mode rejects duplicate dev after port selection and before cleaning dist', async () => {
    const appDir = trackDir(createTempApiApp());
    const holder = trackChild(spawnSleeper());

    // Occupy a real TCP port to exercise the original port selection order.
    const occupied = net.createServer();
    await new Promise<void>(resolve => occupied.listen(0, '0.0.0.0', resolve));
    const occupiedPort = (occupied.address() as net.AddressInfo).port;

    writeExternalLock(appDir, {
      schemaVersion: 1,
      operation: 'dev',
      mode: 'shared',
      state: 'ready',
      persistent: true,
      hostname: os.hostname(),
      pid: holder.pid!,
      processStartedAt: getProcessStartTimeForTest(holder.pid!),
      port: occupiedPort,
      urls: [`http://localhost:${occupiedPort}`],
      appDirectory: appDir,
      internalDirectory: path.join(appDir, 'node_modules', '.modern-js'),
      distDirectory: path.join(appDir, 'dist'),
      heartbeatAt: Date.now(),
    });

    process.env.NODE_ENV = 'development';
    process.env.PORT = String(occupiedPort);
    let pluginPort: number | undefined;
    const capturePort: CliPlugin<AppTools> = {
      name: 'observe-port-before-prepare',
      setup(api) {
        api.modifyResolvedConfig(resolved => {
          pluginPort = api.getAppContext().port;
          return resolved;
        });
      },
    };
    try {
      await expect(
        runCliInit({
          appDir,
          argv: 'node modern dev',
          extraPlugins: [capturePort],
          config: { output: { lockDistPath: 'strict' } },
        }),
      ).rejects.toMatchObject({
        name: 'DevServerLockError',
        code: 'EDEV_SERVER_RUNNING',
      });

      // Dist directory was untouched (marker still exists).
      expect(
        fs.readFileSync(path.join(appDir, 'dist', 'marker.txt'), 'utf-8'),
      ).toBe('existing-dist');
      expect(pluginPort).toBeGreaterThan(0);
      expect(pluginPort).not.toBe(occupiedPort);
    } finally {
      await new Promise<void>(resolve => occupied.close(() => resolve()));
    }
  });

  it('bounds strict waits without removing an active writer', async () => {
    const appDir = trackDir(createTempApiApp());
    const holder = trackChild(spawnSleeper());
    const file = writeExternalLock(appDir, {
      schemaVersion: 1,
      operation: 'build',
      mode: 'exclusive',
      state: 'running',
      persistent: false,
      hostname: os.hostname(),
      pid: holder.pid!,
      processStartedAt: getProcessStartTimeForTest(holder.pid!),
      appDirectory: appDir,
      internalDirectory: path.join(appDir, 'tmp'),
      distDirectory: path.join(appDir, 'dist'),
    });
    const previous = process.env.MODERN_DEV_LOCK_QUEUE_TIMEOUT_MS;
    try {
      process.env.MODERN_DEV_LOCK_QUEUE_TIMEOUT_MS = '80';
      await expect(
        runCliInit({
          appDir,
          argv: 'node modern build',
          config: { output: { lockDistPath: 'strict' } },
        }),
      ).rejects.toMatchObject({
        code: 'ELOCK_QUEUE_TIMEOUT',
        instances: [{ pid: holder.pid }],
      });
      expect(fs.existsSync(file)).toBe(true);
    } finally {
      if (previous === undefined)
        delete process.env.MODERN_DEV_LOCK_QUEUE_TIMEOUT_MS;
      else process.env.MODERN_DEV_LOCK_QUEUE_TIMEOUT_MS = previous;
    }
  });

  it('protects a nested output through a directory alias and releases on off', async () => {
    const appDirectory = trackDir(createTempApiApp());
    const holder = trackChild(spawnSleeper());
    const dist = path.join(appDirectory, 'dist');
    const alias = path.join(appDirectory, 'alias');
    fs.symlinkSync(dist, alias, 'junction');
    writeExternalLock(appDirectory, {
      schemaVersion: 1,
      operation: 'dev',
      mode: 'shared',
      state: 'ready',
      persistent: true,
      hostname: os.hostname(),
      pid: holder.pid!,
      processStartedAt: getProcessStartTimeForTest(holder.pid!),
      appDirectory,
      internalDirectory: path.join(appDirectory, 'tmp-a'),
      distDirectory: dist,
    });
    const init = (tempDir: string, lockDistPath: 'strict' | 'off') => {
      fs.writeFileSync(
        path.join(appDirectory, 'modern.config.mjs'),
        `export default { output: { tempDir: ${JSON.stringify(tempDir)} } };`,
      );
      return runCliInit({
        appDir: appDirectory,
        argv: 'node modern build',
        config: { output: { lockDistPath, distPath: { root: 'dist2' } } },
      });
    };
    await expect(init(path.join(alias, 'sg'), 'strict')).rejects.toMatchObject({
      code: 'EBUILD_BLOCKED_BY_DEV',
    });
    await init('tmp-b', 'strict');
    const own = path.join(getLockDir(appDirectory), `${process.pid}.lock`);
    expect(fs.existsSync(own)).toBe(true);
    const next = await init('tmp-b', 'off');
    expect(fs.existsSync(own)).toBe(false);
    expect(
      fs.existsSync(path.join(getLockDir(appDirectory), `${holder.pid}.lock`)),
    ).toBe(true);
    await next.hooks.onBeforeExit.call();
  });

  it('strict mode queues finite builds and runs disjoint tempDir+distPath builds in parallel', async () => {
    const appDir = trackDir(createTempApiApp());
    const holder = trackChild(spawnSleeper());
    const holderLockPath = writeExternalLock(appDir, {
      schemaVersion: 1,
      operation: 'build',
      mode: 'exclusive',
      state: 'running',
      persistent: false,
      hostname: os.hostname(),
      pid: holder.pid!,
      processStartedAt: getProcessStartTimeForTest(holder.pid!),
      appDirectory: appDir,
      internalDirectory: path.join(appDir, 'node_modules', '.modern-js'),
      distDirectory: path.join(appDir, 'dist'),
      heartbeatAt: Date.now(),
    });

    // The CLI initializes the temp directory from the user config before
    // inline plugins run. Use separate configs as real parallel builds do.
    fs.writeFileSync(
      path.join(appDir, 'modern.config.mjs'),
      "export default { output: { tempDir: 'node_modules/.modern-js-sg' } };",
    );
    // Disjoint write set (both tempDir and distPath differ) runs immediately without waiting.
    const { hooks: parallelHooks } = await runCliInit({
      appDir,
      argv: 'node modern build',
      config: {
        output: {
          lockDistPath: 'strict',
          tempDir: 'node_modules/.modern-js-sg',
          distPath: { root: 'dist-sg' },
        },
      },
    });
    await parallelHooks.onBeforeExit.call();

    fs.writeFileSync(
      path.join(appDir, 'modern.config.mjs'),
      'export default {};',
    );
    // Overlapping write set queues until holder releases its lock.
    setTimeout(() => {
      fs.rmSync(holderLockPath, { force: true });
    }, 250);

    const started = Date.now();
    const { hooks: queuedHooks } = await runCliInit({
      appDir,
      argv: 'node modern build',
      config: { output: { lockDistPath: 'strict' } },
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(200);
    await queuedHooks.onBeforeExit.call();
  });

  it('mixed mode: warn holder is respected by strict newcomer; strict holder is not blocked by warn newcomer', async () => {
    const appDir = trackDir(createTempApiApp());
    const holder = trackChild(spawnSleeper());

    // 1. Holder ran in warn mode (still wrote its lock file) -> strict newcomer blocks.
    writeExternalLock(appDir, {
      schemaVersion: 1,
      operation: 'dev',
      mode: 'shared',
      state: 'ready',
      persistent: true,
      hostname: os.hostname(),
      pid: holder.pid!,
      processStartedAt: getProcessStartTimeForTest(holder.pid!),
      appDirectory: appDir,
      internalDirectory: path.join(appDir, 'node_modules', '.modern-js'),
      distDirectory: path.join(appDir, 'dist'),
      heartbeatAt: Date.now(),
    });
    await expect(
      runCliInit({
        appDir,
        argv: 'node modern build',
        config: { output: { lockDistPath: 'strict' } },
      }),
    ).rejects.toMatchObject({ code: 'EBUILD_BLOCKED_BY_DEV' });

    // 2. Holder ran in strict mode -> warn newcomer warns and still proceeds (including dist cleanup).
    const warnSpy = rstest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { hooks } = await runCliInit({
        appDir,
        argv: 'node modern build',
        config: { output: { lockDistPath: 'warn' } },
      });
      expect(warnSpy.mock.calls.map(c => c.join(' ')).join('\n')).toContain(
        '[EBUILD_BLOCKED_BY_DEV]',
      );
      expect(fs.existsSync(path.join(appDir, 'dist', 'marker.txt'))).toBe(
        false,
      );
      await hooks.onBeforeExit.call();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('skips lock and directory cleanup for compound --help and --version flags even in strict mode', async () => {
    const appDir = trackDir(createTempApiApp());
    const holder = trackChild(spawnSleeper());
    writeExternalLock(appDir, {
      schemaVersion: 1,
      operation: 'dev',
      mode: 'shared',
      state: 'ready',
      persistent: true,
      hostname: os.hostname(),
      pid: holder.pid!,
      processStartedAt: getProcessStartTimeForTest(holder.pid!),
      appDirectory: appDir,
      internalDirectory: path.join(appDir, 'node_modules', '.modern-js'),
      distDirectory: path.join(appDir, 'dist'),
      heartbeatAt: Date.now(),
    });

    for (const argv of [
      'node modern dev --config foo.ts --help',
      'node modern build -c bar.ts -h',
      'node modern build --version',
      'node modern dev --config foo.ts -V',
      'node modern --version',
      'node modern -V',
    ]) {
      await runCliInit({
        appDir,
        argv,
        config: { output: { lockDistPath: 'strict' } },
      });
      expect(
        fs.readFileSync(path.join(appDir, 'dist', 'marker.txt'), 'utf-8'),
      ).toBe('existing-dist');
      expect(
        fs.existsSync(path.join(getLockDir(appDir), `${process.pid}.lock`)),
      ).toBe(false);
    }
  });

  it('never deletes a lock held by a paused (SIGSTOP) live process even with an ancient heartbeat', async () => {
    if (process.platform === 'win32') {
      return;
    }
    const appDir = trackDir(createTempApiApp());
    const holder = trackChild(spawnSleeper());
    const lockFile = writeExternalLock(appDir, {
      schemaVersion: 1,
      operation: 'dev',
      mode: 'shared',
      state: 'ready',
      persistent: true,
      hostname: os.hostname(),
      pid: holder.pid!,
      processStartedAt: getProcessStartTimeForTest(holder.pid!),
      appDirectory: appDir,
      internalDirectory: path.join(appDir, 'node_modules', '.modern-js'),
      distDirectory: path.join(appDir, 'dist'),
      // 10 minutes stale heartbeat: must NEVER cause lock deletion.
      heartbeatAt: Date.now() - 10 * 60 * 1000,
    });

    holder.kill('SIGSTOP');
    await expect(
      runCliInit({
        appDir,
        argv: 'node modern build',
        config: { output: { lockDistPath: 'strict' } },
      }),
    ).rejects.toMatchObject({ code: 'EBUILD_BLOCKED_BY_DEV' });

    expect(fs.existsSync(lockFile)).toBe(true);
    expect(
      fs.readFileSync(path.join(appDir, 'dist', 'marker.txt'), 'utf-8'),
    ).toBe('existing-dist');
  });

  it('never deletes cross-hostname locks and softens kill guidance', async () => {
    const appDir = trackDir(createTempApiApp());
    // Dead PID locally, but created on a different container/host: must NOT be deleted.
    const foreignLock = writeExternalLock(appDir, {
      schemaVersion: 1,
      operation: 'dev',
      mode: 'shared',
      state: 'ready',
      persistent: true,
      hostname: 'other-container-host',
      pid: 999_999,
      processStartedAt: Date.now() - 60_000,
      appDirectory: appDir,
      internalDirectory: path.join(appDir, 'node_modules', '.modern-js'),
      distDirectory: path.join(appDir, 'dist'),
      heartbeatAt: Date.now() - 12_000,
    });

    const warnSpy = rstest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { hooks } = await runCliInit({
        appDir,
        argv: 'node modern dev',
        config: { output: { lockDistPath: 'warn' } },
      });
      const out = warnSpy.mock.calls.map(c => c.join(' ')).join('\n');
      expect(out).toContain('other-container-host');
      expect(out).toContain('MODERN_LOCK_MODE=off');
      expect(out).not.toContain('kill 999999');
      expect(fs.existsSync(foreignLock)).toBe(true);
      await hooks.onBeforeExit.call();
    } finally {
      warnSpy.mockRestore();
    }

    await expect(
      runCliInit({
        appDir,
        argv: 'node modern dev',
        config: { output: { lockDistPath: 'strict' } },
      }),
    ).rejects.toMatchObject({ code: 'EDEV_SERVER_RUNNING' });
    expect(fs.existsSync(foreignLock)).toBe(true);
  });

  it('degrades on read-only lock dir in warn without swallowing build errors, and fails fast in strict', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      return;
    }
    const appDir = trackDir(createTempApiApp());
    const cacheDir = path.join(appDir, 'node_modules', '.cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.chmodSync(cacheDir, 0o555);

    const warnSpy = rstest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // warn degrades cleanly and does NOT swallow a downstream onPrepare failure.
      const failingPlugin: CliPlugin<AppTools> = {
        name: 'downstream-fail-plugin',
        pre: ['@modern-js/plugin-dev-lock'],
        setup(api) {
          api.onPrepare(() => {
            throw new Error('real-downstream-prepare-failure');
          });
        },
      };
      await expect(
        runCliInit({
          appDir,
          argv: 'node modern build',
          config: { output: { lockDistPath: 'warn' } },
          extraPlugins: [failingPlugin],
        }),
      ).rejects.toThrow('real-downstream-prepare-failure');
      expect(warnSpy.mock.calls.map(c => c.join(' ')).join('\n')).toContain(
        'lock check degraded',
      );

      // strict surfaces the real IO error immediately.
      await expect(
        runCliInit({
          appDir,
          argv: 'node modern build',
          config: { output: { lockDistPath: 'strict' } },
        }),
      ).rejects.toThrow(/EACCES|EPERM/);
    } finally {
      warnSpy.mockRestore();
      fs.chmodSync(cacheDir, 0o755);
    }
  });

  it('evaluates lock conflicts against directories modified by later plugins in modifyResolvedConfig', async () => {
    const appDir = trackDir(createTempApiApp());
    const holder = trackChild(spawnSleeper());
    // Holder occupies default `dist` and `.modern-js`.
    writeExternalLock(appDir, {
      schemaVersion: 1,
      operation: 'dev',
      mode: 'shared',
      state: 'ready',
      persistent: true,
      hostname: os.hostname(),
      pid: holder.pid!,
      processStartedAt: getProcessStartTimeForTest(holder.pid!),
      appDirectory: appDir,
      internalDirectory: path.join(appDir, 'node_modules', '.modern-js'),
      distDirectory: path.join(appDir, 'dist'),
      heartbeatAt: Date.now(),
    });

    const redirectDirsPlugin: CliPlugin<AppTools> = {
      name: 'redirect-output-dirs',
      setup(api) {
        api.modifyResolvedConfig(resolved => {
          resolved.output = {
            ...resolved.output,
            tempDir: 'node_modules/.custom-temp',
            distPath: {
              ...(resolved.output?.distPath || {}),
              root: 'dist-custom',
            },
          };
          return resolved;
        });
      },
    };

    // The existing cleanup still targets the context directory.
    const marker = path.join(appDir, 'dist', 'live.txt');
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, 'live');
    await expect(
      runCliInit({
        appDir,
        argv: 'node modern build',
        config: { output: { lockDistPath: 'strict', cleanDistPath: true } },
        extraPlugins: [redirectDirsPlugin],
      }),
    ).rejects.toMatchObject({ code: 'EBUILD_BLOCKED_BY_DEV' });
    expect(fs.readFileSync(marker, 'utf8')).toBe('live');

    // Now lock the redirected dist-custom directory: strict build MUST detect it.
    writeExternalLock(appDir, {
      schemaVersion: 1,
      operation: 'dev',
      mode: 'shared',
      state: 'ready',
      persistent: true,
      hostname: os.hostname(),
      pid: holder.pid!,
      processStartedAt: getProcessStartTimeForTest(holder.pid!),
      appDirectory: appDir,
      internalDirectory: path.join(appDir, 'node_modules', '.other-temp'),
      distDirectory: path.join(appDir, 'dist-custom'),
      heartbeatAt: Date.now(),
    });

    await expect(
      runCliInit({
        appDir,
        argv: 'node modern build',
        config: { output: { lockDistPath: 'strict' } },
        extraPlugins: [redirectDirsPlugin],
      }),
    ).rejects.toMatchObject({ code: 'EBUILD_BLOCKED_BY_DEV' });
  });

  it('uses dynamic CLI command name from metaName in warnings and strict errors', async () => {
    const appDir = trackDir(
      createTempApiApp(
        "export default { output: { lockDistPath: 'strict' } };",
      ),
    );
    const holder = trackChild(spawnSleeper());
    writeExternalLock(
      appDir,
      {
        schemaVersion: 1,
        operation: 'dev',
        mode: 'shared',
        state: 'ready',
        persistent: true,
        hostname: os.hostname(),
        pid: holder.pid!,
        processStartedAt: getProcessStartTimeForTest(holder.pid!),
        appDirectory: appDir,
        internalDirectory: path.join(appDir, 'node_modules', '.edenx'),
        distDirectory: path.join(appDir, 'dist'),
        heartbeatAt: Date.now(),
      },
      'edenx',
    );

    const warnSpy = rstest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // MODERN_LOCK_MODE=warn overrides modern.config.mjs's output.lockDistPath: 'strict'.
      process.env.MODERN_LOCK_MODE = 'warn';
      const { hooks } = await runCliInit({
        appDir,
        argv: 'node edenx dev',
        metaName: 'edenx',
      });
      const warnOut = warnSpy.mock.calls.map(c => c.join(' ')).join('\n');
      expect(warnOut).toContain('edenx dev');
      expect(warnOut).toContain('output.tempDir');
      expect(warnOut).toContain('output.distPath.root');
      await hooks.onBeforeExit.call();
    } finally {
      delete process.env.MODERN_LOCK_MODE;
      warnSpy.mockRestore();
    }

    // Verify run() prints formatted error using metaName and rethrows DevServerLockError.
    const errSpy = rstest.spyOn(console, 'error').mockImplementation(() => {});
    const originalProcessArgv = process.argv;
    try {
      // The unit job only builds workspace dependencies. Supply the same
      // appTools plugin used by cli.init without importing an absent dist.
      const runConfigBase = path.join(appDir, 'modern.run.config');
      const fixture = globalThis as typeof globalThis & {
        __modernLockTestPlugin?: CliPlugin<AppTools>;
      };
      fixture.__modernLockTestPlugin = appTools();
      fs.writeFileSync(
        `${runConfigBase}.mjs`,
        `export default { plugins: [globalThis.__modernLockTestPlugin], output: { lockDistPath: 'strict' } };`,
      );
      process.argv = ['node', 'edenx', 'dev'];
      process.env.MODERN_ARGV = 'node edenx dev';
      await expect(
        run({
          cwd: appDir,
          metaName: 'edenx',
          configFile: runConfigBase,
          version: '3.18.0',
        }),
      ).rejects.toMatchObject({
        name: 'DevServerLockError',
        code: 'EDEV_SERVER_RUNNING',
      });
      const errOut = errSpy.mock.calls.map(c => c.join(' ')).join('\n');
      expect(errOut).toContain('edenx dev');
      expect(errOut).toContain('output.tempDir');
      expect(errOut).toContain('output.distPath.root');
    } finally {
      Reflect.deleteProperty(globalThis, '__modernLockTestPlugin');
      process.argv = originalProcessArgv;
      errSpy.mockRestore();
    }
  });
});
