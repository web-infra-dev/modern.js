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
  type ArrowFunctionExpression,
  type Expression,
  type FunctionDeclaration,
  type FunctionExpression,
  type Module,
  type ObjectExpression,
  type Pattern,
  type Statement,
} from '@swc/core';
import {
  isRequiredVersion,
  type moduleFederationPlugin,
} from '@module-federation/sdk';
import { resolveSharedRequiredVersions } from './sharedConfig';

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
  // Leading `#` is a Node/TypeScript package.json `#imports` subpath specifier, not a fragment.
  const hashSearchStart = request.startsWith('#') ? 1 : 0;
  const hashIndex = request.indexOf('#', hashSearchStart);
  const splitIndex =
    queryIndex >= 0 && hashIndex >= 0
      ? Math.min(queryIndex, hashIndex)
      : queryIndex >= 0
        ? queryIndex
        : hashIndex;
  if (splitIndex < 0) {
    return { filePart: request, suffix: '' };
  }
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
  if (!isRelativeOrAbsolutePathRequest(filePart)) {
    return undefined;
  }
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
  if (!isRelativeOrAbsolutePathRequest(filePart)) {
    // Keep bare package / alias specifiers (e.g. 'core-js/stable', '@/init') untouched.
    return request;
  }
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
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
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
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Ignore missing package.json at this level.
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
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
        // Fall through to tsconfig paths if unresolved.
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

function isBridgeProviderPackage(moduleSource: string): boolean {
  return (
    moduleSource === '@module-federation/bridge-react' ||
    moduleSource.startsWith('@module-federation/bridge-react/') ||
    /^@[^/]+\/runtime\/mf(?:\/|$)/.test(moduleSource) ||
    /^@module-federation\/modern-js(?:-v3)?\/react(?:-v18|-v19)?$/.test(
      moduleSource,
    )
  );
}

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
  while (
    current.type === 'TsAsExpression' ||
    current.type === 'TsSatisfiesExpression' ||
    current.type === 'TsConstAssertion' ||
    current.type === 'TsTypeAssertion' ||
    current.type === 'TsNonNullExpression' ||
    current.type === 'TsInstantiation' ||
    current.type === 'ParenthesisExpression'
  ) {
    current = current.expression;
  }
  return current;
}

function extractRequireSource(expression: Expression): string | undefined {
  const unwrapped = unwrapExpression(expression);
  if (
    unwrapped.type !== 'CallExpression' ||
    unwrapped.callee.type !== 'Identifier' ||
    unwrapped.callee.value !== 'require' ||
    unwrapped.arguments.length !== 1 ||
    unwrapped.arguments[0].spread
  ) {
    return undefined;
  }
  const arg = unwrapExpression(unwrapped.arguments[0].expression);
  if (arg.type === 'StringLiteral') {
    return arg.value;
  }
  if (
    arg.type === 'TemplateLiteral' &&
    arg.expressions.length === 0 &&
    arg.quasis.length === 1
  ) {
    return arg.quasis[0].cooked ?? arg.quasis[0].raw;
  }
  return undefined;
}

function extractStaticPropertyName(
  property:
    | { type: 'Identifier'; value: string }
    | { type: 'PrivateName' }
    | { type: 'Computed'; expression: Expression },
): string | undefined {
  if (property.type === 'Identifier') {
    return property.value;
  }
  if (property.type === 'Computed') {
    const expr = unwrapExpression(property.expression);
    if (expr.type === 'StringLiteral') {
      return expr.value;
    }
    if (
      expr.type === 'TemplateLiteral' &&
      expr.expressions.length === 0 &&
      expr.quasis.length === 1
    ) {
      return expr.quasis[0].cooked ?? expr.quasis[0].raw;
    }
  }
  return undefined;
}

function collectPatternBindings(pattern: Pattern, out: Set<string>): void {
  if (pattern.type === 'Identifier') {
    out.add(pattern.value);
    return;
  }
  if (pattern.type === 'AssignmentPattern') {
    collectPatternBindings(pattern.left, out);
    return;
  }
  if (pattern.type === 'RestElement') {
    collectPatternBindings(pattern.argument, out);
    return;
  }
  if (pattern.type === 'ArrayPattern') {
    for (const elem of pattern.elements) {
      if (elem) collectPatternBindings(elem, out);
    }
    return;
  }
  if (pattern.type === 'ObjectPattern') {
    for (const prop of pattern.properties) {
      if (prop.type === 'AssignmentPatternProperty') {
        out.add(prop.key.value);
      } else if (prop.type === 'KeyValuePatternProperty') {
        collectPatternBindings(prop.value, out);
      } else if (prop.type === 'RestElement') {
        collectPatternBindings(prop.argument, out);
      }
    }
  }
}

type StaticValue =
  | { kind: 'provider' }
  | { kind: 'factory'; returns: StaticValue; depth: number }
  | { kind: 'bridge-namespace'; moduleSource: string }
  | { kind: 'local-namespace'; filePath: string }
  | { kind: 'unknown' };

