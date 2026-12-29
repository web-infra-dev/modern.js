import type { Rspack } from '@modern-js/builder';
import {
  type NormalizedBoundaryCheck,
  normalizeBoundaryCheck,
} from '../resourceStages/config';
import { transformStageComponents } from '../resourceStages/stageMacro';

export interface StageComponentLoaderOptions {
  isServer: boolean;
  appDirectory: string;
  boundaryCheck?: NormalizedBoundaryCheck | boolean | 'warn' | 'error';
}

/**
 * Independent SWC macro loader for `stage.component(loader, options)`.
 *
 * Keeps single-file dual-target AST code generation cleanly decoupled from
 * Rspack whole-graph analysis (`ResourceStagesPlugin`).
 */
function stageComponentLoader(
  this: Rspack.LoaderContext<StageComponentLoaderOptions>,
  source: string,
) {
  if (!source.includes('stage') || !source.includes('component')) {
    return source;
  }

  const options = this.getOptions();
  const boundaryCheck =
    typeof options.boundaryCheck === 'object' &&
    options.boundaryCheck !== null &&
    'enabled' in options.boundaryCheck
      ? options.boundaryCheck
      : normalizeBoundaryCheck(options.boundaryCheck);

  const result = transformStageComponents(source, this.resourcePath, {
    target: options.isServer ? 'server' : 'client',
    appDirectory: options.appDirectory,
    boundaryCheck,
  });

  for (const diag of result.diagnostics) {
    const err = new Error(`[stage macro] ${diag.message}`);
    if (diag.level === 'error') {
      this.emitError(err);
    } else {
      this.emitWarning(err);
    }
  }

  return result.code;
}

export default stageComponentLoader;
