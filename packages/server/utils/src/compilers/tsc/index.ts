import path from 'path';
import {
  fs,
  getAliasConfig,
  logger,
  readTsConfigWithExtends,
} from '@modern-js/utils';
import type { CompileFunc } from '../../common';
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
  const {
    sourceDirs,
    distDir,
    tsconfigPath,
    compilerOverrides,
    parallelBuild,
  } = compileOptions;
  if (!tsconfigPath) {
    return;
  }
  validateCompilerOverrides(compilerOverrides);
  const { compilerOptions } = readTsConfigWithExtends(tsconfigPath);
  // These options can write outside tsc's outDir.
  const stagingDirectory =
    compilerOptions.outFile || compilerOptions.tsBuildInfoFile
      ? undefined
      : parallelBuild?.stagingDirectory;
  if (
    parallelBuild &&
    !stagingDirectory &&
    !(await parallelBuild.bundleSucceeded)
  ) {
    return;
  }

  logger.info('Compiling server code...');
  const outDir = stagingDirectory ?? distDir;
  const programFiles = await listRootFiles({
    tsconfigPath,
    sourceDirs,
    distDir,
    allowJs: Boolean(compilerOptions.allowJs),
  });
  const jsx = String(compilerOptions.jsx ?? '').toLowerCase();
  const check = await runTypeCheck({
    appDirectory,
    tsconfigPath,
    sourceDirs,
    distDir: outDir,
    programFiles,
    compilerOverrides,
    declaration: Boolean(
      compilerOptions.declaration || compilerOptions.composite,
    ),
    emit: true,
    // JSX has to become calls Node can run.
    jsx: !jsx || jsx === 'preserve' ? 'react-jsx' : undefined,
  });
  // Keep artifact rewriting and copying in the post-build phase.
  if (!check || (parallelBuild && !(await parallelBuild.bundleSucceeded))) {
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
          const importer = path.join(appDirectory, path.relative(outDir, file));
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
    await copyFiles(source, outDir, appDirectory);
  }

  reportTypeCheck(check, {
    appDirectory,
    tsconfigPath,
    compilerOptions,
    throwErrorInsteadOfExit: compileOptions.throwErrorInsteadOfExit,
    throwOnBuildTypeError: Boolean(parallelBuild),
  });

  if (stagingDirectory) {
    await fs.ensureDir(distDir);
    await fs.copy(stagingDirectory, distDir);
  }
  logger.info('Server code compiled');
};
