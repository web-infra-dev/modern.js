import path from 'path';
import {
  fs,
  getAliasConfig,
  logger,
  readTsConfigWithExtends,
} from '@modern-js/utils';
import type { CompileFunc, CompileOptions, IConfig } from '../../common';
import { copyFiles } from '../swc';
import { listRootFiles } from '../swc/files';
import {
  createSpecifierRewriter,
  rewriteSpecifiersWithShifts,
} from '../swc/specifiers';
import {
  findProjectTypeScript,
  reportTypeCheck,
  runTypeCheck,
  validateCompilerOverrides,
} from '../swc/typecheck';
import { shiftInlineSourceMap, shiftSourceMapFile } from './sourcemap';

const JS_OUTPUT = /\.[cm]?js$/;
const DECLARATION_OUTPUT = /\.d\.[cm]?ts$/;

const inputsUnchanged = async (files: string[], since: number) =>
  (
    await Promise.all(
      [...new Set(files)].map(async file => {
        try {
          return (await fs.stat(file)).ctimeMs < since;
        } catch {
          return false;
        }
      }),
    )
  ).every(Boolean);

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
async function emitTypeScript(
  appDirectory: string,
  compileOptions: CompileOptions,
  outDir = compileOptions.distDir,
) {
  const { sourceDirs, distDir, tsconfigPath, compilerOverrides } =
    compileOptions;
  if (!tsconfigPath) {
    return;
  }
  const { compilerOptions, files: tsconfigs } =
    readTsConfigWithExtends(tsconfigPath);
  const staged = outDir !== distDir;
  // These options can write outside tsc's outDir.
  if (staged && (compilerOptions.outFile || compilerOptions.tsBuildInfoFile)) {
    return;
  }
  validateCompilerOverrides(compilerOverrides);
  logger.info('Compiling server code...');

  const rootOptions = {
    tsconfigPath,
    sourceDirs,
    distDir,
    allowJs: Boolean(compilerOptions.allowJs),
  };
  const programFiles = await listRootFiles(rootOptions);
  const jsx = String(compilerOptions.jsx ?? '').toLowerCase();
  const check = await runTypeCheck({
    appDirectory,
    tsconfigPath,
    sourceDirs,
    distDir,
    outDir,
    programFiles,
    compilerOverrides,
    declaration: Boolean(
      compilerOptions.declaration || compilerOptions.composite,
    ),
    emit: true,
    // JSX has to become calls Node can run.
    jsx: !jsx || jsx === 'preserve' ? 'react-jsx' : undefined,
    listFiles: staged,
  });
  if (check) {
    return {
      check,
      compilerOptions,
      outDir,
      programFiles,
      rootOptions,
      tsconfigs,
    };
  }
}

async function publishTypeScript(
  appDirectory: string,
  config: IConfig,
  options: CompileOptions,
  emitted: NonNullable<Awaited<ReturnType<typeof emitTypeScript>>>,
) {
  const {
    check,
    compilerOptions,
    outDir,
    rootOptions: { tsconfigPath },
  } = emitted;
  const { distDir } = options;
  const { paths = {}, absoluteBaseUrl = './' } = getAliasConfig(config.alias, {
    appDirectory,
    tsconfigPath,
  });
  const rewrite = createSpecifierRewriter(
    absoluteBaseUrl,
    paths,
    options.moduleType,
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

  if (outDir !== distDir) {
    await fs.ensureDir(distDir);
    await fs.copy(outDir, distDir);
  }
  for (const source of options.sourceDirs) {
    await copyFiles(source, distDir, appDirectory);
  }

  reportTypeCheck(check, {
    appDirectory,
    tsconfigPath,
    compilerOptions,
    throwErrorInsteadOfExit: options.throwErrorInsteadOfExit,
  });

  logger.info('Server code compiled');
}

export const compileByTsc: CompileFunc = async (...args) => {
  const emitted = await emitTypeScript(args[0], args[2]);
  if (emitted) {
    await publishTypeScript(...args, emitted);
  }
};

function packageTargetUsesDist(
  value: unknown,
  appDirectory: string,
  distDir: string,
): boolean {
  if (typeof value === 'string') {
    if (!value.startsWith('./')) {
      return false;
    }
    const target = path.resolve(appDirectory, value);
    const relative = path.relative(distDir, target);
    const wildcard = target.indexOf('*');
    return (
      (relative !== '..' &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative)) ||
      (wildcard !== -1 && distDir.startsWith(target.slice(0, wildcard)))
    );
  }
  return (
    value !== null &&
    typeof value === 'object' &&
    Object.values(value).some(target =>
      packageTargetUsesDist(target, appDirectory, distDir),
    )
  );
}

/** @internal Emit to a temporary directory for publication after bundling. */
export async function stageServerTypeScript(
  appDirectory: string,
  options: CompileOptions,
) {
  const startedAt = Date.now();
  if (!findProjectTypeScript(appDirectory, options.tsconfigPath)) {
    return;
  }
  const manifestPath = path.join(appDirectory, 'package.json');
  const manifest = await fs.readJSON(manifestPath);
  // TypeScript uses outDir to map these package targets back to source files.
  if (
    packageTargetUsesDist(
      [manifest.imports, manifest.exports],
      appDirectory,
      options.distDir,
    )
  ) {
    return;
  }
  const parent = path.dirname(options.distDir);
  await fs.ensureDir(parent);
  // A sibling directory keeps relative source map paths the same.
  const stagingDirectory = await fs.mkdtemp(
    path.join(parent, '.modern-server-build-'),
  );
  const cleanup = async () => {
    await fs.remove(stagingDirectory).catch(error => {
      logger.warn('Failed to remove staged server files:', error);
    });
  };

  let ready = false;
  try {
    const emitted = await emitTypeScript(
      appDirectory,
      options,
      stagingDirectory,
    );
    // The bundler can generate inputs that were missing during the initial check.
    if (!emitted?.check.ok) {
      return;
    }
    ready = true;
    const { check, rootOptions, programFiles, tsconfigs } = emitted;
    return {
      async publish(config: IConfig, current: CompileOptions) {
        if (
          current.tsconfigPath !== options.tsconfigPath ||
          current.distDir !== options.distDir ||
          current.moduleType !== options.moduleType ||
          !(await fs.pathExists(stagingDirectory))
        ) {
          return false;
        }
        const roots = new Set(
          await listRootFiles({
            ...rootOptions,
            sourceDirs: current.sourceDirs,
          }),
        );
        if (
          roots.size !== programFiles.length ||
          !programFiles.every(file => roots.has(file)) ||
          !(await inputsUnchanged(
            [manifestPath, ...tsconfigs, ...programFiles, ...check.inputs],
            startedAt,
          ))
        ) {
          return false;
        }
        await publishTypeScript(appDirectory, config, current, emitted);
        return true;
      },
      cleanup,
    };
  } finally {
    if (!ready) {
      await cleanup();
    }
  }
}
