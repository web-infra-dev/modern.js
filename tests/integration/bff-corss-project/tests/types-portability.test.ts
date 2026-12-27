import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crossSpawn from 'cross-spawn';
import ts from 'typescript';
import {
  createIsolatedTestApp,
  modernBuild,
} from '../../../utils/modernTestUtils';

rstest.setConfig({ testTimeout: 60_000 });

const sourceApiAppDir = path.resolve(__dirname, '../bff-api-app');

function packInto(appDir: string, workDir: string) {
  // On Windows pnpm is a .cmd shim, so use cross-spawn to invoke it.
  const pack = crossSpawn.sync(
    'pnpm',
    ['pack', '--pack-destination', workDir],
    {
      cwd: appDir,
      stdio: 'pipe',
    },
  );
  expect(pack.status, pack.stderr?.toString() || String(pack.error)).toBe(0);
  const tarball = fs.readdirSync(workDir).find(name => name.endsWith('.tgz'));
  if (!tarball) throw new Error('No package tarball produced');
  const packageDir = path.join(workDir, 'node_modules', 'bff-api-app');
  fs.mkdirSync(packageDir, { recursive: true });
  execFileSync('tar', [
    '-xzf',
    path.join(workDir, tarball),
    '-C',
    packageDir,
    '--strip-components=1',
  ]);
  return packageDir;
}

for (const format of ['commonjs', 'module'] as const) {
  describe(`packed ${format} BFF SDK`, () => {
    it('resolves public declarations from an isolated consumer', async () => {
      const { appDir, cleanup } = await createIsolatedTestApp(sourceApiAppDir, {
        exclude: ['dist-1'],
      });
      const workDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'bff-portability-'),
      );
      try {
        const manifest = path.join(appDir, 'package.json');
        const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
        // Do not rely on the exports or publish list of an earlier build.
        delete pkg.exports;
        delete pkg.files;
        delete pkg.typesVersions;
        // The verifier builds outside this workspace, so retain its pnpm version.
        fs.writeFileSync(
          manifest,
          JSON.stringify({
            ...pkg,
            type: format,
            packageManager: 'pnpm@10.13.1',
          }),
        );
        if (format === 'module') {
          const configPath = path.join(appDir, 'tsconfig.json');
          const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
          config.compilerOptions.module = 'esnext';
          config.compilerOptions.moduleResolution = 'bundler';
          fs.writeFileSync(configPath, JSON.stringify(config));
        }
        const lambda = path.join(appDir, 'api/lambda');
        fs.writeFileSync(
          path.join(lambda, 'stray.test.ts'),
          'export default () => 1;',
        );
        fs.writeFileSync(
          path.join(lambda, 'stray.d.ts'),
          'export declare const ignored: string;',
        );

        const build = await modernBuild(appDir);
        expect(build.code, build.stderr || build.stdout).toBe(0);
        expect(fs.readFileSync(manifest, 'utf8').endsWith('\n')).toBe(true);
        const packageDir = packInto(appDir, workDir);
        const published = JSON.parse(
          fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'),
        );
        const exportKeys = Object.keys(published.exports);
        expect(exportKeys).not.toContain('./api/stray.test');
        expect(exportKeys).not.toContain('./api/stray.d');
        // TypeScript can ignore a JS-only module, but it is still a public SDK
        // entry if the tarball ships it behind the wildcard export.
        const sdkGlob = published.exports['./api/*'].import;
        const clientDir = path.resolve(packageDir, path.dirname(sdkGlob));
        expect(
          fs.readdirSync(clientDir).filter(name => name.startsWith('stray.')),
        ).toEqual([]);

        // Type-check the tarball where the producer's sources, aliases and
        // workspace links cannot satisfy any missing declaration.
        const nativeEsm = format === 'module';
        const options: ts.CompilerOptions = {
          noEmit: true,
          strict: true,
          skipLibCheck: false,
          types: [],
          target: ts.ScriptTarget.ES2022,
          module: nativeEsm ? ts.ModuleKind.NodeNext : ts.ModuleKind.ESNext,
          moduleResolution: nativeEsm
            ? ts.ModuleResolutionKind.NodeNext
            : ts.ModuleResolutionKind.Bundler,
        };
        const entry = path.join(workDir, nativeEsm ? 'index.mts' : 'index.ts');
        fs.writeFileSync(
          entry,
          `
          import portable from 'bff-api-app/api/portable';
          import findUser from 'bff-api-app/api/user/[id]';
          const result = await portable();
          const from: string = result.from;
          const message: string = result.message;
          const id: string = (await findUser('123')).id;
          // @ts-expect-error the packed SDK does not return any
          const wrong: number = result.message;
        `,
        );
        const consumer = ts.createProgram([entry], options);
        const diagnostics = ts
          .getPreEmitDiagnostics(consumer)
          .map(diagnostic =>
            ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
          );
        expect(diagnostics).toEqual([]);

        // Check public module export names separately. The declarations for
        // these handlers also use dependency types not installed in this probe.
        fs.writeFileSync(
          entry,
          `
          import * as upload from 'bff-api-app/api/upload';
          import * as user from 'bff-api-app/api/user/index';
          import * as testOnly from 'bff-api-app/api/stray.test';
          import * as declarationOnly from 'bff-api-app/api/stray.d';
        `,
        );
        const namedEntries = ts.createProgram([entry], options);
        const checker = namedEntries.getTypeChecker();
        const imports = namedEntries
          .getSourceFile(entry)!
          .statements.filter(ts.isImportDeclaration);
        const exportedNames = imports.map(({ moduleSpecifier }) => {
          const symbol = checker.getSymbolAtLocation(moduleSpecifier);
          return (
            symbol &&
            checker
              .getExportsOfModule(symbol)
              .map(entry => entry.name)
              .sort()
          );
        });
        expect(exportedNames).toEqual([
          ['upload'],
          ['default', 'email', 'post'],
          undefined,
          undefined,
        ]);
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
        await cleanup();
      }
    });
  });
}
