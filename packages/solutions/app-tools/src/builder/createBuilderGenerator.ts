import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { dynamicImport } from '@modern-js/utils';

export async function createBuilderGenerator() {
  // Preserve loader-native TypeScript resolution for modern:source consumers.
  if (!process.env.MODERN_LIB_FORMAT) {
    const { createRspackBuilderForModern } =
      await import('./builder-rspack/index.js');
    return createRspackBuilderForModern;
  }

  // Keep build-only dependencies out of the published CLI's static startup
  // graph. Bun AOT otherwise analyzes this conditional dev/build import and
  // pulls in Rsdoctor's HTML client through Rsbuild.
  const ext = process.env.MODERN_LIB_FORMAT === 'esm' ? 'mjs' : 'js';
  const modulePath = path.join(__dirname, `builder-rspack/index.${ext}`);
  const { createRspackBuilderForModern } = (await dynamicImport(
    pathToFileURL(modulePath).href,
  )) as typeof import('./builder-rspack/index');
  return createRspackBuilderForModern;
}
