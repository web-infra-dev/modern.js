import fs from 'node:fs/promises';
import path from 'node:path';
import { modernPackage, resolvePackageRoot } from './packages.mjs';

export const appTools = modernPackage('@modern-js/app-tools');
export const runtime = modernPackage('@modern-js/runtime');
export const react = resolvePackageRoot('react');
export const reactDOM = resolvePackageRoot('react-dom');

const linkedPackages = () => ({
  '@modern-js/app-tools': appTools,
  '@modern-js/runtime': runtime,
  '@modern-js/plugin-module-federation': modernPackage(
    '@modern-js/plugin-module-federation',
  ),
  '@modern-js/tsconfig': modernPackage('@modern-js/tsconfig'),
  '@module-federation/enhanced': resolvePackageRoot(
    '@module-federation/enhanced',
  ),
  '@module-federation/bridge-react': resolvePackageRoot(
    '@module-federation/bridge-react',
  ),
  react,
  'react-dom': reactDOM,
});

export async function linkDependencies(dir) {
  const modules = path.join(dir, 'node_modules');
  if ((await fs.lstat(modules).catch(() => null))?.isSymbolicLink())
    await fs.unlink(modules);
  await fs.mkdir(modules, { recursive: true });
  for (const [name, source] of Object.entries(linkedPackages())) {
    const target = path.join(modules, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.symlink(source, target);
  }
}

export async function prepareApp(directory, name) {
  await fs.mkdir(path.join(directory, 'src/routes'), { recursive: true });
  await linkDependencies(directory);
  const packages = linkedPackages();
  await fs.writeFile(
    path.join(directory, 'package.json'),
    JSON.stringify({
      name,
      private: true,
      dependencies: Object.fromEntries(
        await Promise.all(
          Object.entries(packages).map(async ([pkg, target]) => [
            pkg,
            JSON.parse(
              await fs.readFile(path.join(target, 'package.json'), 'utf8'),
            ).version,
          ]),
        ),
      ),
    }),
  );
  await fs.writeFile(
    path.join(directory, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: { jsx: 'react-jsx' },
      exclude: ['node_modules', 'dist'],
    }),
  );
  await fs.writeFile(
    path.join(directory, 'src/routes/layout.tsx'),
    "import {Outlet} from '@modern-js/runtime/router'; export default () => <Outlet/>;\n",
  );
}
