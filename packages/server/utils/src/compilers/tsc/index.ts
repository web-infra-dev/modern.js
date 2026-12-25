import path from 'path';
import {
  fs,
  getAliasConfig,
  logger,
  readTsConfigWithExtends,
} from '@modern-js/utils';
import type { CompilerOverrides, CompileFunc } from '../../common';
import { copyFiles } from '../swc';
import { listRootFiles } from '../swc/files';
import {
  createSpecifierRewriter,
  rewriteSpecifiersWithShifts,
} from '../swc/specifiers';
import {
  reportTypeCheck,
  runTypeCheck,
  validateCompilerOverrides,
} from '../swc/typecheck';
import { shiftInlineSourceMap, shiftSourceMapFile } from './sourcemap';

const JS_OUTPUT = /\.[cm]?js$/;
const DECLARATION_OUTPUT = /\.d\.[cm]?ts$/;
// JavaScript entries need `allowJs` to be part of the program.
const JS_ENTRY = /\.(c|m)?jsx?$/;

// tsconfig `files` only understands forward slashes.
const toPosix = (file: string) => file.split(path.sep).join(path.posix.sep);

/**
 * Resolve the required entries to absolute files that exist on disk,
 * deduplicated. app-tools passes absolute paths; relative ones resolve
 * against `appDirectory`.
 */
const resolveRequiredEntries = (
  entries: string[] | undefined,
  appDirectory: string,
): string[] => {
  const resolved = new Set<string>();
  for (const entry of entries ?? []) {
    const absolute = path.resolve(appDirectory, entry);
    if (fs.existsSync(absolute)) {
      resolved.add(absolute);
    }
  }
  return [...resolved];
};

/**
 * The JavaScript path tsc emits for a source entry whose `rootDir` is
 * `appDirectory` and `outDir` is `distDir`, mirroring the source tree.
 */
export const getEmittedPath = (
  entry: string,
  appDirectory: string,
  distDir: string,
) =>
  path
    .join(distDir, path.relative(appDirectory, entry))
    .replace(/\.(ts|tsx|js|jsx)$/, '.js')
    .replace(/\.(mts|mjs)$/, '.mjs')
    .replace(/\.(cts|cjs)$/, '.cjs');

const findMissingEntries = (
  entries: string[],
  appDirectory: string,
  distDir: string,
  emitted: string[],
) => {
  const emittedFiles = new Set(emitted.map(file => path.normalize(file)));
  return entries
    .map(entry => ({
      entry,
      output: getEmittedPath(entry, appDirectory, distDir),
    }))
    .filter(({ output }) => {
      const normalizedOutput = path.normalize(output);
      return (
        !emittedFiles.has(normalizedOutput) && !fs.existsSync(normalizedOutput)
      );
    });
};

const formatMissingEntriesError = (
  missing: { entry: string; output: string }[],
  appDirectory: string,
  tsconfigPath: string,
) =>
  `Required server ${missing.length === 1 ? 'entry was' : 'entries were'} not emitted by TypeScript: ${missing
    .map(
      ({ entry, output }) =>
        `${toPosix(path.relative(appDirectory, output))} (from ${toPosix(
          path.relative(appDirectory, entry),
        )})`,
    )
    .join(
      ', ',
    )}. Check the TypeScript diagnostics above, if any, and the tsconfig at ${toPosix(
    path.relative(appDirectory, tsconfigPath),
  )}. Use \`server.tsconfigPath\` to compile the server with a separate tsconfig.`;

/**
 * Compile `api/`, `server/` and `shared/` with the project's own `tsc`
 * command: one run type-checks and emits the whole program, as the
 * in-process TypeScript compile did, so the output keeps tsc's semantics
 * (const enums, elided type-only exports, decorator metadata). The command
 * works with every TypeScript version, including 7, which no longer ships
 * the JS API. tsc does not rewrite `paths` aliases, so the emitted files get
 * them rewritten to relative specifiers afterwards, together with the `.js`
 * extensions native ESM output needs.
 */
