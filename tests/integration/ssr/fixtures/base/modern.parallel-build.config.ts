import baseConfig from './modern.config';

// The regular config with the server environment compiled in a worker.
export default {
  ...baseConfig,
  performance: {
    ...(baseConfig as { performance?: object }).performance,
    parallelBuild: process.env.TEST_PARALLEL_BUILD === 'true',
  },
};
