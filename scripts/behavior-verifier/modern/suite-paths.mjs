import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  loadBehaviorDoc,
  loadBehaviors,
  looksLikeBehaviorDoc,
} from '../core/behaviors.mjs';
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
    dir,
    behaviors: resolve('behaviors', behaviors, path.join(dir, 'behaviors.md')),
    bindings: resolve('bindings', bindings, path.join(dir, 'bindings.json')),
  };
}

const read = file => readFileSync(file, 'utf8');
function readJson(file) {
  const text = read(file);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid JSON in ${file}: ${error.message}`, {
      cause: error,
    });
  }
}

function* suiteFiles(dir) {
  for (const entry of readdirSync(dir, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (entry.isDirectory()) continue;
    const file = path.join(entry.parentPath, entry.name);
    const name = path.relative(dir, file).split(path.sep).join('/');
    if (['README.md', 'behaviors.md', 'bindings.json'].includes(name)) continue;
    yield { file, name, regular: entry.isFile() };
  }
}

function findPairedContract(dir, excludedFile) {
  for (const { file, name, regular } of suiteFiles(dir)) {
    if (file === excludedFile || !regular || !name.endsWith('.md')) continue;
    if (looksLikeBehaviorDoc(read(file))) return name;
  }
  return null;
}

function rejectMixedSuite(dir) {
  const found = findPairedContract(dir);
  if (found)
    throw new Error(
      `Mixed legacy and paired behavior files in ${dir}: ${found}`,
    );
}

function loadPaired(dir, { table, map }) {
  const docs = new Set();
  const objects = new Set();
  for (const { file, name, regular } of suiteFiles(dir)) {
    if (file === table || file === map) continue;
    const ext = path.posix.extname(name);
    if (!regular || !['.md', '.json'].includes(ext))
      throw new Error(`Unexpected suite file: ${name}`);
    const id = name.slice(0, -ext.length);
    if (ext === '.md') docs.add(id);
    else if (!map) objects.add(id);
  }
  for (const id of objects) {
    if (!docs.has(id))
      throw new Error(`Orphan binding: ${id}.json has no matching ${id}.md`);
  }
  const behaviors = new Map();
  const bindings = Object.create(null);
  for (const id of [...docs].sort()) {
    const file = path.join(dir, `${id}.md`);
    let doc;
    try {
      doc = loadBehaviorDoc(read(file));
    } catch (error) {
      throw new Error(`${file}: ${error.message}`, { cause: error });
    }
    const { title, ...entry } = doc;
    if (behaviors.has(title)) throw new Error(`Duplicate behavior: ${title}`);
    behaviors.set(title, { id, ...entry });
    if (objects.has(id))
      bindings[title] = readJson(path.join(dir, `${id}.json`));
  }
  return { behaviors, bindings };
}

export function loadSuite(options = {}, { allowMissingTable = false } = {}) {
  const paths = resolveSuitePaths(options);
  const hasBehaviorsOverride = options.behaviors !== undefined;
  const hasBindingsOverride = options.bindings !== undefined;
  const legacyTableExists = existsSync(path.join(paths.dir, 'behaviors.md'));
  const legacyMapExists = existsSync(path.join(paths.dir, 'bindings.json'));
  const readTable = () => loadBehaviors(read(paths.behaviors));
  const readMap = () => readJson(paths.bindings);

  if (hasBehaviorsOverride && hasBindingsOverride)
    return { behaviors: readTable(), bindings: readMap() };

  if (!hasBehaviorsOverride && !hasBindingsOverride) {
    if (legacyTableExists || legacyMapExists) {
      rejectMixedSuite(paths.dir);
      return {
        behaviors:
          !legacyTableExists && allowMissingTable ? new Map() : readTable(),
        bindings: readMap(),
      };
    }
    return loadPaired(paths.dir, {});
  }

  if (hasBehaviorsOverride) {
    if (legacyMapExists) return { behaviors: readTable(), bindings: readMap() };
    const paired = loadPaired(paths.dir, { table: paths.behaviors });
    return { behaviors: readTable(), bindings: paired.bindings };
  }

  if (legacyTableExists) return { behaviors: readTable(), bindings: readMap() };
  if (allowMissingTable) {
    if (
      !existsSync(paths.dir) ||
      !findPairedContract(paths.dir, paths.bindings)
    )
      return { behaviors: new Map(), bindings: readMap() };
  }
  const paired = loadPaired(paths.dir, { map: paths.bindings });
  return { behaviors: paired.behaviors, bindings: readMap() };
}
