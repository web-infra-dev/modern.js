import { registerHooks } from 'node:module';
import { initialize, load, resolve } from './swc-loader.mjs';

// Only the first call registers the hooks; later calls (e.g. a dev restart in
// the same process) just swap the options they read.
let registered = false;

/**
 * Register in-thread Node.js module hooks that compile the app's TypeScript
 * with swc. Unlike the deprecated `module.register()` (DEP0205), the hooks run
 * synchronously on the main thread, so no loader worker is started.
 */
export const registerSwcModuleHooks = ({
  appDir,
  distDir,
  baseUrl,
  paths,
  swcOptions,
}) => {
  initialize({
    appDir,
    distDir,
    baseUrl,
    paths,
    swcOptions,
  });
  if (!registered) {
    registerHooks({ resolve, load });
    registered = true;
  }
};
