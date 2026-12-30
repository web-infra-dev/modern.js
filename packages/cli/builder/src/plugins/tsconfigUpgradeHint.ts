import path from 'path';
import {
  type TsconfigUpgradeHint,
  explainUpgradeTypeErrors,
} from '@modern-js/utils';
import { type RsbuildPlugin, type Rspack, logger } from '@rsbuild/core';

/**
 * After the type check, print one line when some of its errors come from the
 * tsconfig base preset change (see `explainUpgradeTypeErrors`).
 */
export const pluginTsconfigUpgradeHint = (
  hint?: TsconfigUpgradeHint,
): RsbuildPlugin => ({
  name: 'builder:tsconfig-upgrade-hint',
  setup(api) {
    api.onAfterCreateCompiler(({ compiler }) => {
      // A build reports type errors with the stats, so the hint waits for the
      // top-level `done`; an async (dev) check prints them after `done`.
      let pending: string | undefined;
      const done = new WeakSet<Rspack.Compilation>();
      const compilers =
        'compilers' in compiler ? compiler.compilers : [compiler];
      for (const child of compilers) {
        // Taps through the checker's own class, so it is the same module
        // instance whose hooks fire.
        const checker = child.options.plugins.find(
          p => p?.constructor?.name === 'TsCheckerRspackPlugin',
        ) as any;
        const { configFile, configOverwrite } =
          checker?.options?.typescript ?? {};
        const overwritten = configOverwrite?.compilerOptions ?? {};
        if (
          !configFile ||
          'module' in overwritten ||
          'moduleResolution' in overwritten
        ) {
          continue;
        }
        child.hooks.done.tap('builder:tsconfig-upgrade-hint', stats => {
          done.add(stats.compilation);
        });
        checker.constructor
          .getCompilerHooks(child)
          .issues.tap(
            'builder:tsconfig-upgrade-hint',
            (issues: any[], compilation?: Rspack.Compilation) => {
              const line = explainUpgradeTypeErrors({
                ...hint,
                issues: issues.filter(issue => issue.severity === 'error'),
                tsconfigPath: path.resolve(child.options.context!, configFile),
              });
              if (line && compilation && done.has(compilation)) {
                queueMicrotask(() => logger.warn(line));
              } else if (line) {
                pending = line;
              }
              return issues;
            },
          );
      }
      compiler.hooks.done.tap(
        { name: 'builder:tsconfig-upgrade-hint', stage: 100 },
        () => {
          if (pending) {
            logger.warn(pending);
            pending = undefined;
          }
        },
      );
    });
  },
});
