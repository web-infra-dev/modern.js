import path from 'path';
import readChangesets from '@changesets/read';
import { type Package, getPackages } from '@manypkg/get-packages';

type VersionType = 'major' | 'minor' | 'patch' | 'none';
type Release = {
  name: string;
  type: VersionType;
};
type Changeset = {
  summary: string;
  releases: Array<Release>;
};
type NewChangeset = Changeset & {
  id: string;
};

function checkChangeset(packages: Package[], changesets: NewChangeset[]) {
  for (const changeset of changesets) {
    const { id, releases, summary } = changeset;
    // `changeset --empty` is not a release note for a published package.
    if (releases.length === 0) continue;
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) {
      throw Error(`${id}.md: use a kebab-case changeset filename`);
    }
    const lines = summary.trim().split(/\r?\n/);
    const prefix = /^(?:feat|fix|perf|docs|chore)(?:\([^)]+\))?: \S/;
    if (
      lines.length !== 3 ||
      lines[1].trim() !== '' ||
      !prefix.test(lines[0]) ||
      !prefix.test(lines[2]) ||
      !/[a-z]/i.test(lines[0].slice(lines[0].indexOf(':') + 1)) ||
      /\p{Script=Han}/u.test(lines[0]) ||
      !/\p{Script=Han}/u.test(lines[2])
    ) {
      throw Error(
        `${id}.md: expected a prefixed English summary, a blank line, and a prefixed Chinese summary (see .changeset/README.md)`,
      );
    }
    releases.forEach(release => {
      if (!id.includes('modern-3') && release.type === 'major') {
        throw Error(
          `packages ${release.name} not allow bump major version in ${id}.md file`,
        );
      }
      if (!packages.find(pkg => pkg.packageJson.name === release.name)) {
        throw Error(`package ${release.name} is not found in ${id}.md file`);
      }
    });
  }
}

function validatePackagePeerDependencies(packages: Package[]) {
  packages.forEach(({ packageJson }) => {
    const { peerDependencies = {} } = packageJson;
    Object.keys(peerDependencies).forEach(dep => {
      const depPkg = packages.find(pkg => pkg.packageJson.name === dep);
      if (depPkg) {
        if (
          peerDependencies[dep] !== `workspace:^${depPkg.packageJson.version}`
        ) {
          throw Error(
            `${packageJson.name}'s peerDependencies ${dep} version is not right, expect "workspace:^${depPkg.packageJson.version}"`,
          );
        }
      }
    });
  });
}
async function run() {
  const cwd = process.cwd();
  const title = process.env.PULL_REQUEST_TITLE;
  if (title?.includes('[SKIP CHANGESET]')) {
    return;
  }
  const repoDir = path.join(cwd, '../../');
  const { packages } = await getPackages(repoDir);
  const changesets = await readChangesets(repoDir, process.env.BASE_BRANCH);
  checkChangeset(packages, changesets);
  validatePackagePeerDependencies(packages);
}

run().catch(e => {
  console.error(e);
  process.exit(1);
});
