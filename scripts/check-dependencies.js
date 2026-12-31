const { execSync, spawnSync } = require('node:child_process');
const { createRequire } = require('node:module');
const path = require('node:path');

const exampleCheck = spawnSync(
  process.execPath,
  [path.join(__dirname, 'check-dependencies/check-examples.mjs')],
  { stdio: 'inherit' },
);
if (exampleCheck.error) console.error(exampleCheck.error);
let failed = exampleCheck.status !== 0;

const releaseCiCheck = spawnSync(
  process.execPath,
  [path.join(__dirname, 'check-dependencies/check-release-ci.mjs')],
  { stdio: 'inherit' },
);
if (releaseCiCheck.error) console.error(releaseCiCheck.error);
if (releaseCiCheck.status !== 0) failed = true;

// Matching installed versions alone can hide different peer resolutions in consumer lockfiles.
const appToolsFile = 'packages/solutions/app-tools/package.json';
try {
  const requireFromAppTools = createRequire(path.resolve(appToolsFile));
  const appTools = requireFromAppTools('./package.json');
  const rsbuild = requireFromAppTools('@rsbuild/core/package.json');
  for (const name of ['@rspack/core', '@swc/helpers']) {
    const actual = appTools.dependencies?.[name];
    const expected = rsbuild.dependencies?.[name];
    if (!expected) {
      console.error(
        `@rsbuild/core@${rsbuild.version} does not declare dependencies.${name}`,
      );
      failed = true;
    } else if (actual !== expected) {
      console.error(
        `${appToolsFile}: dependencies.${name} is ${actual ?? 'missing'}, expected ${expected} from @rsbuild/core@${rsbuild.version}`,
      );
      failed = true;
    }
  }
} catch (error) {
  console.error(`Failed to check app-tools against Rsbuild: ${error.message}`);
  failed = true;
}

const ignoreDeps = [
  'fs-extra',
  'react-router-dom',
  'tailwindcss',
  'tsconfig-paths',
  'typescript',
  'lru-cache',
  'tsx',
];

// examples/ intentionally track the published packages (`latest`) and mirror
// real user apps, so they are exempt from workspace version consistency.
const command = `npx check-dependency-version-consistency . ${ignoreDeps
  .map(dep => `--ignore-dep "${dep}"`)
  .join(' ')} --ignore-package-pattern "^@examples/"`;

console.log(`> ${command}`);

try {
  execSync(command, { stdio: 'inherit' });
} catch {
  failed = true;
}
if (failed) process.exitCode = 1;
