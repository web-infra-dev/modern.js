import fs from 'fs';
import path from 'path';
import { JS_EXTENSIONS, getArgv, getCommand } from '@modern-js/utils';
import { transform } from '@swc/core';
import { parse } from 'es-module-lexer';

export const walkDirectory = (dir: string): string[] => {
  const files: string[] = [];
  const walk = (current: string) => {
    for (const dirent of fs.readdirSync(current, { withFileTypes: true })) {
      const filePath = path.join(current, dirent.name);
      // Only stat symlinks, so they are followed like before.
      const isDirectory = dirent.isSymbolicLink()
        ? fs.statSync(filePath).isDirectory()
        : dirent.isDirectory();
      if (isDirectory) {
        walk(filePath);
      } else {
        files.push(filePath);
      }
    }
  };
  walk(dir);
  return files;
};

export const parseModule = async ({
  source,
  filename,
}: {
  source: string;
  filename: string;
}) => {
  let content = source;

  if (JS_EXTENSIONS.some(ext => filename.endsWith(ext))) {
    const ext = path.extname(filename);
    const isTs = ext === '.ts' || ext === '.tsx';
    const isJsx = ext === '.jsx' || ext === '.tsx';
    const result = await transform(content, {
      filename,
      isModule: true,
      module: { type: 'es6' },
      jsc: {
        parser: isTs
          ? { syntax: 'typescript', tsx: isJsx, decorators: true }
          : { syntax: 'ecmascript', jsx: isJsx, decorators: true },
        transform: { legacyDecorator: true },
        target: 'es2022',
        keepClassNames: true,
      },
    });
    content = result.code;
  }

  return await parse(content);
};

const buildCommands = [
  'dev',
  'start',
  'build',
  'inspect',
  'deploy',
  'dev-worker',
];

/**
 * Detects CLI invocations that only print help (`--help` / `-h`, including
 * compound flags such as `dev --config foo.ts --help`) or the framework version
 * (`--version` / `-V`). Stops scanning at `--`.
 *
 * Shared by the command lock plugin and both directory cleanups so help/version
 * invocations never take locks or wipe output directories.
 */
export const isHelpOnlyCommand = () => {
  const argv = getArgv();
  const doubleDashIndex = argv.indexOf('--');
  const args = doubleDashIndex === -1 ? argv : argv.slice(0, doubleDashIndex);
  // Other commands can own --version as an input (e.g. upgrade --version 3).
  const builtIn = buildCommands.includes(args[0]);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      return true;
    }
    if ((i === 0 || builtIn) && (arg === '--version' || arg === '-V')) {
      return true;
    }
    // A required option value is data, even when it looks like a flag.
    if (
      arg === '-c' ||
      arg === '--config' ||
      arg === '--output' ||
      arg === '--env'
    ) {
      i++;
    }
  }
  return false;
};

export const checkIsBuildCommands = () => {
  const command = getCommand();

  return buildCommands.includes(command) && !isHelpOnlyCommand();
};

export const checkIsServeCommand = () => {
  const command = getCommand();

  return command === 'serve';
};

export const isSubDirOrEqual = (parent: string, child: string): boolean => {
  if (parent === child) {
    return true;
  }
  const relative = path.relative(parent, child);
  const isSubdir =
    relative && !relative.startsWith('..') && !path.isAbsolute(relative);
  return Boolean(isSubdir);
};
