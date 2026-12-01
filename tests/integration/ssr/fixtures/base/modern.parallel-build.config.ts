import baseConfig from './modern.config';

const base = baseConfig as {
  performance?: object;
  source?: { globalVars?: Record<string, string> };
  tools?: object;
};

// The regular config with the server environment compiled in a worker.
// TEST_PARALLEL_BUILD_CASE selects a failure scenario.
const scenario = process.env.TEST_PARALLEL_BUILD_CASE;

export default {
  ...base,
  performance: {
    ...base.performance,
    parallelBuild: process.env.TEST_PARALLEL_BUILD === 'true',
  },
  source: {
    ...base.source,
    globalVars: {
      ...base.source?.globalVars,
      // Evaluates to a different value in every process.
      ...(scenario === 'unstable-config'
        ? { 'process.env.BUILD_STAMP': `${process.pid}-${Date.now()}` }
        : {}),
    },
  },
  tools: {
    ...base.tools,
    rspack: (_config: unknown, { isServer }: { isServer: boolean }) => {
      if (scenario === 'server-error' && isServer) {
        throw new Error('server environment config error');
      }
    },
  },
};
