import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { readTsConfigWithExtends } from '@modern-js/utils';
import {
  type MatchPath,
  createMatchPath,
} from '@modern-js/utils/tsconfig-paths';
import type { Rspack } from '@rsbuild/core';
import {
  parseSync,
  type Expression,
  type Module,
  type PropertyName,
} from '@swc/core';
import type { moduleFederationPlugin } from '@module-federation/sdk';
import { resolveUniversalInternalPlugin } from './utils';

export { sanitizeRscSharedConfig } from './sharedConfig';

export const RSC_ASSET_PREFIX_SYMBOL = Symbol.for(
  'modern-js.mf.rsc.asset-prefix',
);

type ExposeObjectEntry = {
  import: string | string[];
  name?: string;
  isService?: boolean;
  [key: string]: unknown;
};

type RawExposeValue =
  | string
  | string[]
  | {
      import: string | string[];
      name?: string;
      [key: string]: unknown;
    };

type NormalizedExpose = {
  key: string;
  request: string;
  preloadRequests: string[];
  rawValue: RawExposeValue;
  name?: string;
  explicitIsService?: boolean;
};

function cloneRawExposeValue(raw: RawExposeValue): RawExposeValue {
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) return [...raw];
  return {
    ...raw,
    import: Array.isArray(raw.import) ? [...raw.import] : raw.import,
  };
}

function normalizeExposes(
  exposes: moduleFederationPlugin.Exposes | undefined,
): NormalizedExpose[] {
  if (!exposes) return [];
  const entries: NormalizedExpose[] = [];
  const add = (key: string, value: unknown) => {
    if (typeof value === 'string') {
      entries.push({
        key,
        request: value,
        preloadRequests: [],
        rawValue: value,
      });
      return;
    }
    if (
      Array.isArray(value) &&
      value.length > 0 &&
      value.every((v): v is string => typeof v === 'string')
    ) {
      entries.push({
        key,
        request: value[value.length - 1],
        preloadRequests: value.slice(0, -1),
        rawValue: [...value],
      });
      return;
    }
    if (value && typeof value === 'object' && 'import' in value) {
      const obj = value as ExposeObjectEntry;
      const imports =
        typeof obj.import === 'string'
          ? [obj.import]
          : Array.isArray(obj.import) &&
              obj.import.length > 0 &&
              obj.import.every((v): v is string => typeof v === 'string')
            ? obj.import
            : undefined;
      if (imports) {
        const { isService, ...rest } = obj;
        entries.push({
          key,
          request: imports[imports.length - 1],
          preloadRequests: imports.slice(0, -1),
          rawValue: {
            ...rest,
            import: Array.isArray(obj.import) ? [...imports] : imports[0],
          },
          name: obj.name,
          explicitIsService:
            typeof isService === 'boolean' ? isService : undefined,
        });
      }
    }
  };
  if (Array.isArray(exposes)) {
    for (const item of exposes) {
      if (typeof item === 'string') add(item, item);
      else if (item && typeof item === 'object') {
        for (const [k, v] of Object.entries(item)) add(k, v);
      }
    }
  } else {
    for (const [k, v] of Object.entries(exposes)) add(k, v);
  }
  return entries;
}

function splitResourceQueryAndHash(request: string): {
  filePart: string;
  suffix: string;
} {
  const queryIndex = request.indexOf('?');
  const hashSearchStart = request.startsWith('#') ? 1 : 0;
  const hashIndex = request.indexOf('#', hashSearchStart);
  const splitIndex =
    queryIndex >= 0 && hashIndex >= 0
      ? Math.min(queryIndex, hashIndex)
      : queryIndex >= 0
        ? queryIndex
        : hashIndex;
  if (splitIndex < 0) return { filePart: request, suffix: '' };
  return {
    filePart: request.slice(0, splitIndex),
    suffix: request.slice(splitIndex),
  };
}

function isRelativeOrAbsolutePathRequest(filePart: string): boolean {
  return (
    filePart.startsWith('./') ||
    filePart.startsWith('../') ||
    filePart === '.' ||
    filePart === '..' ||
    filePart.startsWith('/') ||
    path.isAbsolute(filePart)
  );
}

function resolveExposeFilePath(
  appDirectory: string,
  request: string,
): string | undefined {
  const { filePart } = splitResourceQueryAndHash(request);
  if (!isRelativeOrAbsolutePathRequest(filePart)) return undefined;
  const resolved = path.isAbsolute(filePart)
    ? filePart
    : path.resolve(appDirectory, filePart);
  return resolved.replaceAll('\\', '/');
}

