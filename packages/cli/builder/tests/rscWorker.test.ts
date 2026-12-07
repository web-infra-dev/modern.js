import { describe, expect, it } from '@rstest/core';
import {
  SERVICE_WORKER_ENVIRONMENT_NAME,
  createBuilder,
} from '@modern-js/builder';

describe('Builder RSC + Edge Worker (web-worker) configuration', () => {
  it('binds RSC server plugin to workerSSR environment and preserves web-worker target when no node server environment exists', async () => {
    const builder = await createBuilder({
      cwd: process.cwd(),
      internalDirectory: '.modern-js',
      config: {
        server: {
          rsc: true,
        },
        environments: {
          client: {
            output: {
              target: 'web',
            },
          },
          [SERVICE_WORKER_ENVIRONMENT_NAME]: {
            output: {
              target: 'web-worker',
            },
          },
        },
      },
    });

    const configs = await builder.initConfigs();
    expect(configs.length).toBe(2);
    const workerConfig = configs.find(
      cfg => cfg.name === SERVICE_WORKER_ENVIRONMENT_NAME,
    );
    const clientConfig = configs.find(cfg => cfg.name === 'client');

    expect(workerConfig).toBeDefined();
    expect(clientConfig).toBeDefined();
    // rsbuild-plugin-rsc must NOT overwrite web-worker target back to node
    expect(workerConfig!.target).toEqual(expect.arrayContaining(['webworker']));
    // Worker RSC config must resolve react-server + workerd conditions
    expect(workerConfig!.resolve?.conditionNames).toEqual(
      expect.arrayContaining(['workerd', 'worker']),
    );
  });
});
