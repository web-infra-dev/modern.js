import Module from 'node:module';
import { transformModule } from './mutator-loader.mjs';

if (process.env.LAYER3_MUTATION_SPEC) {
  const compile = Module.prototype._compile;
  Module.prototype._compile = function (source, filename, ...args) {
    return compile.call(
      this,
      transformModule(source, filename),
      filename,
      ...args,
    );
  };
  Module.register('./mutator-loader.mjs', import.meta.url);
}