function resolveExposeImportSpecifier(
  appDirectory: string,
  request: string,
): string {
  const { filePart, suffix } = splitResourceQueryAndHash(request);
  if (!isRelativeOrAbsolutePathRequest(filePart)) return request;
  const resolved = path.isAbsolute(filePart)
    ? filePart
    : path.resolve(appDirectory, filePart);
  return `${resolved.replaceAll('\\', '/')}${suffix}`;
}

const SOURCE_EXTENSIONS = [
  '.tsx',
  '.ts',
  '.jsx',
  '.js',
  '.mjs',
  '.mts',
  '.cjs',
  '.cts',
];

function findExistingModuleFile(resolvedBase: string): string | undefined {
  const candidates = [
    resolvedBase,
    ...SOURCE_EXTENSIONS.map(ext => `${resolvedBase}${ext}`),
    ...SOURCE_EXTENSIONS.map(ext => path.join(resolvedBase, `index${ext}`)),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Ignore missing candidates.
    }
  }
  return undefined;
}

function findNearestPackageJson(startDir: string): string | undefined {
  let current = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(current, 'package.json');
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Ignore missing package.json.
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function createTsconfigResolver(
  appDirectory: string,
): (specifier: string) => string | undefined {
  let cachedMatcher: MatchPath | null | undefined;
  return (specifier: string): string | undefined => {
    if (cachedMatcher === undefined) {
      try {
        const tsconfigPath = path.join(appDirectory, 'tsconfig.json');
        if (fs.existsSync(tsconfigPath)) {
          const tsconfig = readTsConfigWithExtends(tsconfigPath);
          const paths = tsconfig.compilerOptions?.paths;
          const baseUrl =
            tsconfig.baseUrl ?? tsconfig.pathsBaseDir ?? appDirectory;
          cachedMatcher =
            paths && Object.keys(paths).length > 0
              ? createMatchPath(baseUrl, paths)
              : null;
        } else {
          cachedMatcher = null;
        }
      } catch {
        cachedMatcher = null;
      }
    }
    if (!cachedMatcher) return undefined;
    try {
      const matched = cachedMatcher(
        specifier,
        undefined,
        undefined,
        SOURCE_EXTENSIONS,
      );
      return matched ? findExistingModuleFile(matched) : undefined;
    } catch {
      return undefined;
    }
  };
}

function resolveLocalModuleFile(
  request: string,
  baseDir: string,
  appDirectory: string,
  resolveTsconfigPath: (specifier: string) => string | undefined,
): string | undefined {
  const { filePart } = splitResourceQueryAndHash(request);
  if (!filePart) return undefined;
  if (isRelativeOrAbsolutePathRequest(filePart)) {
    const resolvedBase = path.isAbsolute(filePart)
      ? filePart
      : path.resolve(baseDir, filePart);
    return findExistingModuleFile(resolvedBase);
  }
  if (filePart.startsWith('#')) {
    const pkgJson =
      findNearestPackageJson(baseDir) ?? findNearestPackageJson(appDirectory);
    if (pkgJson) {
      try {
        const resolved = createRequire(pkgJson).resolve(filePart);
        const existing = findExistingModuleFile(resolved);
        if (
          existing &&
          !existing.replaceAll('\\', '/').includes('/node_modules/')
        ) {
          return existing;
        }
      } catch {
        // Fall through to tsconfig paths.
      }
    }
  }
  const tsconfigMatched = resolveTsconfigPath(filePart);
  if (
    tsconfigMatched &&
    !tsconfigMatched.replaceAll('\\', '/').includes('/node_modules/')
  ) {
    return tsconfigMatched;
  }
  return undefined;
}

const BRIDGE_PROVIDER_FACTORY_NAMES = new Set([
  'createBridgeRscServerComponent',
  'createBridgeRscClientComponent',
  'createBridgeComponent',
]);

function isBridgeProviderFactoryExport(
  moduleSource: string,
  exportName: string,
): boolean {
  if (
    moduleSource === '@module-federation/bridge-react' ||
    moduleSource.startsWith('@module-federation/bridge-react/') ||
    /^@module-federation\/modern-js(?:-v3)?\/react(?:-v18|-v19)?$/.test(
      moduleSource,
    )
  ) {
    return BRIDGE_PROVIDER_FACTORY_NAMES.has(exportName);
  }
  if (/^@[^/]+\/runtime\/mf(?:\/|$)/.test(moduleSource)) {
    return (
      BRIDGE_PROVIDER_FACTORY_NAMES.has(exportName) ||
      exportName === 'createModernBridgeComponent'
    );
  }
  return false;
}

function unwrapExpression(expression: Expression): Expression {
  let current = expression;
  for (;;) {
    if (
      current.type === 'ParenthesisExpression' ||
      current.type === 'TsAsExpression' ||
      current.type === 'TsSatisfiesExpression' ||
      current.type === 'TsTypeAssertion' ||
      current.type === 'TsNonNullExpression' ||
      current.type === 'TsConstAssertion' ||
      current.type === 'TsInstantiation'
    ) {
      current = current.expression;
      continue;
    }
    return current;
  }
}

function extractPropertyKeyName(key: PropertyName): string | undefined {
  if (key.type === 'Identifier' || key.type === 'StringLiteral') {
    return key.value;
  }
  return undefined;
}

type ExportClassification = 'provider' | 'factory' | 'unknown';

interface StaticAnalyzerContext {
  appDirectory: string;
  resolveTsconfigPath: (specifier: string) => string | undefined;
  parsedModules: Map<string, Module | null>;
  memo: Map<string, ExportClassification>;
  visiting: Set<string>;
}

function parseModuleCached(
  filePath: string,
  ctx: StaticAnalyzerContext,
): Module | null {
  if (ctx.parsedModules.has(filePath)) {
    return ctx.parsedModules.get(filePath) ?? null;
  }
  try {
    const sourceText = fs.readFileSync(filePath, 'utf8');
    const ext = path.extname(filePath).toLowerCase();
    const isTs =
      ext === '.ts' || ext === '.tsx' || ext === '.mts' || ext === '.cts';
    const isJsx = ext === '.tsx' || ext === '.jsx';
    const ast = parseSync(sourceText, {
      syntax: isTs ? 'typescript' : 'ecmascript',
      ...(isTs ? { tsx: isJsx } : { jsx: isJsx }),
      decorators: true,
    });
    const mod = ast.type === 'Module' ? ast : null;
    ctx.parsedModules.set(filePath, mod);
    return mod;
  } catch {
    ctx.parsedModules.set(filePath, null);
    return null;
  }
}

/**
 * Static ESM export classifier aligned with `@module-federation/manifest`'s
 * `bridgeMetadata.ts` contract (direct/const/aliased/namespace/re-exported
 * Bridge provider factory calls).
 */
function classifyStaticModuleExport(
  filePath: string,
  ctx: StaticAnalyzerContext,
  targetExportName = 'default',
): ExportClassification {
  const cacheKey = `${filePath}::${targetExportName}`;
  if (ctx.memo.has(cacheKey)) return ctx.memo.get(cacheKey)!;
  if (ctx.visiting.has(cacheKey)) return 'unknown';
  ctx.visiting.add(cacheKey);

  try {
    const mod = parseModuleCached(filePath, ctx);
    if (!mod) return 'unknown';

    const moduleDir = path.dirname(filePath);
    const resolveSub = (spec: string) =>
      resolveLocalModuleFile(
        spec,
        moduleDir,
        ctx.appDirectory,
        ctx.resolveTsconfigPath,
      );

    const localImports = new Map<
      string,
      { source: string; imported: string }
    >();
    const namespaceImports = new Map<string, string>();
    const localConsts = new Map<string, Expression>();
    const localExports = new Map<
      string,
      | { kind: 'expr'; expr: Expression }
      | { kind: 'local'; local: string }
      | { kind: 'reexport'; source: string; imported: string }
    >();
    const starReexports: string[] = [];

    for (const item of mod.body) {
      if (item.type === 'ImportDeclaration') {
        if (item.typeOnly) continue;
        const source = item.source.value;
        for (const spec of item.specifiers) {
          if (spec.type === 'ImportSpecifier') {
            if (spec.isTypeOnly) continue;
            localImports.set(spec.local.value, {
              source,
              imported: spec.imported ? spec.imported.value : spec.local.value,
            });
          } else if (spec.type === 'ImportDefaultSpecifier') {
            localImports.set(spec.local.value, { source, imported: 'default' });
          } else if (spec.type === 'ImportNamespaceSpecifier') {
            namespaceImports.set(spec.local.value, source);
          }
        }
      } else if (item.type === 'VariableDeclaration' && item.kind === 'const') {
        for (const decl of item.declarations) {
          if (decl.id.type === 'Identifier' && decl.init) {
            localConsts.set(decl.id.value, decl.init);
          }
        }
      } else if (item.type === 'ExportDeclaration') {
        if (
          item.declaration.type === 'VariableDeclaration' &&
          item.declaration.kind === 'const'
        ) {
          for (const decl of item.declaration.declarations) {
            if (decl.id.type === 'Identifier' && decl.init) {
              localConsts.set(decl.id.value, decl.init);
              localExports.set(decl.id.value, {
                kind: 'local',
                local: decl.id.value,
              });
            }
          }
        }
      } else if (item.type === 'ExportDefaultExpression') {
        localExports.set('default', { kind: 'expr', expr: item.expression });
      } else if (item.type === 'ExportNamedDeclaration') {
        if (item.typeOnly) continue;
        const fromSource = item.source?.value;
        for (const spec of item.specifiers) {
          if (spec.type === 'ExportSpecifier') {
            if (spec.isTypeOnly) continue;
            const orig = spec.orig.value;
            const exported = spec.exported ? spec.exported.value : orig;
            if (fromSource) {
              localExports.set(exported, {
                kind: 'reexport',
                source: fromSource,
                imported: orig,
              });
            } else {
              localExports.set(exported, { kind: 'local', local: orig });
            }
          } else if (spec.type === 'ExportDefaultSpecifier' && fromSource) {
            localExports.set(spec.exported.value, {
              kind: 'reexport',
              source: fromSource,
              imported: 'default',
            });
          }
        }
      } else if (
        item.type === 'ExportAllDeclaration' &&
        !(item as { typeOnly?: boolean }).typeOnly
      ) {
        starReexports.push(item.source.value);
      }
    }

    const resolveImported = (
      source: string,
      imported: string,
    ): ExportClassification => {
      if (isBridgeProviderFactoryExport(source, imported)) return 'factory';
      const nextFile = resolveSub(source);
      return nextFile
        ? classifyStaticModuleExport(nextFile, ctx, imported)
        : 'unknown';
    };

    const classifyExpr = (
      rawExpr: Expression,
      seenLocals: Set<string>,
    ): ExportClassification => {
      const expr = unwrapExpression(rawExpr);
      if (expr.type === 'Identifier') {
        const name = expr.value;
        if (seenLocals.has(name)) return 'unknown';
        const nextSeen = new Set(seenLocals);
        nextSeen.add(name);
        if (localConsts.has(name)) {
          return classifyExpr(localConsts.get(name)!, nextSeen);
        }
        const imp = localImports.get(name);
        if (imp) return resolveImported(imp.source, imp.imported);
        return 'unknown';
      }
      if (
        expr.type === 'MemberExpression' &&
        expr.object.type === 'Identifier'
      ) {
        const nsSource = namespaceImports.get(expr.object.value);
        if (!nsSource) return 'unknown';
        const propName =
          expr.property.type === 'Identifier'
            ? expr.property.value
            : expr.property.type === 'Computed' &&
                expr.property.expression.type === 'StringLiteral'
              ? expr.property.expression.value
              : undefined;
        return propName ? resolveImported(nsSource, propName) : 'unknown';
      }
      if (
        expr.type === 'CallExpression' &&
        expr.callee.type !== 'Super' &&
        expr.callee.type !== 'Import'
      ) {
        const calleeKind = classifyExpr(expr.callee, seenLocals);
        return calleeKind === 'factory' ? 'provider' : 'unknown';
      }
      return 'unknown';
    };

    let result: ExportClassification = 'unknown';
    const target = localExports.get(targetExportName);
    if (target) {
      if (target.kind === 'expr') {
        result = classifyExpr(target.expr, new Set());
      } else if (target.kind === 'local') {
        if (localConsts.has(target.local)) {
          result = classifyExpr(
            localConsts.get(target.local)!,
            new Set([target.local]),
          );
        } else if (localImports.has(target.local)) {
          const imp = localImports.get(target.local)!;
          result = resolveImported(imp.source, imp.imported);
        }
      } else if (target.kind === 'reexport') {
        result = resolveImported(target.source, target.imported);
      }
    } else if (targetExportName !== 'default') {
      for (const starSource of starReexports) {
        const subKind = resolveImported(starSource, targetExportName);
        if (subKind !== 'unknown') {
          result = subKind;
          break;
        }
      }
    }

    // Ignore unused helper reference warning while preserving PropertyName import if needed.
    void extractPropertyKeyName;
    ctx.memo.set(cacheKey, result);
    return result;
  } finally {
    ctx.visiting.delete(cacheKey);
  }
}

function writeIfChanged(filePath: string, content: string): void {
  const existing = fs.existsSync(filePath)
    ? fs.readFileSync(filePath, 'utf8')
    : undefined;
  if (existing !== content) {
    fs.writeFileSync(filePath, content, 'utf8');
  }
}

function createSlug(exposeKey: string): string {
  const cleaned = exposeKey
    .replace(/^\.\/?/, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase();
  const hash = createHash('sha256').update(exposeKey).digest('hex').slice(0, 8);
  return `${cleaned || 'root'}-${hash}`;
}

export interface PrepareRscServiceExposesOptions {
  exposes: moduleFederationPlugin.Exposes | undefined;
  appDirectory: string;
  internalDirectory?: string;
  metaName?: string;
  containerName?: string;
  defaultIsService: boolean;
  buildAssetPrefix?: string;
}

function hasPackageInNodeModulesChain(
  startDir: string,
  packageName: string,
): boolean {
  let current = path.resolve(startDir);
  for (;;) {
    if (path.basename(current) !== 'node_modules') {
      if (fs.existsSync(path.join(current, 'node_modules', packageName))) {
        return true;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function resolvePackageEsmSubpathFromSelf(
  packageName: string,
  esmRelativePath: string,
): string | undefined {
  try {
    const entry = require.resolve(packageName);
    let current = path.dirname(entry);
    for (;;) {
      const pkgJsonPath = path.join(current, 'package.json');
      if (fs.existsSync(pkgJsonPath)) {
        const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
          name?: string;
        };
        if (pkgJson.name === packageName) {
          const esmCandidate = path.join(current, esmRelativePath);
          if (fs.existsSync(esmCandidate)) {
            return esmCandidate.replaceAll('\\', '/');
          }
          break;
        }
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  } catch {
    // Ignore when unresolvable from self.
  }
  return undefined;
}

function resolveSelfSubpath(specifier: string): string | undefined {
  try {
    return require.resolve(specifier).replaceAll('\\', '/');
  } catch {
    return undefined;
  }
}

interface GeneratedRscRuntimeSpecifiers {
  rscRenderSpec: string;
  rscDomEdgeSpec: string;
  rscDomBrowserSpec: string;
  bridgeRscServerSpec: string;
  bridgeRscClientSpec: string;
  rscHelpersSpec: string;
}

function resolveGeneratedRscRuntimeSpecifiers(
  appDirectory: string,
  targetDir: string,
  metaName: string,
): GeneratedRscRuntimeSpecifiers {
  const nodeModulesDir = path.join(appDirectory, 'node_modules');
  const hasAppNodeModules =
    fs.existsSync(nodeModulesDir) &&
    fs.readdirSync(nodeModulesDir).some(name => name !== '.modern-js');
  const runtimePkg = `@${metaName}/runtime`;
  const runtimeRscServerSpec = `${runtimePkg}/rsc/server`;
  const runtimeRscClientSpec = `${runtimePkg}/rsc/client`;
  const hasRuntimePkg =
    hasAppNodeModules && hasPackageInNodeModulesChain(targetDir, runtimePkg);
  const hasBridgeReactPkg =
    hasAppNodeModules &&
    hasPackageInNodeModulesChain(targetDir, '@module-federation/bridge-react');
  const hasRscDomPkg =
    hasAppNodeModules &&
    hasPackageInNodeModulesChain(targetDir, 'react-server-dom-rspack');

  let rscRenderSpec = runtimeRscServerSpec;
  if (hasAppNodeModules) {
    if (hasRuntimePkg) {
      rscRenderSpec = runtimeRscServerSpec;
    } else if (hasPackageInNodeModulesChain(targetDir, '@modern-js/render')) {
      rscRenderSpec = '@modern-js/render/rsc';
    } else {
      rscRenderSpec =
        resolveSelfSubpath('@modern-js/render/rsc') ?? runtimeRscServerSpec;
    }
  }

  return {
    rscRenderSpec,
    rscDomEdgeSpec:
      hasAppNodeModules && !hasRscDomPkg && hasRuntimePkg
        ? runtimeRscServerSpec
        : 'react-server-dom-rspack/client.edge',
    rscDomBrowserSpec:
      hasAppNodeModules && !hasRscDomPkg && hasRuntimePkg
        ? runtimeRscClientSpec
        : 'react-server-dom-rspack/client.browser',
    bridgeRscServerSpec:
      !hasAppNodeModules || hasBridgeReactPkg
        ? '@module-federation/bridge-react/rsc-server'
        : (resolvePackageEsmSubpathFromSelf(
            '@module-federation/bridge-react',
            'dist/rsc-server.mjs',
          ) ?? '@module-federation/bridge-react/rsc-server'),
    bridgeRscClientSpec:
      !hasAppNodeModules || hasBridgeReactPkg
        ? '@module-federation/bridge-react/rsc-client'
        : (resolvePackageEsmSubpathFromSelf(
            '@module-federation/bridge-react',
            'dist/rsc-client.mjs',
          ) ?? '@module-federation/bridge-react/rsc-client'),
    rscHelpersSpec: resolveUniversalInternalPlugin(
      '../ssr-runtime/rscServiceHelpers',
    ).replaceAll('\\', '/'),
  };
}

export interface PreparedRscServiceExposes {
  rscExposeKeys: string[];
  csrExposes: Record<string, RawExposeValue>;
  ssrExposes: Record<string, RawExposeValue>;
  serverAnchorPath: string;
  ensureFiles: () => void;
}

export function prepareRscServiceExposes(
  options: PrepareRscServiceExposesOptions,
): PreparedRscServiceExposes | undefined {
  const entries = normalizeExposes(options.exposes);
  if (!entries.length) return undefined;

  const targetDir =
    options.internalDirectory ||
    path.join(options.appDirectory, 'node_modules', '.modern-js');
  const rscExposeKeys: string[] = [];
  const serverWrapperSlugs: string[] = [];
  const csrExposes: Record<string, RawExposeValue> = {};
  const ssrExposes: Record<string, RawExposeValue> = {};
  const pendingFiles: Array<{ filePath: string; content: string }> = [];
  const resolveTsconfigPath = createTsconfigResolver(options.appDirectory);
  const analysisContext: StaticAnalyzerContext = {
    appDirectory: options.appDirectory,
    resolveTsconfigPath,
    parsedModules: new Map(),
    memo: new Map(),
    visiting: new Set(),
  };
  const metaName = options.metaName || 'modern-js';
  let runtimeSpecs: GeneratedRscRuntimeSpecifiers | undefined;

  for (const entry of entries) {
    const isDataExpose = entry.key.endsWith('.data');
    const resolvedFilePath = resolveExposeFilePath(
      options.appDirectory,
      entry.request,
    );
    const resolvedImportSpec = resolveExposeImportSpecifier(
      options.appDirectory,
      entry.request,
    );
    const resolvedTypeSpec =
      resolvedFilePath ?? splitResourceQueryAndHash(entry.request).filePart;
    const eligibleForRscService =
      !isDataExpose &&
      entry.explicitIsService !== false &&
      (entry.explicitIsService === true || options.defaultIsService);
    const entrySourceFile = eligibleForRscService
      ? resolveLocalModuleFile(
          entry.request,
          options.appDirectory,
          options.appDirectory,
          resolveTsconfigPath,
        )
      : undefined;
    const alreadyManualBridgeProvider = entrySourceFile
      ? classifyStaticModuleExport(entrySourceFile, analysisContext) ===
        'provider'
      : false;

    if (!eligibleForRscService || alreadyManualBridgeProvider) {
      csrExposes[entry.key] = cloneRawExposeValue(entry.rawValue);
      ssrExposes[entry.key] = cloneRawExposeValue(entry.rawValue);
      continue;
    }

    fs.mkdirSync(targetDir, { recursive: true });
    runtimeSpecs ??= resolveGeneratedRscRuntimeSpecifiers(
      options.appDirectory,
      targetDir,
      metaName,
    );
    const slug = createSlug(entry.key);
    const rscEntryFile = path.join(targetDir, `mf-rsc-entry-${slug}.tsx`);
    const serverWrapperFile = path.join(targetDir, `mf-rsc-server-${slug}.ts`);
    const clientWrapperFile = path.join(targetDir, `mf-rsc-client-${slug}.ts`);

    const preloadImports = entry.preloadRequests
      .map(
        req =>
          `import ${JSON.stringify(resolveExposeImportSpecifier(options.appDirectory, req))};\n`,
      )
      .join('');
    const rscEntrySource = `'use server-entry';
${preloadImports}import React from 'react';
import { renderRsc } from ${JSON.stringify(runtimeSpecs.rscRenderSpec)};
import TargetExport from ${JSON.stringify(resolvedImportSpec)};

function isRenderableComponent(value: unknown): value is React.ComponentType<any> {
  return (
    typeof value === 'function' ||
    (typeof value === 'object' && value !== null && '$$typeof' in value)
  );
}

export function renderRscExpose(
  props: Record<string, unknown>,
  options: {
    moduleLoading?: { prefix: string; crossOrigin?: string | null };
    identifierPrefix?: string;
    signal?: AbortSignal;
    onError?: (error: unknown) => void;
  },
) {
  const candidate = isRenderableComponent(TargetExport)
    ? TargetExport
    : (TargetExport as { default?: unknown })?.default;
  if (!isRenderableComponent(candidate)) {
    throw new Error(
      ${JSON.stringify(`RSC Service expose '${entry.key}' must export a default React Server Component.`)},
    );
  }
  return renderRsc({
    element: React.createElement(candidate, props),
    ...options,
  });
}
`;

    const buildPrefix = options.buildAssetPrefix || '';
    const containerName = options.containerName || '';
    const serverWrapperSource = `import { renderToReadableStream } from 'react-dom/server.edge';
import { createFromReadableStream } from ${JSON.stringify(runtimeSpecs.rscDomEdgeSpec)};
import { createBridgeRscServerComponent as createBridgeComponent } from ${JSON.stringify(runtimeSpecs.bridgeRscServerSpec)};
import {
  type RscManifestShape,
  renderRscHtmlStream,
  resolveRscEntryCssFiles,
  resolveRscModuleLoading,
  withRscModuleLoading,
} from ${JSON.stringify(runtimeSpecs.rscHelpersSpec)};
import { renderRscExpose } from ${JSON.stringify(`./mf-rsc-entry-${slug}`)};

declare const __rspack_rsc_manifest__: RscManifestShape;

const BUILD_ASSET_PREFIX = ${JSON.stringify(buildPrefix)};
const CONTAINER_NAME = ${JSON.stringify(containerName)};
const getManifest = (): RscManifestShape =>
  typeof __rspack_rsc_manifest__ !== 'undefined'
    ? __rspack_rsc_manifest__
    : undefined;

export default createBridgeComponent({
  isService: true,
  renderRscStream: info =>
    renderRscExpose(info.props, {
      moduleLoading: resolveRscModuleLoading(getManifest(), info, BUILD_ASSET_PREFIX),
      identifierPrefix: info.identifierPrefix,
      signal: info.signal,
    }),
  decodeRscStream: (stream, info) => {
    const manifest = getManifest();
    const moduleLoading = resolveRscModuleLoading(manifest, info, BUILD_ASSET_PREFIX);
    return withRscModuleLoading(manifest, moduleLoading, () =>
      createFromReadableStream(
        stream,
        info?.nonce ? { nonce: info.nonce } : undefined,
      ),
    );
  },
  renderHtmlStream: (element, info) =>
    renderRscHtmlStream(renderToReadableStream, element, info),
  stylesheets: info =>
    resolveRscEntryCssFiles(getManifest(), info, BUILD_ASSET_PREFIX, CONTAINER_NAME),
});
`;

    const clientWrapperSource = `import type * as React from 'react';
import type * as TargetModule from ${JSON.stringify(resolvedTypeSpec)};
import { createRoot, hydrateRoot } from 'react-dom/client';
// @ts-ignore react-server-dom-rspack does not ship standalone declaration files
import { createFromReadableStream } from ${JSON.stringify(runtimeSpecs.rscDomBrowserSpec)};
import { createBridgeRscClientComponent as createBridgeComponent } from ${JSON.stringify(runtimeSpecs.bridgeRscClientSpec)};

type TargetExport = typeof TargetModule extends { default: infer D }
  ? D
  : unknown;
type TargetProps = TargetExport extends React.ComponentType<infer P>
  ? P extends object
    ? P
    : Record<string, unknown>
  : TargetExport extends (props: infer P) => any
    ? P extends object
      ? P
      : Record<string, unknown>
    : Record<string, unknown>;

export default createBridgeComponent<TargetProps>({
  isService: true,
  decodeRscStream: (stream: ReadableStream<Uint8Array>) =>
    createFromReadableStream(stream),
  hydrateRoot: (container, children, options) =>
    hydrateRoot(container as Element, children, options),
  createRoot: (container, options) =>
    createRoot(container as Element, options),
});
`;

    pendingFiles.push(
      { filePath: rscEntryFile, content: rscEntrySource },
      { filePath: serverWrapperFile, content: serverWrapperSource },
      { filePath: clientWrapperFile, content: clientWrapperSource },
    );

    rscExposeKeys.push(entry.key);
    serverWrapperSlugs.push(slug);
    csrExposes[entry.key] = entry.name
      ? { import: clientWrapperFile, name: entry.name }
      : clientWrapperFile;
    ssrExposes[entry.key] = entry.name
      ? { import: serverWrapperFile, name: entry.name }
      : serverWrapperFile;
  }

  if (!rscExposeKeys.length) return undefined;
  const serverAnchorPath = path.join(targetDir, 'mf-rsc-server-anchor.ts');
  const serverAnchorSource = `${serverWrapperSlugs
    .map(slug => `import './mf-rsc-server-${slug}';`)
    .join('\n')}\nexport {};\n`;
  pendingFiles.push({
    filePath: serverAnchorPath,
    content: serverAnchorSource,
  });
  const ensureFiles = () => {
    fs.mkdirSync(targetDir, { recursive: true });
    for (const file of pendingFiles) {
      writeIfChanged(file.filePath, file.content);
    }
  };
  ensureFiles();
  return {
    rscExposeKeys,
    csrExposes,
    ssrExposes,
    serverAnchorPath,
    ensureFiles,
  };
}

export class RscContainerRuntimePlugin {
  constructor(private readonly containerName: string) {}

  apply(compiler: Rspack.Compiler) {
    const { RuntimeGlobals } = compiler.webpack;
    compiler.hooks.thisCompilation.tap(
      'ModernRscContainerRuntimePlugin',
      compilation => {
        compilation.hooks.additionalTreeRuntimeRequirements.tap(
          'ModernRscContainerRuntimePlugin',
          (chunk, set) => {
            if (chunk.name === this.containerName) {
              set.add(RuntimeGlobals.ensureChunkHandlers);
              set.add(RuntimeGlobals.getChunkScriptFilename);
              set.add(RuntimeGlobals.publicPath);
            }
          },
        );
      },
    );
  }
}

export class RscServerRuntimeInitPlugin {
  constructor(private readonly uniqueName: string) {}

  apply(compiler: Rspack.Compiler) {
    const { RuntimeGlobals, RuntimeModule } = compiler.webpack;
    const uniqueName = this.uniqueName;
    class EnsureInitializeSharingDataRuntimeModule extends RuntimeModule {
      constructor() {
        super('mf-rsc-ensure-sharing-data', RuntimeModule.STAGE_NORMAL);
      }
      override generate() {
        return [
          `${RuntimeGlobals.shareScopeMap} = ${RuntimeGlobals.shareScopeMap} || {};`,
          `${RuntimeGlobals.require}.initializeSharingData = ${RuntimeGlobals.require}.initializeSharingData || { scopeToSharingDataMapping: {}, uniqueName: ${JSON.stringify(uniqueName)} };`,
          `${RuntimeGlobals.initializeSharing} = ${RuntimeGlobals.initializeSharing} || function() { return Promise.resolve(); };`,
        ].join('\n');
      }
    }
    compiler.hooks.thisCompilation.tap(
      'ModernRscServerRuntimeInitPlugin',
      compilation => {
        compilation.hooks.additionalTreeRuntimeRequirements.tap(
          'ModernRscServerRuntimeInitPlugin',
          (chunk, set) => {
            set.add(RuntimeGlobals.shareScopeMap);
            set.add(RuntimeGlobals.initializeSharing);
            compilation.addRuntimeModule(
              chunk,
              new EnsureInitializeSharingDataRuntimeModule(),
            );
          },
        );
      },
    );
  }
}
