import { resolve, extname } from 'node:path';
import {
  readWorkspace,
  generatedDirectory,
} from '../check-dependencies/workspace.mjs';
import { revision } from './history.mjs';
import { ts } from './compiler.mjs';
import { walk, sorted } from './symbols.mjs';

export const repository = resolve(import.meta.dirname, '../..');
export const publishable = p =>
  p.path.startsWith('packages/') &&
  p.path.split('/').length >= 3 &&
  !generatedDirectory.test(p.path) &&
  !p.manifest.private;

export function subpaths(manifest) {
  const exports = manifest.publishConfig?.exports ?? manifest.exports;
  const paths = Object.keys(exports ?? {}).some(k => k.startsWith('.'))
    ? exports
    : { '.': exports };
  return sorted(
    Object.entries(paths)
      .filter(([key, v]) => key !== './package.json' && v !== null)
      .map(([key, value]) => {
        const variants = [];
        function visit(v, conditions) {
          if (typeof v === 'string') {
            if (/\.d\.[cm]?ts$/.test(v) || conditions.includes('types'))
              variants.push([
                conditions
                  .filter(c => c !== 'types' && c !== 'default')
                  .join('.'),
                v,
              ]);
          } else if (v)
            for (const [c, target] of Object.entries(v))
              visit(target, [...conditions, c]);
        }
        visit(value, []);
        const entries = Object.fromEntries(variants);
        if (typeof value?.types === 'string') entries[''] = value.types;
        if (!entries[''] && key === '.')
          entries[''] = manifest.publishConfig?.types ?? manifest.types;
        if (!entries['']) delete entries[''];
        return [key, sorted(Object.entries(entries))];
      }),
  );
}
function sourceFile(directory, target, exists) {
  const file = resolve(directory, target);
  if (!file.startsWith(directory + '/dist/'))
    return exists(file) ? file : undefined;
  const rel = file.slice(directory.length + 6);
  if (rel.startsWith('compiled/')) {
    const path = resolve(directory, rel);
    return exists(path) ? path : undefined;
  }
  const stem = resolve(
    directory,
    'src',
    rel.replace(/^types\//, '').replace(/\.d\.[cm]?ts$/, ''),
  );
  return ['.ts', '.tsx', '.d.ts', '.mts', '.cts']
    .map(ext => stem + ext)
    .find(exists);
}
const options = {
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  target: ts.ScriptTarget.ESNext,
  jsx: ts.JsxEmit.ReactJSX,
  strict: true,
  resolveJsonModule: true,
  types: [],
  skipLibCheck: true,
};
function memo(fn) {
  const cache = new Map();
  return key => {
    if (!cache.has(key)) cache.set(key, fn(key));
    return cache.get(key);
  };
}
// External libraries are immutable throughout a history run. Share parsed ASTs
// by filename and blob identity, while each Program owns its own type checker.
export function extractionCache() {
  return {
    ast: new Map(),
    externalResolutions: new Map(),
    exists: memo(ts.sys.fileExists),
    dir: memo(ts.sys.directoryExists),
    read: memo(ts.sys.readFile),
    real: memo(ts.sys.realpath),
  };
}
function hasUnknownStar(checker, module, seen = new Set()) {
  if (seen.has(module)) return false;
  seen.add(module);
  for (const file of module.declarations ?? []) {
    for (const decl of file.statements ?? []) {
      if (
        !ts.isExportDeclaration(decl) ||
        decl.exportClause ||
        !decl.moduleSpecifier
      )
        continue;
      const target = checker.getSymbolAtLocation(decl.moduleSpecifier);
      if (!target || hasUnknownStar(checker, target, seen)) return true;
    }
  }
  return false;
}
export async function extract({
  root = repository,
  ref,
  fromSource = false,
  packages,
  tree,
  cache = extractionCache(),
} = {}) {
  if (ref && !fromSource) throw new Error('--ref requires --from-source');
  tree ??= ref ? revision(root, ref) : undefined;
  const workspace = (tree?.packages ?? (await readWorkspace(root))).filter(
    publishable,
  );
  const host = ts.createCompilerHost(options, true);
  const virtual = file =>
    tree &&
    file.startsWith(root + '/') &&
    !file.includes('/node_modules/') &&
    !file.endsWith('/node_modules');
  host.fileExists = file =>
    virtual(file) ? tree.files.has(file) : cache.exists(file);
  host.readFile = file => (virtual(file) ? tree.read(file) : cache.read(file));
  host.directoryExists = file =>
    virtual(file) ? tree.directories.has(file) : cache.dir(file);
  host.realpath = file => (virtual(file) ? file : cache.real(file));
  host.getSourceFile = (file, language) => {
    const id = virtual(file) ? tree.files.get(file) : file;
    const prior = cache.ast.get(file);
    if (prior && prior.id === id) return prior.source;
    const content = host.readFile(file);
    if (content === undefined) return;
    const source = ts.createSourceFile(file, content, language, true);
    cache.ast.set(file, { id, source });
    return source;
  };
  const targets = new Map();
  const roots = new Set();
  const sections = [];
  for (const p of workspace) {
    const selected = !packages || packages.includes(p.manifest.name);
    const paths = {};
    if (selected) sections.push([p.manifest.name, paths]);
    for (const [key, variants] of Object.entries(subpaths(p.manifest))) {
      const entries = {};
      if (selected) paths[key] = entries;
      for (const [condition, target] of Object.entries(variants)) {
        const file = fromSource
          ? sourceFile(p.directory, target, host.fileExists)
          : resolve(p.directory, target);
        const available = Boolean(file && host.fileExists(file));
        if (selected) {
          entries[condition] = { target, available };
          if (available) roots.add(file);
        }
        if (!condition && available)
          targets.set(p.manifest.name + key.slice(1), file);
        if (selected && available) entries[condition].file = file;
      }
    }
  }
  const resolver = ts.createModuleResolutionCache(root, s => s, options);
  const workspaceNames = new Set(workspace.map(p => p.manifest.name));
  host.resolveModuleNames = (names, from) =>
    names.map(name => {
      const file = targets.get(name);
      if (file)
        return {
          resolvedFileName: file,
          extension: file.endsWith('.d.ts') ? ts.Extension.Dts : extname(file),
        };
      if (
        tree &&
        workspaceNames.has(
          name
            .split('/')
            .slice(0, name.startsWith('@') ? 2 : 1)
            .join('/'),
        )
      )
        return;
      const key = from + '\0' + name;
      if (cache.externalResolutions.has(key))
        return cache.externalResolutions.get(key);
      const result = ts.resolveModuleName(
        name,
        from,
        options,
        host,
        resolver,
      ).resolvedModule;
      if (
        from.includes('/node_modules/') &&
        result?.resolvedFileName.includes('/node_modules/')
      )
        cache.externalResolutions.set(key, result);
      return result;
    });
  const program = ts.createProgram([...roots], options, host);
  const checker = program.getTypeChecker();
  for (const [name, paths] of sections) {
    const { directory } = workspace.find(p => p.manifest.name === name);
    for (const entry of Object.values(paths).flatMap(Object.values)) {
      if (!entry.file) continue;
      const source = program.getSourceFile(entry.file);
      const module = checker.getSymbolAtLocation(source);
      delete entry.file;
      if (module) {
        entry.symbols = walk(checker, module, directory);
        if (hasUnknownStar(checker, module)) entry.incomplete = true;
      }
    }
  }
  return {
    version: 1,
    mode: fromSource ? 'source' : 'dist',
    packages: sorted(sections),
  };
}
