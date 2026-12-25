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

/**
 * Detects CLI invocations that only print help (`--help` / `-h`, including
 * compound flags such as `dev --config foo.ts --help`) or root version
 * (`--version` / `-V`). Stops scanning at `--`.
 *
 * Shared by the command lock plugin and both directory cleanups so help/version
 * invocations never take locks or wipe output directories.
 */
export const isHelpOnlyCommand = () => {
  const argv = getArgv();
  const doubleDashIndex = argv.indexOf('--');
  const args = doubleDashIndex === -1 ? argv : argv.slice(0, doubleDashIndex);
  if (args.length === 0) {
    return false;
  }
  if (args[0] === '--version' || args[0] === '-V') {
    return true;
  }
  return args.some(arg => arg === '--help' || arg === '-h');
};

export const checkIsBuildCommands = () => {
  const buildCommands = [
    'dev',
    'start',
    'build',
    'inspect',
    'deploy',
    'dev-worker',
  ];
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