export const compileByTsc: CompileFunc = async (
  appDirectory,
  config,
  compileOptions,
) => {
  const { sourceDirs, distDir, tsconfigPath, compilerOverrides } =
    compileOptions;
  if (!tsconfigPath) {
    return;
  }
  validateCompilerOverrides(compilerOverrides);
  logger.info('Compiling server code...');

  const { compilerOptions } = readTsConfigWithExtends(tsconfigPath);
  const programFiles = await listRootFiles({
    tsconfigPath,
    sourceDirs,
    distDir,
    allowJs: Boolean(compilerOptions.allowJs),
  });
  // Required entries such as `server/<meta>.server.ts` and `server/cache.ts`
  // may be excluded by the project tsconfig `include`; append the ones that
  // exist so the temp config's `files` keeps them in the emit program. Their
  // imports join the program as usual.
  const entries = resolveRequiredEntries(compileOptions.entries, appDirectory);
  const rootFiles = [...new Set([...programFiles, ...entries].map(toPosix))];
  const overrides: CompilerOverrides | undefined = entries.some(entry =>
    JS_ENTRY.test(entry),
  )
    ? { ...compilerOverrides, allowJs: true }
    : compilerOverrides;
  const jsx = String(compilerOptions.jsx ?? '').toLowerCase();
  const check = runTypeCheck({
    appDirectory,
    tsconfigPath,
    sourceDirs,
    distDir,
    programFiles: rootFiles,
    compilerOverrides: overrides,
    declaration: Boolean(
      compilerOptions.declaration || compilerOptions.composite,
    ),
    emit: true,
    // JSX has to become calls Node can run.
    jsx: !jsx || jsx === 'preserve' ? 'react-jsx' : undefined,
  });
  if (!check) {
    return;
  }

  const { paths = {}, absoluteBaseUrl = './' } = getAliasConfig(config.alias, {
    appDirectory,
    tsconfigPath,
  });
  const rewrite = createSpecifierRewriter(
    absoluteBaseUrl,
    paths,
    compileOptions.moduleType,
  );
  if (rewrite) {
    await Promise.all(
      check.emitted
        .filter(file => JS_OUTPUT.test(file) || DECLARATION_OUTPUT.test(file))
        .map(async file => {
          // The output mirrors the source tree, so specifiers are resolved
          // from where the source file lives.
          const importer = path.join(
            appDirectory,
            path.relative(distDir, file),
          );
          const source = await fs.readFile(file, 'utf8');
          const { code, shifts } = rewriteSpecifiersWithShifts(
            source,
            importer,
            rewrite,
            {
              typescript: DECLARATION_OUTPUT.test(file),
              requires: JS_OUTPUT.test(file),
            },
          );
          if (code === source) {
            return;
          }
          // tsc mapped the text before the rewrite; keep its maps in step.
          await fs.writeFile(file, shiftInlineSourceMap(code, shifts));
          const mapFile = `${file}.map`;
          if (await fs.pathExists(mapFile)) {
            await fs.writeFile(
              mapFile,
              shiftSourceMapFile(await fs.readFile(mapFile, 'utf8'), shifts),
            );
          }
        }),
    );
  }

  for (const source of sourceDirs) {
    await copyFiles(source, distDir, appDirectory);
  }

  reportTypeCheck(check, {
    appDirectory,
    tsconfigPath,
    compilerOptions,
    throwErrorInsteadOfExit: compileOptions.throwErrorInsteadOfExit,
    tsconfigUpgradeHint: compileOptions.tsconfigUpgradeHint,
  });

  // A successful tsc run must have emitted every required entry. When tsc
  // reported diagnostics, reportTypeCheck already exits or throws (or logs
  // for opt-in BFF builds), so the missing-entry check only runs on success.
  if (check.ok && entries.length > 0) {
    const missing = findMissingEntries(
      entries,
      appDirectory,
      distDir,
      check.emitted,
    );
    if (missing.length > 0) {
      throw new Error(
        formatMissingEntriesError(missing, appDirectory, tsconfigPath),
      );
    }
  }

  logger.info('Server code compiled');
};
