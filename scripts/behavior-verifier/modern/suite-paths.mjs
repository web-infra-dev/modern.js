import path from 'node:path';
import { repo } from './workspace.mjs';

export const suitePathOptions = {
  suite: { type: 'string' },
  behaviors: { type: 'string' },
  bindings: { type: 'string' },
};

export function resolveSuitePaths({
  suite,
  behaviors,
  bindings,
  cwd = process.cwd(),
  repoRoot = repo,
} = {}) {
  function resolve(flag, value, fallback) {
    if (value === undefined) return fallback;
    if (typeof value !== 'string' || !value.trim())
      throw new Error(`Expected a non-empty path for --${flag}`);
    return path.resolve(cwd, value);
  }
  const dir = resolve('suite', suite, path.join(repoRoot, 'tests/behaviors'));
  return {
    behaviors: resolve('behaviors', behaviors, path.join(dir, 'behaviors.md')),
    bindings: resolve('bindings', bindings, path.join(dir, 'bindings.json')),
  };
}
