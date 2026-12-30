import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppUserConfig } from '@modern-js/app-tools';
import { applyBaseConfig } from '../../utils/applyBaseConfig';

const contributions: { phase: string; plugin: string }[] = [];
const scripts: { path: string; sha256?: string }[] = [];

function contribution(phase: string, plugin: string) {
  contributions.push({ phase, plugin });
}

const releasePlugins = [
  {
    name: 'entry-inventory',
    setup(api) {
      api.onBeforeCreateCompiler(() => {
        contribution('before-create-compiler', 'entry-inventory');
      });
      api.onAfterCreateCompiler(() => {
        contribution('after-create-compiler', 'entry-inventory');
      });
      api.onBeforeBuild(() => {
        contribution('before-build', 'entry-inventory');
      });
      api.onAfterBuild(({ stats }) => {
        contribution('after-build', 'entry-inventory');
        const entry = stats?.toJson({ all: false, entrypoints: true })
          .entrypoints?.index;
        for (const asset of entry?.assets ?? []) {
          if (asset.name.endsWith('.js')) {
            scripts.push({ path: asset.name });
          }
        }
      });
      api.onExit(({ exitCode }) => {
        if (exitCode === 0) {
          writeFileSync(
            join(api.context.distPath, 'release-manifest.json'),
            JSON.stringify({ contributions, scripts }),
          );
        }
      });
    },
  },
  {
    name: 'script-integrity',
    setup(api) {
      api.onBeforeCreateCompiler(() => {
        contribution('before-create-compiler', 'script-integrity');
      });
      api.onAfterCreateCompiler(() => {
        contribution('after-create-compiler', 'script-integrity');
      });
      api.onBeforeBuild(() => {
        contribution('before-build', 'script-integrity');
      });
      api.onAfterBuild(() => {
        contribution('after-build', 'script-integrity');
        for (const script of scripts) {
          const content = readFileSync(join(api.context.distPath, script.path));
          script.sha256 = createHash('sha256').update(content).digest('hex');
        }
      });
    },
  },
] satisfies NonNullable<AppUserConfig['builderPlugins']>;

async function loadReleasePreset() {
  const [inventory, integrity] = releasePlugins;
  return [inventory, Promise.resolve(integrity)];
}

export default applyBaseConfig({
  builderPlugins: [loadReleasePreset()],
});
