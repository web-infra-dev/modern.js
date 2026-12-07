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
  type AssignmentExpression,
  type Expression,
  type FunctionDeclaration,
  type FunctionExpression,
  type MethodProperty,
  type Module,
  type ObjectExpression,
  type Pattern,
  type PropertyName,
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

function extractPropertyKeyName(key: PropertyName): string | undefined {
  if (key.type === 'Identifier' || key.type === 'StringLiteral') {
    return key.value;
  }
  if (key.type === 'NumericLiteral') {
    return String(key.value);
  }
  if (key.type === 'BigIntLiteral') {
    return String(key.value);
  }
  if (key.type === 'Computed') {
    return extractStaticPropertyName(key);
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
  | ArrowFunctionExpression
  | MethodProperty;

type ObjectPropertyLookup =
  | { status: 'found'; value: StaticValue }
  | { status: 'absent' }
  | { status: 'maybe' };

type ObjectMutationRecord = {
  prop: string | null;
  rhs?: Expression;
};

/**
 * Symbolically classify a module export (`provider`, `factory`, namespace, or
 * `unknown`) via AST analysis without executing user code. Handles re-exported
 * or locally wrapped Provider factories, right-to-left object literal property
 * and spread precedence, property mutations, and sequential CommonJS
 * `module.exports` / `exports` alias semantics while keeping `import type`,
 * comments, and string literals inert.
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
      { objectExpr: Expression; propName: string; fallbackExpr?: Expression }
    >();
    const functions = new Map<string, FunctionDeclaration>();
    const exportedNames = new Set<string>();
    const topLevelBoundNames = new Set<string>();
    const objectMutations = new Map<string, ObjectMutationRecord[]>();
    const moduleDir = path.dirname(filePath);

    const recordObjectMutation = (
      targetMap: Map<string, ObjectMutationRecord[]>,
      identName: string,
      record: ObjectMutationRecord,
    ) => {
      const list = targetMap.get(identName);
      if (list) {
        list.push(record);
      } else {
        targetMap.set(identName, [record]);
      }
    };

    for (const item of parsedModule.body) {
      if (item.type === 'ImportDeclaration' && !item.typeOnly) {
        const from = item.source.value;
        for (const specifier of item.specifiers) {
          if (specifier.type === 'ImportSpecifier') {
            if (specifier.isTypeOnly) continue;
            topLevelBoundNames.add(specifier.local.value);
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
            topLevelBoundNames.add(specifier.local.value);
            if (isBridgeProviderPackage(from)) {
              directBindings.set(specifier.local.value, {
                kind: 'bridge-namespace',
                moduleSource: from,
              });
            } else {
              namespaceImports.set(specifier.local.value, from);
            }
          } else if (specifier.type === 'ImportDefaultSpecifier') {
            topLevelBoundNames.add(specifier.local.value);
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
        topLevelBoundNames.add(item.identifier.value);
        functions.set(item.identifier.value, item);
        continue;
      }
      if (item.type === 'ClassDeclaration' && !item.declare) {
        topLevelBoundNames.add(item.identifier.value);
        continue;
      }
      if (item.type === 'ExportDeclaration') {
        if (
          item.declaration.type === 'FunctionDeclaration' &&
          !item.declaration.declare
        ) {
          topLevelBoundNames.add(item.declaration.identifier.value);
          functions.set(item.declaration.identifier.value, item.declaration);
          exportedNames.add(item.declaration.identifier.value);
          continue;
        }
        if (
          item.declaration.type === 'ClassDeclaration' &&
          !item.declaration.declare
        ) {
          topLevelBoundNames.add(item.declaration.identifier.value);
          continue;
        }
      }

      const varDecl =
        item.type === 'VariableDeclaration'
          ? item
          : item.type === 'ExportDeclaration' &&
              item.declaration.type === 'VariableDeclaration'
            ? item.declaration
            : undefined;
      const isExportedVar = item.type === 'ExportDeclaration';
      if (varDecl && !varDecl.declare) {
        for (const declarator of varDecl.declarations) {
          collectPatternBindings(declarator.id, topLevelBoundNames);
          if (varDecl.kind !== 'const' || !declarator.init) continue;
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
                  fallbackExpr: prop.value ?? undefined,
                });
                if (isExportedVar) {
                  exportedNames.add(prop.key.value);
                }
              } else if (prop.type === 'KeyValuePatternProperty') {
                const propKey = extractPropertyKeyName(prop.key);
                if (!propKey) continue;
                if (prop.value.type === 'Identifier') {
                  destructuredConsts.set(prop.value.value, {
                    objectExpr: declarator.init,
                    propName: propKey,
                  });
                  if (isExportedVar) {
                    exportedNames.add(prop.value.value);
                  }
                } else if (
                  prop.value.type === 'AssignmentPattern' &&
                  prop.value.left.type === 'Identifier'
                ) {
                  destructuredConsts.set(prop.value.left.value, {
                    objectExpr: declarator.init,
                    propName: propKey,
                    fallbackExpr: prop.value.right,
                  });
                  if (isExportedVar) {
                    exportedNames.add(prop.value.left.value);
                  }
                }
              }
            }
          }
        }
      }
    }

    const scanExprForObjectMutations = (
      expression: Expression,
      targetMap: Map<string, ObjectMutationRecord[]>,
    ): void => {
      const unwrapped = unwrapExpression(expression);
      if (unwrapped.type === 'AssignmentExpression') {
        scanExprForObjectMutations(unwrapped.right, targetMap);
        if (
          unwrapped.left.type === 'MemberExpression' &&
          unwrapped.left.object.type === 'Identifier'
        ) {
          const prop = extractStaticPropertyName(unwrapped.left.property);
          recordObjectMutation(targetMap, unwrapped.left.object.value, {
            prop: prop ?? null,
            rhs: unwrapped.operator === '=' && prop ? unwrapped.right : undefined,
          });
        }
      } else if (
        unwrapped.type === 'UnaryExpression' &&
        unwrapped.operator === 'delete' &&
        unwrapped.argument.type === 'MemberExpression' &&
        unwrapped.argument.object.type === 'Identifier'
      ) {
        const prop = extractStaticPropertyName(unwrapped.argument.property);
        recordObjectMutation(targetMap, unwrapped.argument.object.value, {
          prop: prop ?? null,
        });
      } else if (
        unwrapped.type === 'CallExpression' &&
        unwrapped.callee.type === 'MemberExpression' &&
        unwrapped.callee.object.type === 'Identifier' &&
        unwrapped.callee.object.value === 'Object'
      ) {
        const method = extractStaticPropertyName(unwrapped.callee.property);
        if (
          (method === 'assign' ||
            method === 'defineProperty' ||
            method === 'defineProperties') &&
          unwrapped.arguments.length > 0 &&
          !unwrapped.arguments[0].spread
        ) {
          const targetArg = unwrapExpression(unwrapped.arguments[0].expression);
          if (targetArg.type === 'Identifier') {
            recordObjectMutation(targetMap, targetArg.value, { prop: null });
          }
        }
      } else if (unwrapped.type === 'SequenceExpression') {
        for (const sub of unwrapped.expressions) {
          scanExprForObjectMutations(sub, targetMap);
        }
      }
    };

    for (const item of parsedModule.body) {
      if (item.type === 'ExpressionStatement') {
        scanExprForObjectMutations(item.expression, objectMutations);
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
      localMutations?: Map<string, ObjectMutationRecord[]>;
      shadowed?: Set<string>;
      seenIds: Set<string>;
      fnDepth: number;
    }

    const getMutationsForBinding = (
      name: string,
      scope: EvalScope,
    ): ObjectMutationRecord[] | undefined => {
      if (scope.localConsts?.has(name)) {
        return scope.localMutations?.get(name);
      }
      return objectMutations.get(name);
    };

    const resolveUnmutatedObjectExpr = (
      expression: Expression,
      scope: EvalScope,
      seen = new Set<string>(),
    ): { objExpr: ObjectExpression; objScope: EvalScope } | undefined => {
      const unwrapped = unwrapExpression(expression);
      if (unwrapped.type === 'ObjectExpression') {
        return { objExpr: unwrapped, objScope: scope };
      }
      if (unwrapped.type !== 'Identifier' || seen.has(unwrapped.value)) {
        return undefined;
      }
      const name = unwrapped.value;
      if (scope.localConsts?.has(name)) {
        const muts = scope.localMutations?.get(name);
        if (muts && muts.length > 0) return undefined;
        const nextSeen = new Set(seen);
        nextSeen.add(name);
        return resolveUnmutatedObjectExpr(
          scope.localConsts.get(name)!,
          scope,
          nextSeen,
        );
      }
      if (scope.shadowed?.has(name)) {
        return undefined;
      }
      if (constants.has(name)) {
        const muts = objectMutations.get(name);
        if (muts && muts.length > 0) return undefined;
        const nextSeen = new Set(seen);
        nextSeen.add(name);
        return resolveUnmutatedObjectExpr(
          constants.get(name)!,
          { seenIds: scope.seenIds, fnDepth: scope.fnDepth },
          nextSeen,
        );
      }
      return undefined;
    };

    const wrapReturnAsFactory = (retVal: StaticValue): StaticValue => {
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
    };

    const classifyFunction = (
      fn: FunctionLikeNode,
      parentScope: EvalScope,
    ): StaticValue => {
      if (fn.async || fn.generator || !fn.body || parentScope.fnDepth >= 4) {
        return UNKNOWN_VALUE;
      }
      const baseShadowed = new Set<string>(parentScope.shadowed);
      if (fn.type === 'ArrowFunctionExpression') {
        for (const pat of fn.params) collectPatternBindings(pat, baseShadowed);
      } else {
        for (const param of fn.params) {
          if (param.type === 'Parameter') {
            collectPatternBindings(param.pat, baseShadowed);
          }
        }
      }

      if (!('stmts' in fn.body)) {
        const retVal = classifyExpr(fn.body, {
          localConsts: parentScope.localConsts,
          localMutations: parentScope.localMutations,
          shadowed: baseShadowed,
          seenIds: new Set(parentScope.seenIds),
          fnDepth: parentScope.fnDepth + 1,
        });
        return wrapReturnAsFactory(retVal);
      }

      const returnValues: StaticValue[] = [];
      let invalidReturn = false;

      const evalBlock = (stmts: Statement[], outerScope: EvalScope): boolean => {
        const localConsts = new Map<string, Expression>(outerScope.localConsts);
        const localMutations = new Map<string, ObjectMutationRecord[]>();
        if (outerScope.localMutations) {
          for (const [k, v] of outerScope.localMutations) {
            localMutations.set(k, [...v]);
          }
        }
        const shadowed = new Set<string>(outerScope.shadowed);
        for (const stmt of stmts) {
          if (stmt.type === 'FunctionDeclaration') {
            shadowed.add(stmt.identifier.value);
            localConsts.delete(stmt.identifier.value);
          } else if (stmt.type === 'ClassDeclaration') {
            shadowed.add(stmt.identifier.value);
            localConsts.delete(stmt.identifier.value);
          }
        }

        const blockScope: EvalScope = {
          localConsts,
          localMutations,
          shadowed,
          seenIds: new Set(outerScope.seenIds),
          fnDepth: outerScope.fnDepth,
        };

        for (const stmt of stmts) {
          if (
            stmt.type === 'FunctionDeclaration' ||
            stmt.type === 'ClassDeclaration'
          ) {
            continue;
          }
          if (stmt.type === 'VariableDeclaration' && !stmt.declare) {
            for (const decl of stmt.declarations) {
              if (
                stmt.kind === 'const' &&
                decl.id.type === 'Identifier' &&
                decl.init
              ) {
                localConsts.set(decl.id.value, decl.init);
                localMutations.delete(decl.id.value);
                shadowed.delete(decl.id.value);
              } else {
                collectPatternBindings(decl.id, shadowed);
                if (decl.id.type === 'Identifier') {
                  localConsts.delete(decl.id.value);
                }
              }
            }
            continue;
          }
          if (stmt.type === 'ExpressionStatement') {
            scanExprForObjectMutations(stmt.expression, localMutations);
            continue;
          }
          if (stmt.type === 'ReturnStatement') {
            if (!stmt.argument) {
              invalidReturn = true;
            } else {
              const val = classifyExpr(stmt.argument, blockScope);
              if (val.kind !== 'provider' && val.kind !== 'factory') {
                invalidReturn = true;
              } else {
                returnValues.push(val);
              }
            }
            return true;
          }
          if (stmt.type === 'ThrowStatement') {
            return true;
          }
          if (stmt.type === 'BlockStatement') {
            if (evalBlock(stmt.stmts, blockScope)) return true;
            continue;
          }
          if (stmt.type === 'IfStatement') {
            const consReturns = evalBlock([stmt.consequent], blockScope);
            const altReturns = stmt.alternate
              ? evalBlock([stmt.alternate], blockScope)
              : false;
            if (consReturns && altReturns) return true;
            continue;
          }
          if (stmt.type === 'LabeledStatement') {
            if (evalBlock([stmt.body], blockScope)) return true;
            continue;
          }
          // Conservative on loops/switches/try with potential fallthrough or shadowed returns:
          if (
            stmt.type === 'SwitchStatement' ||
            stmt.type === 'TryStatement' ||
            stmt.type === 'ForStatement' ||
            stmt.type === 'ForInStatement' ||
            stmt.type === 'ForOfStatement' ||
            stmt.type === 'WhileStatement' ||
            stmt.type === 'DoWhileStatement'
          ) {
            invalidReturn = true;
            return false;
          }
        }
        return false;
      };

      const definitelyReturns = evalBlock(fn.body.stmts, {
        localConsts: parentScope.localConsts,
        localMutations: parentScope.localMutations,
        shadowed: baseShadowed,
        seenIds: new Set(parentScope.seenIds),
        fnDepth: parentScope.fnDepth + 1,
      });

      if (!definitelyReturns || invalidReturn || returnValues.length === 0) {
        return UNKNOWN_VALUE;
      }
      const first = returnValues[0];
      for (let i = 1; i < returnValues.length; i++) {
        if (!sameStaticValue(first, returnValues[i])) {
          return UNKNOWN_VALUE;
        }
      }
      return wrapReturnAsFactory(first);
    };

    const lookupObjectProperty = (
      objExpr: ObjectExpression,
      propName: string,
      scope: EvalScope,
    ): ObjectPropertyLookup => {
      // Iterate right-to-left because later properties and spreads overwrite earlier ones.
      for (let i = objExpr.properties.length - 1; i >= 0; i--) {
        const prop = objExpr.properties[i];
        if (prop.type === 'Identifier') {
          if (prop.value === propName) {
            return {
              status: 'found',
              value: classifyIdentifier(prop.value, scope),
            };
          }
          continue;
        }
        if (prop.type === 'KeyValueProperty') {
          const key = extractPropertyKeyName(prop.key);
          if (key === undefined) {
            return { status: 'maybe' };
          }
          if (key === propName) {
            return { status: 'found', value: classifyExpr(prop.value, scope) };
          }
          continue;
        }
        if (prop.type === 'MethodProperty') {
          const key = extractPropertyKeyName(prop.key);
          if (key === undefined) {
            return { status: 'maybe' };
          }
          if (key === propName) {
            return { status: 'found', value: classifyFunction(prop, scope) };
          }
          continue;
        }
        if (prop.type === 'SpreadElement') {
          const staticSpread = resolveUnmutatedObjectExpr(
            prop.arguments,
            scope,
          );
          if (staticSpread) {
            const sub = lookupObjectProperty(
              staticSpread.objExpr,
              propName,
              staticSpread.objScope,
            );
            if (sub.status === 'absent') {
              continue;
            }
            return sub;
          }
          const spreadVal = classifyExpr(prop.arguments, scope);
          if (
            spreadVal.kind === 'bridge-namespace' &&
            isBridgeProviderFactoryExport(spreadVal.moduleSource, propName)
          ) {
            return { status: 'found', value: PROVIDER_FACTORY_VALUE };
          }
          return { status: 'maybe' };
        }
        // GetterProperty / SetterProperty / AssignmentProperty:
        const otherKey =
          'key' in prop ? extractPropertyKeyName(prop.key) : undefined;
        if (otherKey === undefined || otherKey === propName) {
          return { status: 'maybe' };
        }
      }
      return { status: 'absent' };
    };

    const classifyObjectProperty = (
      objExpr: ObjectExpression,
      propName: string,
      scope: EvalScope,
    ): StaticValue => {
      const result = lookupObjectProperty(objExpr, propName, scope);
      return result.status === 'found' ? result.value : UNKNOWN_VALUE;
    };

    const applyRecordedMutations = (
      initial: StaticValue,
      mutations: ObjectMutationRecord[] | undefined,
      propName: string,
      scope: EvalScope,
    ): StaticValue => {
      if (!mutations || mutations.length === 0) return initial;
      let current = initial;
      for (const mut of mutations) {
        if (mut.prop === null) {
          return UNKNOWN_VALUE;
        }
        if (mut.prop === propName) {
          current = mut.rhs ? classifyExpr(mut.rhs, scope) : UNKNOWN_VALUE;
        }
      }
      return current;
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
      if (unwrappedObj.type === 'Identifier') {
        const identName = unwrappedObj.value;
        if (scope.localConsts?.has(identName)) {
          const unwrappedInit = unwrapExpression(
            scope.localConsts.get(identName)!,
          );
          if (unwrappedInit.type === 'ObjectExpression') {
            return applyRecordedMutations(
              classifyObjectProperty(unwrappedInit, propName, scope),
              getMutationsForBinding(identName, scope),
              propName,
              scope,
            );
          }
          return UNKNOWN_VALUE;
        }
        if (!scope.shadowed?.has(identName) && constants.has(identName)) {
          const unwrappedInit = unwrapExpression(constants.get(identName)!);
          if (unwrappedInit.type === 'ObjectExpression') {
            return applyRecordedMutations(
              classifyObjectProperty(unwrappedInit, propName, scope),
              getMutationsForBinding(identName, scope),
              propName,
              scope,
            );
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
        const propVal = classifyMember(
          entry.objectExpr,
          entry.propName,
          nextScope,
        );
        if (!entry.fallbackExpr) {
          return propVal;
        }
        const fallbackVal = classifyExpr(entry.fallbackExpr, nextScope);
        return sameStaticValue(propVal, fallbackVal) ? propVal : UNKNOWN_VALUE;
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
      if (unwrapped.type === 'SequenceExpression') {
        if (unwrapped.expressions.length === 0) return UNKNOWN_VALUE;
        return classifyExpr(
          unwrapped.expressions[unwrapped.expressions.length - 1],
          scope,
        );
      }
      if (unwrapped.type === 'ConditionalExpression') {
        const consVal = classifyExpr(unwrapped.consequent, scope);
        if (consVal.kind === 'unknown') return UNKNOWN_VALUE;
        const altVal = classifyExpr(unwrapped.alternate, scope);
        return sameStaticValue(consVal, altVal) ? consVal : UNKNOWN_VALUE;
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
    let hasEsmTargetExport = false;

    if (targetExportName === 'default') {
      for (const item of parsedModule.body) {
        if (item.type === 'ExportDefaultExpression') {
          hasEsmTargetExport = true;
          resolved = classifyExpr(item.expression, rootScope);
          break;
        }
        if (item.type === 'ExportDefaultDeclaration') {
          hasEsmTargetExport = true;
          if (item.decl.type === 'FunctionExpression') {
            resolved = classifyFunction(item.decl, rootScope);
          }
          break;
        }
      }
    } else if (exportedNames.has(targetExportName)) {
      hasEsmTargetExport = true;
      resolved = classifyIdentifier(targetExportName, rootScope);
    }

    if (!hasEsmTargetExport) {
      for (const item of parsedModule.body) {
        if (item.type === 'ExportNamedDeclaration' && !item.typeOnly) {
          for (const specifier of item.specifiers) {
            if (
              specifier.type === 'ExportNamespaceSpecifier' &&
              specifier.name.value === targetExportName &&
              item.source
            ) {
              hasEsmTargetExport = true;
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
            hasEsmTargetExport = true;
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
            break;
          }
          if (hasEsmTargetExport) break;
        } else if (
          targetExportName !== 'default' &&
          item.type === 'ExportAllDeclaration' &&
          !(item as { typeOnly?: boolean }).typeOnly
        ) {
          const src = item.source.value;
          if (isBridgeProviderFactoryExport(src, targetExportName)) {
            hasEsmTargetExport = true;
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
                hasEsmTargetExport = true;
                resolved = candidate;
                break;
              }
            }
          }
        }
      }
    }

    if (!hasEsmTargetExport) {
      // Sequential CommonJS evaluation tracking `module.exports` and `exports` aliasing.
      const moduleShadowed = topLevelBoundNames.has('module');
      const exportsShadowed = topLevelBoundNames.has('exports');
      let exportsAliasesModuleExports = !moduleShadowed && !exportsShadowed;
      let cjsWholeExpr: Expression | undefined;
      const cjsProps = new Map<string, StaticValue>();
      let cjsDynamicOverwrite = false;

      const isModuleExportsNode = (node: Expression): boolean =>
        !moduleShadowed &&
        node.type === 'MemberExpression' &&
        node.object.type === 'Identifier' &&
        node.object.value === 'module' &&
        extractStaticPropertyName(node.property) === 'exports';

      const isActiveExportsTarget = (node: Expression): boolean =>
        isModuleExportsNode(node) ||
        (exportsAliasesModuleExports &&
          node.type === 'Identifier' &&
          node.value === 'exports');

      const applyCjsAssignment = (
        assign: AssignmentExpression,
      ): { rhsExpr: Expression; aliasesModuleExports: boolean } => {
        const unwrappedRight = unwrapExpression(assign.right);
        const nested =
          unwrappedRight.type === 'AssignmentExpression'
            ? applyCjsAssignment(unwrappedRight)
            : {
                rhsExpr: unwrappedRight,
                aliasesModuleExports: isModuleExportsNode(unwrappedRight),
              };
        const valueExpr = nested.rhsExpr;
        const lhs = assign.left;

        if (lhs.type === 'Identifier' && lhs.value === 'exports' && !exportsShadowed) {
          exportsAliasesModuleExports =
            assign.operator === '=' && nested.aliasesModuleExports;
          return {
            rhsExpr: valueExpr,
            aliasesModuleExports: exportsAliasesModuleExports,
          };
        }

        if (lhs.type === 'MemberExpression') {
          const lhsObj = unwrapExpression(lhs.object);
          const prop = extractStaticPropertyName(lhs.property);
          if (
            !moduleShadowed &&
            lhsObj.type === 'Identifier' &&
            lhsObj.value === 'module' &&
            prop === 'exports'
          ) {
            cjsProps.clear();
            cjsDynamicOverwrite = false;
            cjsWholeExpr = assign.operator === '=' ? valueExpr : undefined;
            const chainedWithExports =
              !exportsShadowed &&
              unwrappedRight.type === 'AssignmentExpression' &&
              unwrappedRight.operator === '=' &&
              unwrappedRight.left.type === 'Identifier' &&
              unwrappedRight.left.value === 'exports';
            exportsAliasesModuleExports = chainedWithExports;
            return {
              rhsExpr: valueExpr,
              aliasesModuleExports: !moduleShadowed,
            };
          }

          if (isActiveExportsTarget(lhsObj)) {
            if (!prop) {
              cjsProps.clear();
              cjsDynamicOverwrite = true;
            } else if (assign.operator === '=') {
              cjsProps.set(prop, classifyExpr(valueExpr, rootScope));
            } else {
              cjsProps.set(prop, UNKNOWN_VALUE);
            }
          }
        }

        return { rhsExpr: valueExpr, aliasesModuleExports: false };
      };

      const applyCjsExpression = (expression: Expression): void => {
        const expr = unwrapExpression(expression);
        if (expr.type === 'AssignmentExpression') {
          applyCjsAssignment(expr);
          return;
        }
        if (expr.type === 'SequenceExpression') {
          for (const sub of expr.expressions) applyCjsExpression(sub);
          return;
        }
        if (
          expr.type === 'UnaryExpression' &&
          expr.operator === 'delete' &&
          expr.argument.type === 'MemberExpression' &&
          isActiveExportsTarget(unwrapExpression(expr.argument.object))
        ) {
          const prop = extractStaticPropertyName(expr.argument.property);
          if (!prop) {
            cjsProps.clear();
            cjsDynamicOverwrite = true;
          } else {
            cjsProps.delete(prop);
          }
          return;
        }
        if (
          expr.type === 'CallExpression' &&
          expr.callee.type === 'MemberExpression' &&
          expr.callee.object.type === 'Identifier' &&
          expr.callee.object.value === 'Object'
        ) {
          const method = extractStaticPropertyName(expr.callee.property);
          if (
            method === 'defineProperty' &&
            expr.arguments.length >= 3 &&
            !expr.arguments[0].spread &&
            !expr.arguments[1].spread &&
            !expr.arguments[2].spread &&
            isActiveExportsTarget(unwrapExpression(expr.arguments[0].expression))
          ) {
            const keyArg = unwrapExpression(expr.arguments[1].expression);
            const key =
              keyArg.type === 'StringLiteral'
                ? keyArg.value
                : keyArg.type === 'TemplateLiteral' &&
                    keyArg.expressions.length === 0 &&
                    keyArg.quasis.length === 1
                  ? (keyArg.quasis[0].cooked ?? keyArg.quasis[0].raw)
                  : undefined;
            const descArg = unwrapExpression(expr.arguments[2].expression);
            if (!key) {
              cjsProps.clear();
              cjsDynamicOverwrite = true;
            } else if (descArg.type === 'ObjectExpression') {
              const valLookup = lookupObjectProperty(descArg, 'value', rootScope);
              const getLookup = lookupObjectProperty(descArg, 'get', rootScope);
              if (valLookup.status === 'found') {
                cjsProps.set(key, valLookup.value);
              } else if (
                getLookup.status === 'found' &&
                getLookup.value.kind === 'factory'
              ) {
                cjsProps.set(key, getLookup.value.returns);
              } else {
                cjsProps.set(key, UNKNOWN_VALUE);
              }
            } else {
              cjsProps.set(key, UNKNOWN_VALUE);
            }
          } else if (
            (method === 'assign' || method === 'defineProperties') &&
            expr.arguments.length >= 1 &&
            !expr.arguments[0].spread &&
            isActiveExportsTarget(unwrapExpression(expr.arguments[0].expression))
          ) {
            cjsProps.clear();
            cjsDynamicOverwrite = true;
          }
        }
      };

      for (const item of parsedModule.body) {
        if (item.type === 'ExpressionStatement') {
          applyCjsExpression(item.expression);
        }
      }

      if (!cjsDynamicOverwrite) {
        if (cjsProps.has(targetExportName)) {
          resolved = cjsProps.get(targetExportName)!;
        } else if (cjsWholeExpr) {
          const unwrappedWhole = unwrapExpression(cjsWholeExpr);
          if (unwrappedWhole.type === 'ObjectExpression') {
            resolved = classifyObjectProperty(
              unwrappedWhole,
              targetExportName,
              rootScope,
            );
          } else {
            const wholeVal = classifyExpr(unwrappedWhole, rootScope);
            if (targetExportName === 'default') {
              resolved = wholeVal;
            } else if (wholeVal.kind === 'bridge-namespace') {
              resolved = isBridgeProviderFactoryExport(
                wholeVal.moduleSource,
                targetExportName,
              )
                ? PROVIDER_FACTORY_VALUE
                : UNKNOWN_VALUE;
            } else if (wholeVal.kind === 'local-namespace') {
              resolved = classifyModuleExport(
                wholeVal.filePath,
                ctx,
                targetExportName,
              );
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
  /** Framework metaName (defaults to `'modern-js'`), used to resolve `@<metaName>/runtime/rsc/*`. */
  metaName?: string;
  /** MF container name (`csrConfig.name`) used to prefer container-scoped entry CSS files. */
  containerName?: string;
  /** Whether serviceProvider or Edge Worker SSR is enabled (auto-opts RSC exposes in unless `isService: false`). */
  defaultIsService: boolean;
  /** Build-time Producer absolute asset prefix (optional fallback when runtime prefix is absent). */
  buildAssetPrefix?: string;
}

/**
 * Walk `node_modules` directories upward from `startDir` the same way Rspack's
 * `enhanced-resolve` does (ignoring `process.env.NODE_PATH`, which pnpm sets in
 * CLI scripts and would falsely succeed in Node `require.resolve` while failing
 * in Rspack).
 */
function hasPackageInNodeModulesChain(
  startDir: string,
  packageName: string,
): boolean {
  let current = path.resolve(startDir);
  for (;;) {
    if (path.basename(current) !== 'node_modules') {
      const candidate = path.join(current, 'node_modules', packageName);
      if (fs.existsSync(candidate)) {
        return true;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return false;
    }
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
}

/**
 * Resolve runtime imports written into `.modern-js/mf-rsc-*` so strict pnpm
 * isolated layouts work out-of-the-box:
 * - Standard Modern.js RSC apps depend on `@<metaName>/runtime` (not directly on
 *   `@modern-js/render` or `@module-federation/bridge-react`), so `renderRsc`
 *   routes through `@<metaName>/runtime/rsc/server` and Bridge RSC entries fall
 *   back to `@modern-js/plugin-module-federation`'s own declared dependencies.
 * - Standalone Builder setups without `@<metaName>/runtime` fall back to
 *   `@modern-js/plugin-module-federation`'s declared `@modern-js/render` dependency.
 */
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

  const rscDomEdgeSpec =
    hasAppNodeModules && !hasRscDomPkg && hasRuntimePkg
      ? runtimeRscServerSpec
      : 'react-server-dom-rspack/client.edge';

  const rscDomBrowserSpec =
    hasAppNodeModules && !hasRscDomPkg && hasRuntimePkg
      ? runtimeRscClientSpec
      : 'react-server-dom-rspack/client.browser';

  const bridgeRscServerSpec =
    !hasAppNodeModules || hasBridgeReactPkg
      ? '@module-federation/bridge-react/rsc-server'
      : (resolvePackageEsmSubpathFromSelf(
          '@module-federation/bridge-react',
          'dist/rsc-server.mjs',
        ) ?? '@module-federation/bridge-react/rsc-server');

  const bridgeRscClientSpec =
    !hasAppNodeModules || hasBridgeReactPkg
      ? '@module-federation/bridge-react/rsc-client'
      : (resolvePackageEsmSubpathFromSelf(
          '@module-federation/bridge-react',
          'dist/rsc-client.mjs',
        ) ?? '@module-federation/bridge-react/rsc-client');

  return {
    rscRenderSpec,
    rscDomEdgeSpec,
    rscDomBrowserSpec,
    bridgeRscServerSpec,
    bridgeRscClientSpec,
  };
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