const UNKNOWN_VALUE: StaticValue = { kind: 'unknown' };
const PROVIDER_VALUE: StaticValue = { kind: 'provider' };
const PROVIDER_FACTORY_VALUE: StaticValue = {
  kind: 'factory',
  returns: PROVIDER_VALUE,
  depth: 1,
};

function sameStaticValue(a: StaticValue, b: StaticValue): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'provider' || a.kind === 'unknown') return true;
  if (a.kind === 'factory' && b.kind === 'factory') {
    return a.depth === b.depth && sameStaticValue(a.returns, b.returns);
  }
  if (a.kind === 'bridge-namespace' && b.kind === 'bridge-namespace') {
    return a.moduleSource === b.moduleSource;
  }
  if (a.kind === 'local-namespace' && b.kind === 'local-namespace') {
    return a.filePath === b.filePath;
  }
  return false;
}

interface ProviderAnalysisContext {
  appDirectory: string;
  resolveTsconfigPath: (specifier: string) => string | undefined;
  parsedFiles: Map<string, Module | null>;
  exportMemo: Map<string, StaticValue>;
  inProgress: Set<string>;
}

function createProviderAnalysisContext(
  appDirectory: string,
  resolveTsconfigPath: (specifier: string) => string | undefined,
): ProviderAnalysisContext {
  return {
    appDirectory,
    resolveTsconfigPath,
    parsedFiles: new Map(),
    exportMemo: new Map(),
    inProgress: new Set(),
  };
}

function parseModuleCached(
  filePath: string,
  ctx: ProviderAnalysisContext,
): Module | null {
  if (ctx.parsedFiles.has(filePath)) {
    return ctx.parsedFiles.get(filePath)!;
  }
  let parsed: Module | null = null;
  try {
    const sourceText = fs.readFileSync(filePath, 'utf8');
    const ast = parseSync(sourceText, {
      syntax: 'typescript',
      decorators: true,
      tsx: !/\.[mc]?ts$/i.test(filePath),
    });
    if (ast.type === 'Module') {
      parsed = ast;
    }
  } catch {
    parsed = null;
  }
  ctx.parsedFiles.set(filePath, parsed);
  return parsed;
}

type FunctionLikeNode =
  | FunctionDeclaration
  | FunctionExpression
  | ArrowFunctionExpression;

/**
 * Symbolically classify a module export (`provider`, `factory`, namespace, or
 * `unknown`) via AST analysis without executing user code. Handles re-exported
 * or locally wrapped Provider factories (`export { make } from './factory'`,
 * `export function make(opts) { return createBridgeRscServerComponent(opts); }`)
 * as well as all `@module-federation/bridge-react/*` and `@*\/runtime/mf*`
 * subpaths while keeping `import type`, comments, and string literals inert.
 */
