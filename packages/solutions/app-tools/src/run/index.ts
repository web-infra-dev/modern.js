import { initAppDir } from '@modern-js/plugin/cli';
import { run as CLIPluginRun } from '@modern-js/plugin/run';
import type { InternalPlugins } from '@modern-js/types';
import { chalk, minimist } from '@modern-js/utils';
import { rememberRunOptions } from '../builder/parallel';
import { handleSetupResult } from '../compat/hooks';
import {
  isDevServerLockError,
  printDevServerLockError,
} from '../utils/devLock';
import { getConfigFile } from '../utils/getConfigFile';
import { loadInternalPlugins } from '../utils/loadPlugins';

export interface RunOptions {
  cwd?: string;
  configFile?: string;
  metaName?: string;
  statePluginName?: string;
  internalPlugins?: InternalPlugins;
  initialLog?: string;
  version: string;
}
export async function createRunOptions({
  cwd,
  initialLog,
  metaName = 'modern-js',
  version,
  internalPlugins,
  configFile,
}: RunOptions) {
  const nodeVersion = process.versions.node;
  const [major, minor] = nodeVersion.split('.').map(Number);

  // Keep in sync with `engines.node` (`^22.18.0 || >=24.3.0`).
  if (major < 22 || (major === 22 && minor < 18)) {
    console.warn(`
  ${chalk.bgRed.white.bold(' ⚠️ UNSUPPORTED NODE.JS VERSION ⚠️ ')}

  ${chalk.yellow('▸ Detected Runtime:')}  ${chalk.yellow.bold(`Node.js v${nodeVersion}`)}
  ${chalk.green('▸ Required Minimum:')} ${chalk.green.bold('Node.js v22.18.0')}
  ${chalk.green('▸ Recommended:')} ${chalk.green.bold('Node.js 26 LTS')}

  ${chalk.cyan('Upgrade Node.js:')}
    ${chalk.gray('├──')} ${chalk.yellow('With nvm')}
       ${chalk.bold('nvm install 26 --lts && nvm use 26')}
    ${chalk.gray('├──')} ${chalk.yellow('Manual Installation')}
       ${chalk.underline('https://nodejs.org/en/download')}
    ${chalk.gray('└──')} ${chalk.yellow('Environment Verification')}
       ${chalk.bold('node -v')}

  ${chalk.hex('#AAAAAA').italic('Modern.js may fail to start on this Node.js version.')}
      `);
  }
  const command = process.argv[2];

  const cliParams = minimist<{
    c?: string;
    config?: string;
  }>(process.argv.slice(2));
  /**
   * Commands that support specify config files
   * `new` command need to use `--config-file` params,because `--config` is already used
   */
  const SUPPORT_CONFIG_PARAM_COMMANDS = [
    'dev',
    'build',
    'deploy',
    'start',
    'serve',
    'inspect',
    'info',
    'upgrade',
  ];

  let customConfigFile;

  if (SUPPORT_CONFIG_PARAM_COMMANDS.includes(command)) {
    customConfigFile = cliParams.config || cliParams.c;
  }

  if (command === 'new') {
    customConfigFile = cliParams['config-file'];
  }

  const appDirectory = await initAppDir(cwd);
  const finalConfigFile: string = customConfigFile || getConfigFile(configFile);

  const plugins = await loadInternalPlugins(appDirectory, internalPlugins);

  return {
    cwd,
    version,
    initialLog: initialLog || `Modern.js Framework v${version}`,
    configFile: finalConfigFile,
    metaName,
    internalPlugins: plugins,
    handleSetupResult,
  };
}

export async function run(options: RunOptions) {
  rememberRunOptions(options);
  const runOptions = await createRunOptions(options);
  try {
    await CLIPluginRun(runOptions);
  } catch (err) {
    // Lock conflicts in strict mode are expected, user-facing outcomes: print
    // an actionable message instead of a stack trace, then re-throw so `run()`
    // keeps its rejection semantics for programmatic callers (the CLI bin
    // catches the typed error and exits without printing it a second time).
    if (isDevServerLockError(err)) {
      printDevServerLockError(err, runOptions.metaName);
      process.exitCode = 1;
    }
    throw err;
  }
}
