import { resolveModernRsbuildConfig } from '@modern-js/app-tools';
import { type RsbuildConfig, mergeRsbuildConfig } from '@rsbuild/core';
import { stripInheritedConfig } from 'storybook-builder-rsbuild';
import type { AddonOptions } from './index';

export async function rsbuildFinal(
  config: RsbuildConfig,
  { configPath }: AddonOptions,
): Promise<RsbuildConfig> {
  const { rsbuildConfig } = await resolveModernRsbuildConfig({
    command: 'storybook',
    configPath,
  });
  const { environments, ...shared } = rsbuildConfig;
  const inherited = mergeRsbuildConfig(shared, environments?.client ?? {});
  stripInheritedConfig(inherited, 'the loaded Modern.js config');
  // The published v4 beta.0 leaves the application's HMR socket in the preview.
  delete inherited.dev?.client;
  return mergeRsbuildConfig(config, inherited);
}
