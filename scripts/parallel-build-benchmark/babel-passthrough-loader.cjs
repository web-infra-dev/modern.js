// A JavaScript loader that parses and regenerates every .tsx module with
// Babel without changing it. It stands in for the custom JavaScript loaders
// real apps run on the main thread (instrumentation, i18n extraction, ...),
// which is where the single-process build contends.
const babel = require('@babel/core');

module.exports = function benchBabelPassthroughLoader(source) {
  const result = babel.transformSync(source, {
    filename: this.resourcePath,
    babelrc: false,
    configFile: false,
    sourceMaps: false,
    parserOpts: { plugins: ['typescript', 'jsx'] },
  });
  return result ? result.code : source;
};
