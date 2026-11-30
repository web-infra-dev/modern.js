import { isBuiltin, createRequire } from 'node:module';
import { dirname, join, relative, sep } from 'node:path';
import glob from 'fast-glob';
import fs from 'fs-extra';
import type { ParsedTask } from './types';

// dts-packer misses side-effect imports and cannot resolve RxJS's typesVersions.
export async function emitInquirerTypes(task: ParsedTask) {
  const manifest = require.resolve('@types/inquirer/package.json');
  const root = dirname(manifest);
  const resolve = createRequire(manifest).resolve;
  for (const file of glob.sync('**/*.d.ts', {
    cwd: root,
    ignore: ['node_modules/**'],
  })) {
    const prefix = relative(dirname(file), '.').split(sep).join('/') || '.';
    const content = fs.readFileSync(join(root, file), 'utf8');
    fs.outputFileSync(
      join(task.distPath, file),
      content.replace(/from "(rxjs|through)"/g, `from "${prefix}/$1"`),
    );
  }
  fs.copyFileSync(
    resolve('@types/through/index.d.ts'),
    join(task.distPath, 'through.d.ts'),
  );

  const { rollup } = await import('rollup');
  const { dts } = await import('rollup-plugin-dts');
  const entry = join(root, 'inquirer-rxjs.d.ts');
  const bundle = await rollup({
    input: entry,
    external: isBuiltin,
    plugins: [
      {
        name: 'inquirer-rxjs-types',
        resolveId: id => (id === entry ? entry : null),
        load: id =>
          id === entry
            ? 'export { Observable, Subject, Subscription } from "rxjs";'
            : null,
      },
      dts({ respectExternal: true }),
    ],
  });
  try {
    await bundle.write({
      file: join(task.distPath, 'rxjs.d.ts'),
      format: 'es',
    });
  } finally {
    await bundle.close();
  }
}
