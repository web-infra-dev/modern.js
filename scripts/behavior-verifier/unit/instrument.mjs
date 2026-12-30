import Reporter from '../modern/rstest-result-reporter.mjs';

export default function instrument(base, root, setup) {
  function project(config) {
    if (typeof config !== 'object')
      throw new Error('Expected a package-level Rstest config');
    return {
      root,
      ...config,
      setupFiles: [setup].concat(config.setupFiles ?? []),
    };
  }
  return {
    ...(base.projects
      ? { ...base, root, projects: base.projects.map(project) }
      : project(base)),
    buildCache: false,
    reporters: ['default', new Reporter()],
  };
}
