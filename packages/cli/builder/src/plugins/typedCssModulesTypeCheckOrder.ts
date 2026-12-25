import type { RsbuildPlugin, Rspack } from '@rsbuild/core';

type TsCheckerCompilerHooks = {
  start: {
    tapPromise: (
      name: string,
      fn: (
        filesChange: unknown,
        compilation: Rspack.Compilation,
      ) => Promise<unknown>,
    ) => void;
  };
};

type TsCheckerPluginInstance = {
  constructor?: {
    name?: string;
    getCompilerHooks?: (compiler: Rspack.Compiler) => TsCheckerCompilerHooks;
  };
};

const PLUGIN_NAME = 'builder:typed-css-modules-type-check-order';

/**
 * Wait for CSS Modules loaders to finish emitting `.d.ts` declarations before
 * `TsCheckerRspackPlugin` starts type checking, preventing concurrent
 * read/write races (TS2306 on empty/truncated declarations, TS2339 on stale
 * declarations, or missed class-name checks during cold builds).
 */
export const pluginTypedCssModulesTypeCheckOrder = (): RsbuildPlugin => ({
  name: PLUGIN_NAME,
  setup(api) {
    api.onAfterCreateCompiler(({ compiler }) => {
      const compilers =
        'compilers' in compiler ? compiler.compilers : [compiler];

      for (const child of compilers) {
        // Tap through the checker instance's own constructor so we subscribe
        // to the exact module instance whose hooks fire.
        const checker = child.options.plugins.find(
          p => p?.constructor?.name === 'TsCheckerRspackPlugin',
        ) as TsCheckerPluginInstance | undefined;

        const getCompilerHooks = checker?.constructor?.getCompilerHooks;
        if (!getCompilerHooks) {
          continue;
        }

        const pendingResolvers = new Set<() => void>();
        const flushPending = () => {
          for (const resolve of pendingResolvers) {
            resolve();
          }
          pendingResolvers.clear();
        };

        child.hooks.failed.tap(PLUGIN_NAME, flushPending);
        child.hooks.done.tap(PLUGIN_NAME, flushPending);

        getCompilerHooks(child).start.tapPromise(
          PLUGIN_NAME,
          async (filesChange, compilation) => {
            await new Promise<void>(resolve => {
              let settled = false;
              const finish = () => {
                if (settled) {
                  return;
                }
                settled = true;
                pendingResolvers.delete(finish);
                resolve();
              };

              pendingResolvers.add(finish);
              compilation.hooks.finishModules.tapPromise(
                PLUGIN_NAME,
                async () => {
                  finish();
                  // Drain microtasks so TsCheckerRspackPlugin resumes from
                  // `hooks.start` and initializes `state.issuesPromise` before
                  // Rspack moves on to `afterCompile`.
                  await new Promise<void>(done => {
                    setImmediate(done);
                  });
                },
              );
            });

            return filesChange;
          },
        );
      }
    });
  },
});
