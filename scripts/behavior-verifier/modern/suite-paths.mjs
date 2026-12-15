import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { loadBehaviorDoc } from '../core/behaviors.mjs';
import { repo } from './workspace.mjs';

export function resolveSuiteDir({
  suite,
  cwd = process.cwd(),
  repoRoot = repo,
} = {}) {
  if (suite === undefined) return path.join(repoRoot, 'tests/behaviors');
  if (typeof suite !== 'string' || !suite.trim())
    throw new Error('Expected a non-empty path for --suite');
  return path.resolve(cwd, suite);
}

function readJson(file) {
  const text = readFileSync(file, 'utf8');
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid JSON in ${file}: ${error.message}`, {
      cause: error,
    });
  }
}

// Match actual directory entries so a search string cannot traverse outside
// the suite, follow links or match an ID with different casing.
function findPair(dir, pattern) {
  if (!pattern || pattern === 'README') return;
  const parts = pattern.split('/');
  const name = parts.pop();
  for (const part of parts) {
    const entries = readdirSync(dir, { withFileTypes: true });
    if (!entries.some(entry => entry.name === part && entry.isDirectory()))
      return;
    dir = path.join(dir, part);
  }
  const files = readdirSync(dir, { withFileTypes: true });
  if (files.some(entry => entry.name === `${name}.md` && entry.isFile()))
    return files.filter(
      entry => entry.name === `${name}.md` || entry.name === `${name}.json`,
    );
}

export function loadSuite(options = {}, pattern) {
  const dir = resolveSuiteDir(options);
  const files =
    findPair(dir, pattern) ??
    readdirSync(dir, { recursive: true, withFileTypes: true });
  const docs = new Set();
  const objects = new Set();
  for (const entry of files) {
    if (entry.isDirectory()) continue;
    const file = path.join(entry.parentPath, entry.name);
    const name = path.relative(dir, file).split(path.sep).join('/');
    if (name === 'README.md') continue;
    const ext = path.posix.extname(name);
    if (!entry.isFile() || !['.md', '.json'].includes(ext))
      throw new Error(`Unexpected suite file: ${name}`);
    const id = name.slice(0, -ext.length);
    if (ext === '.md') docs.add(id);
    else objects.add(id);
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
      doc = loadBehaviorDoc(readFileSync(file, 'utf8'));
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
