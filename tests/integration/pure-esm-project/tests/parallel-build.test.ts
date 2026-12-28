import path from 'path';
import { fs as fse } from '@modern-js/utils';
import {
  createIsolatedTestApp,
  modernBuild,
} from '../../../utils/modernTestUtils';

const sourceAppDir = path.resolve(__dirname, '../');

// The BFF loader imports the API modules while the server environment is
// compiled, and these modules use tsconfig paths.
describe('performance.parallelBuild in a pure esm project with bff', () => {
  let appDir: string;

  beforeAll(async () => {
    appDir = (
      await createIsolatedTestApp(sourceAppDir, {
        prefix: '.pure-esm-parallel-build-',
      })
    ).appDir;
  });

  afterAll(async () => {
    await fse.remove(appDir);
  });

  test('compiles the server environment in the worker process', async () => {
    const result = await modernBuild(appDir, [], {
      env: {
        TEST_DIST: 'dist-parallel',
        TEST_PARALLEL_BUILD: 'true',
      },
    });
    const output = `${result.stdout}\n${result.stderr}`;

    expect(result.code, output).toBe(0);
    expect(output).toContain(
      'Compiling the server environment in a worker process',
    );
    expect(
      await fse.pathExists(path.join(appDir, 'dist-parallel/bundles/index.js')),
    ).toBe(true);
  });
});