function classifyModuleExport(
  filePath: string,
  ctx: ProviderAnalysisContext,
  targetExportName = 'default',
): StaticValue {
  const cacheKey = `${filePath}::${targetExportName}`;
  if (ctx.exportMemo.has(cacheKey)) {
    return ctx.exportMemo.get(cacheKey)!;
  }
  if (ctx.inProgress.has(cacheKey) || ctx.inProgress.size > 32) {
    return UNKNOWN_VALUE;
  }
  ctx.inProgress.add(cacheKey);
  try {
    const parsedModule = parseModuleCached(filePath, ctx);
    if (!parsedModule) {
      ctx.exportMemo.set(cacheKey, UNKNOWN_VALUE);
      return UNKNOWN_VALUE;
    }

    const directBindings = new Map<string, StaticValue>();
    const namespaceImports = new Map<string, string>();
    const localImports = new Map<
      string,
      { source: string; importedName: string }
    >();
    const constants = new Map<string, Expression>();
    const destructuredConsts = new Map<
      string,
      { objectExpr: Expression; propName: string }
    >();
    const functions = new Map<string, FunctionLikeNode>();
    const exportedNames = new Set<string>();
    const moduleDir = path.dirname(filePath);

    for (const item of parsedModule.body) {
      if (item.type === 'ImportDeclaration' && !item.typeOnly) {
        const from = item.source.value;
        for (const specifier of item.specifiers) {
          if (specifier.type === 'ImportSpecifier') {
            if (specifier.isTypeOnly) continue;
            const importedName =
              specifier.imported?.value || specifier.local.value;
            if (isBridgeProviderFactoryExport(from, importedName)) {
              directBindings.set(specifier.local.value, PROVIDER_FACTORY_VALUE);
            } else if (!isBridgeProviderPackage(from)) {
              localImports.set(specifier.local.value, {
                source: from,
                importedName,
              });
            }
          } else if (specifier.type === 'ImportNamespaceSpecifier') {
            if (isBridgeProviderPackage(from)) {
              directBindings.set(specifier.local.value, {
                kind: 'bridge-namespace',
                moduleSource: from,
              });
            } else {
              namespaceImports.set(specifier.local.value, from);
            }
          } else if (specifier.type === 'ImportDefaultSpecifier') {
            if (isBridgeProviderPackage(from)) {
              directBindings.set(specifier.local.value, {
                kind: 'bridge-namespace',
                moduleSource: from,
              });
            } else {
              localImports.set(specifier.local.value, {
                source: from,
                importedName: 'default',
              });
            }
          }
        }
        continue;
      }

      if (item.type === 'FunctionDeclaration' && !item.declare) {
        functions.set(item.identifier.value, item);
        continue;
      }
      if (
        item.type === 'ExportDeclaration' &&
        item.declaration.type === 'FunctionDeclaration' &&
        !item.declaration.declare
      ) {
        functions.set(item.declaration.identifier.value, item.declaration);
        exportedNames.add(item.declaration.identifier.value);
        continue;
      }

      const varDecl =
        item.type === 'VariableDeclaration'
          ? item
          : item.type === 'ExportDeclaration' &&
              item.declaration.type === 'VariableDeclaration'
            ? item.declaration
            : undefined;
      const isExportedVar = item.type === 'ExportDeclaration';
      if (varDecl && !varDecl.declare && varDecl.kind === 'const') {
        for (const declarator of varDecl.declarations) {
          if (!declarator.init) continue;
          if (declarator.id.type === 'Identifier') {
            constants.set(declarator.id.value, declarator.init);
            if (isExportedVar) {
              exportedNames.add(declarator.id.value);
            }
          } else if (declarator.id.type === 'ObjectPattern') {
            for (const prop of declarator.id.properties) {
              if (prop.type === 'AssignmentPatternProperty') {
                destructuredConsts.set(prop.key.value, {
                  objectExpr: declarator.init,
                  propName: prop.key.value,
                });
                if (isExportedVar) {
                  exportedNames.add(prop.key.value);
                }
              } else if (
                prop.type === 'KeyValuePatternProperty' &&
                (prop.key.type === 'Identifier' ||
                  prop.key.type === 'StringLiteral') &&
                prop.value.type === 'Identifier'
              ) {
                destructuredConsts.set(prop.value.value, {
                  objectExpr: declarator.init,
                  propName: prop.key.value,
                });
                if (isExportedVar) {
                  exportedNames.add(prop.value.value);
                }
              }
            }
          }
        }
      }
    }

    const resolveNextFile = (specifier: string): string | undefined =>
      resolveLocalModuleFile(
        specifier,
        moduleDir,
        ctx.appDirectory,
        ctx.resolveTsconfigPath,
      );

    interface EvalScope {
      localConsts?: Map<string, Expression>;
      shadowed?: Set<string>;
      seenIds: Set<string>;
      fnDepth: number;
    }

    const classifyFunction = (
      fn: FunctionLikeNode,
      parentScope: EvalScope,
    ): StaticValue => {
      if (fn.async || fn.generator || !fn.body || parentScope.fnDepth >= 4) {
        return UNKNOWN_VALUE;
      }
      const shadowed = new Set<string>(parentScope.shadowed);
      if (fn.type === 'ArrowFunctionExpression') {
        for (const pat of fn.params) collectPatternBindings(pat, shadowed);
      } else {
        for (const param of fn.params) {
          if (param.type === 'Parameter') {
            collectPatternBindings(param.pat, shadowed);
          }
        }
      }

      if (!('stmts' in fn.body)) {
        const retVal = classifyExpr(fn.body, {
          localConsts: parentScope.localConsts,
          shadowed,
          seenIds: new Set(parentScope.seenIds),
          fnDepth: parentScope.fnDepth + 1,
        });
        if (retVal.kind === 'provider') {
          return { kind: 'factory', returns: retVal, depth: 1 };
        }
        if (retVal.kind === 'factory' && retVal.depth < 4) {
          return {
            kind: 'factory',
            returns: retVal,
            depth: retVal.depth + 1,
          };
        }
        return UNKNOWN_VALUE;
      }

      const localConsts = new Map<string, Expression>(parentScope.localConsts);
      for (const stmt of fn.body.stmts) {
        if (stmt.type === 'VariableDeclaration' && !stmt.declare) {
          for (const decl of stmt.declarations) {
            if (stmt.kind === 'const' && decl.id.type === 'Identifier' && decl.init) {
              localConsts.set(decl.id.value, decl.init);
              shadowed.delete(decl.id.value);
            } else {
              collectPatternBindings(decl.id, shadowed);
            }
          }
        } else if (stmt.type === 'FunctionDeclaration') {
          shadowed.add(stmt.identifier.value);
        }
      }

      const returnExprs: Expression[] = [];
      let hasBareReturn = false;
      const walkStatements = (stmts: Statement[]): void => {
        for (const stmt of stmts) {
          if (
            stmt.type === 'FunctionDeclaration' ||
            stmt.type === 'ClassDeclaration'
          ) {
            continue;
          }
          if (stmt.type === 'ReturnStatement') {
            if (!stmt.argument) {
              hasBareReturn = true;
            } else {
              returnExprs.push(stmt.argument);
            }
          } else if (stmt.type === 'BlockStatement') {
            walkStatements(stmt.stmts);
          } else if (stmt.type === 'IfStatement') {
            walkStatements([stmt.consequent]);
            if (stmt.alternate) walkStatements([stmt.alternate]);
          } else if (stmt.type === 'SwitchStatement') {
            for (const c of stmt.cases) walkStatements(c.consequent);
          } else if (stmt.type === 'TryStatement') {
            walkStatements(stmt.block.stmts);
            if (stmt.handler) walkStatements(stmt.handler.body.stmts);
            if (stmt.finalizer) walkStatements(stmt.finalizer.stmts);
          } else if (stmt.type === 'LabeledStatement') {
            walkStatements([stmt.body]);
          }
        }
      };
      walkStatements(fn.body.stmts);
      if (hasBareReturn || returnExprs.length === 0) {
        return UNKNOWN_VALUE;
      }

      const bodyScope: EvalScope = {
        localConsts,
        shadowed,
        seenIds: new Set(parentScope.seenIds),
        fnDepth: parentScope.fnDepth + 1,
      };
      let unifiedReturn: StaticValue | undefined;
      for (const retExpr of returnExprs) {
        const val = classifyExpr(retExpr, bodyScope);
        if (val.kind !== 'provider' && val.kind !== 'factory') {
          return UNKNOWN_VALUE;
        }
        if (!unifiedReturn) {
          unifiedReturn = val;
        } else if (!sameStaticValue(unifiedReturn, val)) {
          return UNKNOWN_VALUE;
        }
      }
      if (!unifiedReturn) return UNKNOWN_VALUE;
      if (unifiedReturn.kind === 'provider') {
        return { kind: 'factory', returns: unifiedReturn, depth: 1 };
      }
      if (unifiedReturn.kind === 'factory' && unifiedReturn.depth < 4) {
        return {
          kind: 'factory',
          returns: unifiedReturn,
          depth: unifiedReturn.depth + 1,
        };
      }
      return UNKNOWN_VALUE;
    };

    const classifyObjectProperty = (
      objExpr: ObjectExpression,
      propName: string,
      scope: EvalScope,
    ): StaticValue => {
      for (const prop of objExpr.properties) {
        if (prop.type === 'Identifier' && prop.value === propName) {
          return classifyIdentifier(prop.value, scope);
        }
        if (
          prop.type === 'KeyValueProperty' &&
          (prop.key.type === 'Identifier' ||
            prop.key.type === 'StringLiteral') &&
          prop.key.value === propName
        ) {
          return classifyExpr(prop.value, scope);
        }
      }
      return UNKNOWN_VALUE;
    };

    const classifyMember = (
      objectExpr: Expression,
      propName: string,
      scope: EvalScope,
    ): StaticValue => {
      const objVal = classifyExpr(objectExpr, scope);
      if (objVal.kind === 'bridge-namespace') {
        return isBridgeProviderFactoryExport(objVal.moduleSource, propName)
          ? PROVIDER_FACTORY_VALUE
          : UNKNOWN_VALUE;
      }
      if (objVal.kind === 'local-namespace') {
        return classifyModuleExport(objVal.filePath, ctx, propName);
      }
      const unwrappedObj = unwrapExpression(objectExpr);
      if (unwrappedObj.type === 'ObjectExpression') {
        return classifyObjectProperty(unwrappedObj, propName, scope);
      }
      if (
        unwrappedObj.type === 'Identifier' &&
        !scope.shadowed?.has(unwrappedObj.value)
      ) {
        const init =
          scope.localConsts?.get(unwrappedObj.value) ??
          constants.get(unwrappedObj.value);
        if (init) {
          const unwrappedInit = unwrapExpression(init);
          if (unwrappedInit.type === 'ObjectExpression') {
            return classifyObjectProperty(unwrappedInit, propName, scope);
          }
        }
      }
      return UNKNOWN_VALUE;
    };

    const classifyIdentifier = (
      name: string,
      scope: EvalScope,
    ): StaticValue => {
      const idKey = `id:${name}`;
      if (scope.seenIds.has(idKey)) {
        return UNKNOWN_VALUE;
      }
      if (scope.localConsts?.has(name)) {
        const nextSeen = new Set(scope.seenIds);
        nextSeen.add(idKey);
        return classifyExpr(scope.localConsts.get(name)!, {
          ...scope,
          seenIds: nextSeen,
        });
      }
      if (scope.shadowed?.has(name)) {
        return UNKNOWN_VALUE;
      }
      if (directBindings.has(name)) {
        return directBindings.get(name)!;
      }
      const nextSeen = new Set(scope.seenIds);
      nextSeen.add(idKey);
      const nextScope: EvalScope = { ...scope, seenIds: nextSeen };
      if (constants.has(name)) {
        return classifyExpr(constants.get(name)!, nextScope);
      }
      if (destructuredConsts.has(name)) {
        const entry = destructuredConsts.get(name)!;
        return classifyMember(entry.objectExpr, entry.propName, nextScope);
      }
      if (functions.has(name)) {
        return classifyFunction(functions.get(name)!, nextScope);
      }
      if (namespaceImports.has(name)) {
        const nextFile = resolveNextFile(namespaceImports.get(name)!);
        return nextFile
          ? { kind: 'local-namespace', filePath: nextFile }
          : UNKNOWN_VALUE;
      }
      if (localImports.has(name)) {
        const imported = localImports.get(name)!;
        const nextFile = resolveNextFile(imported.source);
        return nextFile
          ? classifyModuleExport(nextFile, ctx, imported.importedName)
          : UNKNOWN_VALUE;
      }
      return UNKNOWN_VALUE;
    };

    const classifyExpr = (
      expression: Expression,
      scope: EvalScope,
    ): StaticValue => {
      const unwrapped = unwrapExpression(expression);
      if (unwrapped.type === 'Identifier') {
        return classifyIdentifier(unwrapped.value, scope);
      }
      if (
        unwrapped.type === 'ArrowFunctionExpression' ||
        unwrapped.type === 'FunctionExpression'
      ) {
        return classifyFunction(unwrapped, scope);
      }
      if (unwrapped.type === 'MemberExpression') {
        const propName = extractStaticPropertyName(unwrapped.property);
        if (!propName) return UNKNOWN_VALUE;
        return classifyMember(unwrapped.object, propName, scope);
      }
      if (unwrapped.type === 'CallExpression') {
        const requiredSource = extractRequireSource(unwrapped);
        if (requiredSource) {
          if (isBridgeProviderPackage(requiredSource)) {
            return { kind: 'bridge-namespace', moduleSource: requiredSource };
          }
          const nextFile = resolveNextFile(requiredSource);
          return nextFile
            ? { kind: 'local-namespace', filePath: nextFile }
            : UNKNOWN_VALUE;
        }
        if (
          unwrapped.callee.type === 'Super' ||
          unwrapped.callee.type === 'Import'
        ) {
          return UNKNOWN_VALUE;
        }
        const calleeVal = classifyExpr(unwrapped.callee, scope);
        if (calleeVal.kind === 'factory') {
          return calleeVal.returns;
        }
        return UNKNOWN_VALUE;
      }
      return UNKNOWN_VALUE;
    };

    const rootScope: EvalScope = { seenIds: new Set(), fnDepth: 0 };
    let resolved: StaticValue = UNKNOWN_VALUE;

    if (targetExportName === 'default') {
      for (const item of parsedModule.body) {
        if (item.type === 'ExportDefaultExpression') {
          resolved = classifyExpr(item.expression, rootScope);
          if (resolved.kind !== 'unknown') break;
        } else if (item.type === 'ExportDefaultDeclaration') {
          if (item.decl.type === 'FunctionExpression') {
            resolved = classifyFunction(item.decl, rootScope);
          }
          break;
        } else if (
          item.type === 'ExpressionStatement' &&
          item.expression.type === 'AssignmentExpression' &&
          item.expression.operator === '=' &&
          item.expression.left.type === 'MemberExpression'
        ) {
          const prop = extractStaticPropertyName(item.expression.left.property);
          const leftObj = item.expression.left.object;
          const isDefaultCjs =
            leftObj.type === 'Identifier' &&
            ((leftObj.value === 'module' && prop === 'exports') ||
              (leftObj.value === 'exports' && prop === 'default'));
          if (isDefaultCjs) {
            resolved = classifyExpr(item.expression.right, rootScope);
            if (resolved.kind !== 'unknown') break;
          }
        }
      }
    } else {
      if (exportedNames.has(targetExportName)) {
        resolved = classifyIdentifier(targetExportName, rootScope);
      }
      if (resolved.kind === 'unknown') {
        for (const item of parsedModule.body) {
          if (
            item.type !== 'ExpressionStatement' ||
            item.expression.type !== 'AssignmentExpression' ||
            item.expression.operator !== '=' ||
            item.expression.left.type !== 'MemberExpression'
          ) {
            continue;
          }
          const prop = extractStaticPropertyName(item.expression.left.property);
          const leftObj = item.expression.left.object;
          const rightExpr = unwrapExpression(item.expression.right);
          if (
            leftObj.type === 'Identifier' &&
            leftObj.value === 'exports' &&
            prop === targetExportName
          ) {
            resolved = classifyExpr(rightExpr, rootScope);
            if (resolved.kind !== 'unknown') break;
          } else if (
            leftObj.type === 'MemberExpression' &&
            leftObj.object.type === 'Identifier' &&
            leftObj.object.value === 'module' &&
            extractStaticPropertyName(leftObj.property) === 'exports' &&
            prop === targetExportName
          ) {
            resolved = classifyExpr(rightExpr, rootScope);
            if (resolved.kind !== 'unknown') break;
          } else if (
            leftObj.type === 'Identifier' &&
            leftObj.value === 'module' &&
            prop === 'exports' &&
            rightExpr.type === 'ObjectExpression'
          ) {
            resolved = classifyObjectProperty(
              rightExpr,
              targetExportName,
              rootScope,
            );
            if (resolved.kind !== 'unknown') break;
          }
        }
      }
    }

    if (resolved.kind === 'unknown') {
      for (const item of parsedModule.body) {
        if (item.type === 'ExportNamedDeclaration' && !item.typeOnly) {
          for (const specifier of item.specifiers) {
            if (
              specifier.type === 'ExportNamespaceSpecifier' &&
              specifier.name.value === targetExportName &&
              item.source
            ) {
              const src = item.source.value;
              if (isBridgeProviderPackage(src)) {
                resolved = { kind: 'bridge-namespace', moduleSource: src };
              } else {
                const nextFile = resolveNextFile(src);
                if (nextFile) {
                  resolved = { kind: 'local-namespace', filePath: nextFile };
                }
              }
              break;
            }
            if (specifier.type !== 'ExportSpecifier' || specifier.isTypeOnly) {
              continue;
            }
            const exportedName =
              specifier.exported?.value || specifier.orig.value;
            if (exportedName !== targetExportName) continue;
            const origName = specifier.orig.value;
            if (item.source) {
              const src = item.source.value;
              if (isBridgeProviderFactoryExport(src, origName)) {
                resolved = PROVIDER_FACTORY_VALUE;
              } else if (!isBridgeProviderPackage(src)) {
                const nextFile = resolveNextFile(src);
                if (nextFile) {
                  resolved = classifyModuleExport(nextFile, ctx, origName);
                }
              }
            } else {
              resolved = classifyIdentifier(origName, rootScope);
            }
            if (resolved.kind !== 'unknown') break;
          }
          if (resolved.kind !== 'unknown') break;
        } else if (
          targetExportName !== 'default' &&
          item.type === 'ExportAllDeclaration' &&
          !(item as { typeOnly?: boolean }).typeOnly
        ) {
          const src = item.source.value;
          if (isBridgeProviderFactoryExport(src, targetExportName)) {
            resolved = PROVIDER_FACTORY_VALUE;
            break;
          }
          if (!isBridgeProviderPackage(src)) {
            const nextFile = resolveNextFile(src);
            if (nextFile) {
              const candidate = classifyModuleExport(
                nextFile,
                ctx,
                targetExportName,
              );
              if (candidate.kind !== 'unknown') {
                resolved = candidate;
                break;
              }
            }
          }
        }
      }
    }

    ctx.exportMemo.set(cacheKey, resolved);
    return resolved;
  } finally {
    ctx.inProgress.delete(cacheKey);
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

function detectInstalledReactRange(appDirectory: string): string | undefined {
  try {
    const reactPkgPath = require.resolve('react/package.json', {
      paths: [appDirectory],
    });
    const pkg = JSON.parse(fs.readFileSync(reactPkgPath, 'utf8')) as {
      version?: string;
    };
    const major = pkg.version?.split('.')[0];
    if (major && /^\d+$/.test(major)) {
      return `^${major}.0.0`;
    }
  } catch {
    // Ignore when react cannot be resolved from appDirectory.
  }
  return undefined;
}

function isExcludedRscSharedKey(
  pkg: string,
  isServerOrWorker = false,
): boolean {
  if (
    pkg === 'react-server-dom-rspack' ||
    pkg.startsWith('react-server-dom-rspack/') ||
    pkg === 'react/jsx-runtime' ||
    pkg === 'react/jsx-dev-runtime'
  ) {
    return true;
  }
  // On RSC server/worker builds, Layers.rsc (`react-server` condition) and
  // Layers.ssr (`default` condition) MUST load separate React builds. Sharing
  // `react`/`react-dom` in server MF shareScope collapses the two layers into
  // one non-react-server React instance and breaks RSC rendering.
  if (
    isServerOrWorker &&
    (pkg === 'react' ||
      pkg.startsWith('react/') ||
      pkg === 'react-dom' ||
      pkg.startsWith('react-dom/'))
  ) {
    return true;
  }
  return false;
}

/**
 * Enforce RSC Module Federation dependency boundaries:
 * 1. Exclude `react-server-dom-rspack` (and subpaths) from MF `shared` so the
 *    client flight decoder stays bound to the Producer container's `__webpack_require__.p`
 *    and `__webpack_chunk_load__`.
 * 2. On server/worker RSC compilations, exclude `react`/`react-dom` from MF `shared`
 *    so `Layers.rsc` (`react-server` condition) stays isolated from `Layers.ssr`.
 * 3. Keep `react` and `react-dom` paired in `shared` on client containers so compatible
 *    Hosts share a single React instance while incompatible Hosts cleanly fall back to
 *    the Producer's own React inside the isolated Bridge sub-root.
 */
export function sanitizeRscSharedConfig(
  shared: moduleFederationPlugin.Shared | undefined,
  options: {
    appDirectory: string;
    ensureReactPair?: boolean;
    isServerOrWorker?: boolean;
  },
): moduleFederationPlugin.Shared | undefined {
  const reactRange = detectInstalledReactRange(options.appDirectory);
  const isServerOrWorker = Boolean(options.isServerOrWorker);

  if (Array.isArray(shared)) {
    const filtered: Array<string | Record<string, any>> = [];
    for (const item of shared) {
      if (typeof item === 'string') {
        if (!isExcludedRscSharedKey(item, isServerOrWorker))
          filtered.push(item);
      } else if (item && typeof item === 'object') {
        const nextObj: Record<string, any> = {};
        for (const [k, v] of Object.entries(item)) {
          if (!isExcludedRscSharedKey(k, isServerOrWorker)) nextObj[k] = v;
        }
        if (Object.keys(nextObj).length) filtered.push(nextObj);
      }
    }
    if (!options.ensureReactPair || isServerOrWorker) {
      return isServerOrWorker
        ? (filtered as moduleFederationPlugin.Shared)
        : resolveSharedRequiredVersions(
            filtered as moduleFederationPlugin.Shared,
            options.appDirectory,
          );
    }
    const merged: Record<string, any> = {};
    for (const item of filtered) {
      if (typeof item === 'string') {
        merged[item] = {};
      } else {
        Object.assign(merged, item);
      }
    }
    return resolveSharedRequiredVersions(
      ensurePairedReactShared(merged, reactRange),
      options.appDirectory,
    );
  }

  const next: Record<string, any> = {};
  if (shared && typeof shared === 'object') {
    for (const [pkg, cfg] of Object.entries(shared)) {
      if (isExcludedRscSharedKey(pkg, isServerOrWorker)) continue;
      next[pkg] = cfg;
    }
  }

  if (!options.ensureReactPair || isServerOrWorker) {
    if (!shared) return undefined;
    return isServerOrWorker
      ? next
      : resolveSharedRequiredVersions(next, options.appDirectory);
  }

  return resolveSharedRequiredVersions(
    ensurePairedReactShared(next, reactRange),
    options.appDirectory,
  );
}

const PAIRED_REACT_POLICY_KEYS = [
  'singleton',
  'strictVersion',
  'eager',
  'shareScope',
  'requiredVersion',
  'issuerLayer',
  'layer',
  'allowNodeModulesSuffixMatch',
  'treeShaking',
] as const;

function clonePairedReactPolicy(
  source: unknown,
  reactRange?: string,
): Record<string, any> | string | boolean {
  const fallback = {
    singleton: false,
    ...(reactRange ? { requiredVersion: reactRange } : {}),
  };
  if (typeof source === 'boolean') return source;
  if (typeof source === 'string') {
    return isRequiredVersion(source) ? source : fallback;
  }
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    const cfg = source as Record<string, any>;
    const paired: Record<string, any> = {};
    for (const key of PAIRED_REACT_POLICY_KEYS) {
      if (cfg[key] !== undefined) {
        paired[key] = cfg[key];
      }
    }
    if (paired.requiredVersion === undefined && reactRange) {
      paired.requiredVersion = reactRange;
    }
    return paired;
  }
  return fallback;
}

function ensurePairedReactShared(
  shared: Record<string, any>,
  reactRange?: string,
): Record<string, any> {
  const defaultEntry = {
    singleton: false,
    ...(reactRange ? { requiredVersion: reactRange } : {}),
  };
  const hasReact = Object.prototype.hasOwnProperty.call(shared, 'react');
  const hasReactDom = Object.prototype.hasOwnProperty.call(shared, 'react-dom');

  if (!hasReact && !hasReactDom) {
    shared.react = { ...defaultEntry };
    shared['react-dom'] = { ...defaultEntry };
  } else if (hasReact && !hasReactDom) {
    shared['react-dom'] = clonePairedReactPolicy(shared.react, reactRange);
  } else if (!hasReact && hasReactDom) {
    shared.react = clonePairedReactPolicy(shared['react-dom'], reactRange);
  }
  return shared;
}

export interface PrepareRscServiceExposesOptions {
  exposes: moduleFederationPlugin.Exposes | undefined;
  appDirectory: string;
  internalDirectory?: string;
  /** MF container name (`csrConfig.name`) used to prefer container-scoped entry CSS files. */
  containerName?: string;
  /** Whether serviceProvider or Edge Worker SSR is enabled (auto-opts RSC exposes in unless `isService: false`). */
  defaultIsService: boolean;
  /** Build-time Producer absolute asset prefix (optional fallback when runtime prefix is absent). */
  buildAssetPrefix?: string;
}

export interface PreparedRscServiceExposes {
  rscExposeKeys: string[];
  csrExposes: Record<string, RawExposeValue>;
  ssrExposes: Record<string, RawExposeValue>;
  /** Static `Layers.ssr` anchor file referencing every generated server expose wrapper so Node MF container entries populate Rspack's React Client Manifest. */
  serverAnchorPath: string;
  /** Re-ensure generated wrapper files exist on disk (e.g. after app-tools empties internalDirectory). */
  ensureFiles: () => void;
}

/**
 * Generate compile-time dual-sided entries for RSC Service exposes:
 * - Server / Edge Worker (`ssrExposes`): `Layers.ssr` Bridge RSC server wrapper
 *   importing a `'use server-entry'` `Layers.rsc` module so Rspack ServerPlugin
 *   discovers all `"use client"` references and syncs them to ClientPlugin.
 * - Client (`csrExposes`): lightweight zero-server-code RSC Bridge client shell
 *   ensuring 0 bytes of Server Component source enter the browser bundle.
 */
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
  const analysisContext = createProviderAnalysisContext(
    options.appDirectory,
    resolveTsconfigPath,
  );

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
      ? classifyModuleExport(entrySourceFile, analysisContext).kind ===
        'provider'
      : false;
    const shouldWrapAsRscService =
      eligibleForRscService && !alreadyManualBridgeProvider;

    if (!shouldWrapAsRscService) {
      csrExposes[entry.key] = cloneRawExposeValue(entry.rawValue);
      ssrExposes[entry.key] = cloneRawExposeValue(entry.rawValue);
      continue;
    }

    fs.mkdirSync(targetDir, { recursive: true });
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
import { renderRsc } from '@modern-js/render/rsc';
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
import { createFromReadableStream } from 'react-server-dom-rspack/client.edge';
import { createBridgeRscServerComponent as createBridgeComponent } from '@module-federation/bridge-react/rsc-server';
import { renderRscExpose } from ${JSON.stringify(`./mf-rsc-entry-${slug}`)};

declare const __rspack_rsc_manifest__:
  | {
      moduleLoading?: { prefix?: string; crossOrigin?: string | null };
      entryCssFiles?: Record<string, string[]>;
    }
  | undefined;

const ASSET_PREFIX_SYMBOL = Symbol.for('modern-js.mf.rsc.asset-prefix');
const BUILD_ASSET_PREFIX = ${JSON.stringify(buildPrefix)};
const CONTAINER_NAME = ${JSON.stringify(containerName)};

function normalizePrefix(prefix: string): string {
  return prefix.endsWith('/') ? prefix : \`\${prefix}/\`;
}

function resolveAssetPrefix(info: unknown): string | undefined {
  const runtimePrefix =
    info && typeof info === 'object'
      ? (info as Record<symbol, unknown>)[ASSET_PREFIX_SYMBOL]
      : undefined;
  if (typeof runtimePrefix === 'string' && runtimePrefix) {
    return normalizePrefix(runtimePrefix);
  }
  if (BUILD_ASSET_PREFIX) {
    return normalizePrefix(BUILD_ASSET_PREFIX);
  }
  return undefined;
}

function resolveModuleLoading(info: unknown) {
  const manifest =
    typeof __rspack_rsc_manifest__ !== 'undefined'
      ? __rspack_rsc_manifest__
      : undefined;
  const base = manifest?.moduleLoading;
  const prefix = resolveAssetPrefix(info);
  if (!prefix) {
    return base?.prefix ? { ...base, prefix: base.prefix } : undefined;
  }
  return {
    ...(base || {}),
    prefix,
  };
}

function resolveEntryCssFiles(info: unknown): string[] {
  const manifest =
    typeof __rspack_rsc_manifest__ !== 'undefined'
      ? __rspack_rsc_manifest__
      : undefined;
  const entryCss = manifest?.entryCssFiles;
  if (!entryCss) return [];
  const scopedCss =
    CONTAINER_NAME && Array.isArray(entryCss[CONTAINER_NAME])
      ? entryCss[CONTAINER_NAME]
      : undefined;
  const rawFiles =
    scopedCss && scopedCss.length > 0
      ? scopedCss
      : Object.values(entryCss).flat();
  const files = [...new Set(rawFiles)];
  const prefix = resolveAssetPrefix(info);
  if (!prefix) return files;
  return files.map(file =>
    /^[a-z][a-z\\d+.-]*:/i.test(file)
      ? file
      : new URL(file.replace(/^\\/+/, ''), prefix).href,
  );
}

export default createBridgeComponent({
  isService: true,
  renderRscStream(info) {
    return renderRscExpose(info.props, {
      moduleLoading: resolveModuleLoading(info),
      identifierPrefix: info.identifierPrefix,
      signal: info.signal,
    });
  },
  decodeRscStream(stream) {
    return createFromReadableStream(stream);
  },
  async renderHtmlStream(element, info) {
    const abortController = new AbortController();
    const onAbort = () => abortController.abort(info.signal.reason);
    info.signal.addEventListener('abort', onAbort, { once: true });
    if (info.signal.aborted) onAbort();
    const stream = await renderToReadableStream(element, {
      identifierPrefix: info.identifierPrefix,
      nonce: info.nonce,
      signal: abortController.signal,
    });
    return {
      stream,
      abort() {
        info.signal.removeEventListener('abort', onAbort);
        abortController.abort();
      },
    };
  },
  stylesheets: info => resolveEntryCssFiles(info),
});
`;

    const clientWrapperSource = `import type * as React from 'react';
import type * as TargetModule from ${JSON.stringify(resolvedTypeSpec)};
import { createRoot, hydrateRoot } from 'react-dom/client';
// @ts-ignore react-server-dom-rspack does not ship standalone declaration files
import { createFromReadableStream } from 'react-server-dom-rspack/client.browser';
import { createBridgeRscClientComponent as createBridgeComponent } from '@module-federation/bridge-react/rsc-client';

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

/**
 * Ensures the Producer's client MF container runtime emits async chunk loading
 * runtime globals (`__webpack_require__.e`, `__webpack_require__.u`, `__webpack_require__.p`)
 * required by `react-server-dom-rspack/client.browser` even though the generated
 * client RSC shell has no static `import()` calls.
 */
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

/**
 * On RSC server/worker hosts, `react` and `react-dom` are excluded from server MF `shared`
 * so `Layers.rsc` (`react-server`) stays isolated from `Layers.ssr`. Requesting
 * `RuntimeGlobals.initializeSharing` guarantees Rspack still emits `initializeSharingData`
 * so the MF runtime initializes its `remotes` and `runtimePlugins` (e.g. Service App SSR)
 * even when no server shared modules remain and remotes are loaded dynamically via `id`.
 */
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
