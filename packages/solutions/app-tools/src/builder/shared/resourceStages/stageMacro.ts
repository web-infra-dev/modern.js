import { createHash } from 'crypto';
import path from 'path';
import {
  BUILTIN_STAGES,
  ELEMENT_STAGES,
  type NormalizedBoundaryCheck,
  findClosestMatch,
  matchesPatternList,
} from './config';
import { getElementDeclarationKey } from './elementKey';
import { parseSource } from './parse';

type Node = {
  type?: string;
  span?: { start: number; end: number };
  [key: string]: any;
};

export interface StageMacroDiagnostic {
  level: 'warn' | 'error';
  message: string;
  file: string;
  line: number;
}

export interface StageMacroOptions {
  target: 'server' | 'client';
  appDirectory?: string;
  boundaryCheck?: NormalizedBoundaryCheck;
  /** Configured valid stage names (built-in + custom stages). */
  knownStages?: Iterable<string>;
}

export interface StageMacroTransformResult {
  code: string;
  changed: boolean;
  diagnostics: StageMacroDiagnostic[];
}

export const STAGE_RUNTIME_SOURCES = [
  '@modern-js/runtime/stage',
  '@edenx/runtime/stage',
  '@piajs/kit/stage',
] as const;

const isStageRuntimeSource = (source: string): boolean =>
  (STAGE_RUNTIME_SOURCES as readonly string[]).includes(source) ||
  /\/runtime\/stage$/.test(source) ||
  /\/kit\/stage$/.test(source);

export const STAGE_CHUNK_PREFIX = {
  ssr: 'stage_ssr_',
  viewport: 'stage_vp_',
  never: 'stage_never_',
  clientOnly: 'stage_csr_',
} as const;

export function getStageChunkName(
  relativeFile: string,
  request: string,
  kind: keyof typeof STAGE_CHUNK_PREFIX,
): string {
  const hash = createHash('sha256')
    .update(`${relativeFile.replace(/\\/g, '/')}\0${request}`)
    .digest('hex')
    .slice(0, 8);
  return `${STAGE_CHUNK_PREFIX[kind]}${hash}`;
}

const getLine = (bytes: Buffer, offset: number) => {
  let line = 1;
  for (let i = 0; i < offset && i < bytes.length; i++) {
    if (bytes[i] === 10) line++;
  }
  return line;
};

const getStaticString = (node: Node | undefined): string | undefined => {
  if (!node) return undefined;
  if (node.type === 'StringLiteral') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis.map((q: Node) => q.cooked ?? q.raw).join('');
  }
  return undefined;
};

const getStagePropertyName = (
  property: Node | undefined,
): string | undefined => {
  if (property?.type === 'Identifier') return property.value;
  if (property?.type === 'Computed')
    return getStaticString(property.expression);
  return undefined;
};

const unwrap = (node: Node | undefined): Node | undefined => {
  let current = node;
  while (
    current &&
    (current.type === 'ParenthesisExpression' ||
      current.type === 'TsAsExpression' ||
      current.type === 'TsSatisfiesExpression' ||
      current.type === 'TsNonNullExpression' ||
      current.type === 'TsTypeAssertion' ||
      current.type === 'TsConstAssertion' ||
      current.type === 'AwaitExpression')
  ) {
    current =
      current.type === 'AwaitExpression'
        ? current.argument
        : current.expression;
  }
  return current;
};

interface ParsedLoaderInfo {
  request: string;
  /** Byte offset right after `import(` where `/* webpackChunkName: ... *\/ ` can be injected. */
  importArgStart: number;
  /** Named export extracted from `.then(m => ({ default: m.Foo }))` or `.then(m => m.Foo)`. */
  namedExport?: string;
}

function extractNamedExportFromThen(
  thenCallback: Node | undefined,
): string | undefined {
  const fn = unwrap(thenCallback);
  if (
    !fn ||
    (fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionExpression')
  ) {
    return undefined;
  }
  const param = fn.params?.[0];
  const paramName: string | undefined =
    param?.type === 'Identifier'
      ? param.value
      : param?.pat?.type === 'Identifier'
        ? param.pat.value
        : undefined;
  if (!paramName) return undefined;

  let body: Node | undefined = fn.body;
  if (body?.type === 'BlockStatement' || body?.type === 'FunctionBody') {
    const stmts = body.stmts as Node[];
    if (stmts.length !== 1 || stmts[0].type !== 'ReturnStatement') {
      return undefined;
    }
    body = stmts[0].argument;
  }
  body = unwrap(body);
  if (!body) return undefined;

  const readMemberOnParam = (expr: Node | undefined): string | undefined => {
    const target = unwrap(expr);
    if (
      target?.type === 'MemberExpression' &&
      target.object?.type === 'Identifier' &&
      target.object.value === paramName
    ) {
      if (target.property?.type === 'Identifier') {
        return target.property.value;
      }
      if (target.property?.type === 'Computed') {
        return getStaticString(target.property.expression);
      }
    }
    return undefined;
  };

  // `.then(m => ({ default: m.Named }))`
  if (body.type === 'ObjectExpression') {
    for (const prop of body.properties as Node[]) {
      const key =
        prop.key?.type === 'Identifier'
          ? prop.key.value
          : getStaticString(prop.key);
      if (prop.type === 'KeyValueProperty' && key === 'default') {
        return readMemberOnParam(prop.value);
      }
    }
    return undefined;
  }

  // `.then(m => m.Named)`
  return readMemberOnParam(body);
}

function parseLoaderExpr(
  fnNode: Node | undefined,
  offsetOf: (pos: number) => number,
): ParsedLoaderInfo | undefined {
  const target = unwrap(fnNode);
  if (
    !target ||
    (target.type !== 'ArrowFunctionExpression' &&
      target.type !== 'FunctionExpression')
  ) {
    return undefined;
  }
  let body: Node | undefined = target.body;
  if (body?.type === 'BlockStatement' || body?.type === 'FunctionBody') {
    const stmts = body.stmts as Node[];
    if (stmts.length !== 1 || stmts[0].type !== 'ReturnStatement') {
      return undefined;
    }
    body = stmts[0].argument;
  }

  let current = unwrap(body);
  let namedExport: string | undefined;
  while (
    current?.type === 'CallExpression' &&
    current.callee?.type === 'MemberExpression' &&
    current.callee.property?.type === 'Identifier' &&
    ['then', 'catch', 'finally'].includes(current.callee.property.value)
  ) {
    if (current.callee.property.value === 'then' && namedExport === undefined) {
      namedExport = extractNamedExportFromThen(
        current.arguments?.[0]?.expression,
      );
    }
    current = unwrap(current.callee.object);
  }

  if (current?.type !== 'CallExpression' || current.callee?.type !== 'Import') {
    return undefined;
  }
  const arg = current.arguments?.[0]?.expression;
  const request = getStaticString(arg);
  if (!request || !arg?.span) {
    return undefined;
  }
  return {
    request,
    importArgStart: offsetOf(arg.span.start),
    namedExport,
  };
}

interface ParsedStaticOptions {
  hydrateOn?: string | boolean;
  renderOn?: string | boolean;
  prefetch?: string;
  ssr?: boolean;
  clientCode?: string;
  name?: string;
  as?: string;
  unknownKeys: string[];
  nonStaticKeys: string[];
}

const VALID_OPTION_KEYS = new Set([
  'prefetch',
  'hydrateOn',
  'renderOn',
  'ssr',
  'clientCode',
  'name',
  'timeout',
  'as',
  'fallback',
]);

const STATIC_ONLY_KEYS = new Set([
  'hydrateOn',
  'ssr',
  'clientCode',
  'prefetch',
  'as',
]);

const VALID_HYDRATE_ON = new Set([
  'immediate',
  'idle',
  'viewport',
  'interaction',
  'manual',
  'never',
]);

const VALID_RENDER_ON = new Set(['immediate', 'idle', 'viewport', 'manual']);

const VALID_CLIENT_CODE = new Set(['fallback', 'omit']);

function parseStaticOptions(node: Node | undefined): ParsedStaticOptions {
  const res: ParsedStaticOptions = { unknownKeys: [], nonStaticKeys: [] };
  const obj = unwrap(node);
  if (!obj || obj.type !== 'ObjectExpression') {
    if (obj) {
      res.nonStaticKeys.push('options');
    }
    return res;
  }
  for (const prop of obj.properties as Node[]) {
    if (prop.type === 'SpreadElement') {
      res.nonStaticKeys.push('...spread');
      continue;
    }
    if (prop.type === 'Identifier') {
      const key = prop.value as string;
      if (!VALID_OPTION_KEYS.has(key)) {
        res.unknownKeys.push(key);
      } else if (STATIC_ONLY_KEYS.has(key)) {
        res.nonStaticKeys.push(key);
      }
      continue;
    }
    if (prop.type !== 'KeyValueProperty') continue;
    const key =
      prop.key?.type === 'Identifier'
        ? prop.key.value
        : getStaticString(prop.key);
    if (!key) continue;
    if (!VALID_OPTION_KEYS.has(key)) {
      res.unknownKeys.push(key);
      continue;
    }
    const val = unwrap(prop.value);
    if (val?.type === 'BooleanLiteral') {
      if (key === 'hydrateOn') res.hydrateOn = val.value;
      else if (key === 'renderOn') res.renderOn = val.value;
      else if (key === 'ssr') res.ssr = val.value;
      else if (STATIC_ONLY_KEYS.has(key)) res.nonStaticKeys.push(key);
    } else {
      const str = getStaticString(val);
      if (str !== undefined) {
        if (key === 'hydrateOn') res.hydrateOn = str;
        else if (key === 'renderOn') res.renderOn = str;
        else if (key === 'prefetch') res.prefetch = str;
        else if (key === 'clientCode') res.clientCode = str;
        else if (key === 'name') res.name = str;
        else if (key === 'as') res.as = str;
        else if (key === 'ssr') res.nonStaticKeys.push(key);
      } else if (STATIC_ONLY_KEYS.has(key)) {
        res.nonStaticKeys.push(key);
      }
    }
  }
  return res;
}

const DIRECT_CLIENT_HOOKS = new Set([
  'useState',
  'useEffect',
  'useLayoutEffect',
  'useReducer',
  'useRef',
  'useContext',
  'useSyncExternalStore',
  'useTransition',
  'useOptimistic',
  'useActionState',
  'useFormStatus',
  'useImperativeHandle',
  'useInsertionEffect',
]);

const JSX_EVENT_ATTR = /^on[A-Z]/;

/**
 * Compile-time direct static boundary check for `hydrateOn: 'never'` target
 * component files. Intentionally scoped to direct violations (direct React
 * Hook calls and direct JSX `on*` event attributes); indirect violations via
 * custom Hooks or props.children are covered by the dev-only runtime guard.
 */
export function inspectNeverComponentSource(
  source: string,
  filename: string,
  mode: 'warn' | 'error' = 'warn',
): StageMacroDiagnostic[] {
  const diagnostics: StageMacroDiagnostic[] = [];
  let parsed: ReturnType<typeof parseSource>;
  try {
    parsed = parseSource(source, filename);
  } catch {
    return diagnostics;
  }
  const { program, offsetOf } = parsed;
  const bytes = Buffer.from(source);

  const visit = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const cur = node as Node;

    // Direct React Hook call: `useState(...)` or `React.useState(...)`
    if (cur.type === 'CallExpression') {
      let hookName: string | undefined;
      if (cur.callee?.type === 'Identifier') {
        hookName = cur.callee.value;
      } else if (
        cur.callee?.type === 'MemberExpression' &&
        cur.callee.property?.type === 'Identifier'
      ) {
        hookName = cur.callee.property.value;
      }
      if (hookName && DIRECT_CLIENT_HOOKS.has(hookName)) {
        const line = getLine(bytes, offsetOf(cur.span?.start ?? 0));
        diagnostics.push({
          level: mode,
          file: filename,
          line,
          message: `${filename}:${line}: hydrateOn: "never" component directly calls "${hookName}()". Static zero-hydration components cannot maintain client state or effects.`,
        });
      }
    }

    // Direct JSX event handler attribute: `onClick={...}`
    if (cur.type === 'JSXAttribute' && cur.name?.type === 'Identifier') {
      const attrName = cur.name.value as string;
      if (JSX_EVENT_ATTR.test(attrName)) {
        const line = getLine(bytes, offsetOf(cur.span?.start ?? 0));
        diagnostics.push({
          level: mode,
          file: filename,
          line,
          message: `${filename}:${line}: hydrateOn: "never" component binds JSX event handler "${attrName}". Event handlers will never attach in streaming SSR.`,
        });
      }
    }

    for (const key of Object.keys(cur)) {
      if (key !== 'span') visit(cur[key]);
    }
  };

  visit(program.body);
  return diagnostics;
}

const formatSuggestion = (value: string, valid: Iterable<string>): string => {
  const best = findClosestMatch(value, valid);
  return best ? ` Did you mean "${best}"?` : '';
};

/**
 * Independent SWC macro transformer for `stagedComponent(loader, options)`.
 *
 * Recognizes named imports (including aliases) and `import * as S` namespace
 * imports from `@modern-js/runtime/stage`, `@edenx/runtime/stage`, and
 * `@piajs/kit/stage`.
 *
 * Implements the 4 isomorphic dual-target codegen templates:
 * 1. Standard dynamic deferred (`idle` / `viewport` / `interaction` / `manual` / `immediate`)
 * 2. Client-only (`ssr: false`): server erases import completely; client splits `stage_csr_*`
 * 3. Static safe default (`hydrateOn: 'never'`, `clientCode: 'fallback'`): server sync + client `stage_never_*` fallback chunk
 * 4. Static zero-code strip (`hydrateOn: 'never'`, `clientCode: 'omit'`): server sync + client erases import completely
 */
export function transformStageComponents(
  source: string,
  filename: string,
  options: StageMacroOptions,
): StageMacroTransformResult {
  if (!source.includes('stagedComponent')) {
    return { code: source, changed: false, diagnostics: [] };
  }

  let parsed: ReturnType<typeof parseSource>;
  try {
    parsed = parseSource(source, filename);
  } catch {
    return { code: source, changed: false, diagnostics: [] };
  }

  const { program, offsetOf } = parsed;
  const bytes = Buffer.from(source);
  const relFile = options.appDirectory
    ? path.relative(options.appDirectory, filename)
    : filename;

  /** Local binding of `stagedComponent` -> runtime package specifier. */
  const componentBindings = new Map<string, string>();
  /** Local binding of `import * as NS` from a stage runtime -> runtime package specifier. */
  const namespaceBindings = new Map<string, string>();
  /** Local bindings of `stagedImport` (to catch forbidden nesting). */
  const stagedImportBindings = new Set<string>();

  for (const item of program.body as Node[]) {
    if (item.type !== 'ImportDeclaration' || item.typeOnly) continue;
    const src = item.source?.value as string | undefined;
    if (!src || !isStageRuntimeSource(src)) continue;
    for (const spec of item.specifiers as Node[]) {
      if (spec.isTypeOnly) continue;
      if (spec.type === 'ImportNamespaceSpecifier') {
        namespaceBindings.set(spec.local.value, src);
      } else if (spec.type === 'ImportSpecifier') {
        const imported = spec.imported?.value ?? spec.local?.value;
        if (imported === 'stagedComponent') {
          componentBindings.set(spec.local.value, src);
        } else if (imported === 'stagedImport') {
          stagedImportBindings.add(spec.local.value);
        }
      }
    }
  }

  if (!componentBindings.size && !namespaceBindings.size) {
    return { code: source, changed: false, diagnostics: [] };
  }

  const knownStages = new Set<string>(options.knownStages ?? BUILTIN_STAGES);
  const diagnostics: StageMacroDiagnostic[] = [];
  const checkEnabled = Boolean(options.boundaryCheck?.enabled);
  const checkMode = options.boundaryCheck?.mode ?? 'warn';
  const checkAllowed =
    checkEnabled &&
    matchesPatternList(relFile, options.boundaryCheck?.allowlist ?? []);

  const pushBoundaryDiag = (
    line: number,
    message: string,
    overrideLevel?: 'warn' | 'error',
  ) => {
    if (!checkEnabled || checkAllowed) return;
    diagnostics.push({
      level: overrideLevel ?? checkMode,
      file: relFile,
      line,
      message: `${relFile}:${line}: ${message}`,
    });
  };

  const resolveStagedComponentRuntime = (
    callee: Node | undefined,
  ): string | undefined => {
    if (!callee) return undefined;
    if (callee.type === 'Identifier') {
      return componentBindings.get(callee.value);
    }
    if (
      callee.type === 'MemberExpression' &&
      callee.object?.type === 'Identifier' &&
      callee.property?.type === 'Identifier' &&
      callee.property.value === 'stagedComponent'
    ) {
      return namespaceBindings.get(callee.object.value);
    }
    return undefined;
  };

  const detectNestedStagedImport = (
    expr: Node | undefined,
  ): string | undefined => {
    const target = unwrap(expr);
    if (
      target?.type !== 'CallExpression' ||
      target.callee?.type !== 'MemberExpression'
    ) {
      return undefined;
    }
    const obj = target.callee.object;
    const isStagedImportObj =
      (obj?.type === 'Identifier' && stagedImportBindings.has(obj.value)) ||
      (obj?.type === 'MemberExpression' &&
        obj.object?.type === 'Identifier' &&
        namespaceBindings.has(obj.object.value) &&
        obj.property?.type === 'Identifier' &&
        obj.property.value === 'stagedImport');
    if (!isStagedImportObj) {
      return undefined;
    }
    return getStagePropertyName(target.callee.property) ?? 'idle';
  };

  interface Replacement {
    start: number;
    end: number;
    text: string;
  }

  const replacements: Replacement[] = [];
  const serverImports: string[] = [];
  const helperImportsByPkg = new Map<string, Map<string, string>>();
  let modIndex = 0;

  const ensureHelper = (pkg: string, imported: string, local = imported) => {
    let map = helperImportsByPkg.get(pkg);
    if (!map) {
      map = new Map();
      helperImportsByPkg.set(pkg, map);
    }
    map.set(imported, local);
  };

  const visit = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const cur = node as Node;

    const runtimePkg =
      cur.type === 'CallExpression'
        ? resolveStagedComponentRuntime(cur.callee)
        : undefined;

    if (runtimePkg) {
      const callStart = offsetOf(cur.span!.start);
      const callEnd = offsetOf(cur.span!.end);
      const line = getLine(bytes, callStart);

      const loaderArg = cur.arguments?.[0]?.expression as Node | undefined;
      const optsArg = cur.arguments?.[1]?.expression as Node | undefined;
      const nestedStage = detectNestedStagedImport(loaderArg);
      const staticOpts = parseStaticOptions(optsArg);

      if (nestedStage) {
        pushBoundaryDiag(
          line,
          `stagedComponent() must not wrap stagedImport.${nestedStage}(). Pass prefetch: "${nestedStage}" in stagedComponent options instead.`,
        );
      }

      for (const unknownKey of staticOpts.unknownKeys) {
        pushBoundaryDiag(
          line,
          `Unknown option "${unknownKey}" on stagedComponent().${formatSuggestion(unknownKey, VALID_OPTION_KEYS)}`,
        );
      }

      if (
        typeof staticOpts.hydrateOn === 'string' &&
        !VALID_HYDRATE_ON.has(staticOpts.hydrateOn)
      ) {
        const hint =
          staticOpts.hydrateOn === 'load'
            ? ' Did you mean "immediate"?'
            : formatSuggestion(staticOpts.hydrateOn, VALID_HYDRATE_ON);
        pushBoundaryDiag(
          line,
          `Invalid hydrateOn "${staticOpts.hydrateOn}" on stagedComponent().${hint} Expected one of: immediate, idle, viewport, interaction, manual, never, or boolean.`,
        );
      }

      if (
        typeof staticOpts.renderOn === 'string' &&
        !VALID_RENDER_ON.has(staticOpts.renderOn)
      ) {
        pushBoundaryDiag(
          line,
          `Invalid renderOn "${staticOpts.renderOn}" on stagedComponent().${formatSuggestion(staticOpts.renderOn, VALID_RENDER_ON)} Expected one of: immediate, idle, viewport, manual, or boolean.`,
        );
      }

      if (
        typeof staticOpts.clientCode === 'string' &&
        !VALID_CLIENT_CODE.has(staticOpts.clientCode)
      ) {
        pushBoundaryDiag(
          line,
          `Invalid clientCode "${staticOpts.clientCode}" on stagedComponent().${formatSuggestion(staticOpts.clientCode, VALID_CLIENT_CODE)} Expected "fallback" or "omit".`,
        );
      }

      if (staticOpts.prefetch && !knownStages.has(staticOpts.prefetch)) {
        pushBoundaryDiag(
          line,
          `Unknown prefetch stage "${staticOpts.prefetch}" on stagedComponent().${formatSuggestion(staticOpts.prefetch, knownStages)} Declare custom stages in performance.stagedRendering.stages.`,
        );
      }

      if (staticOpts.nonStaticKeys.length) {
        pushBoundaryDiag(
          line,
          `stagedComponent() requires static literal values for ${staticOpts.nonStaticKeys.join(', ')}. Use <StageBoundary hydrateOn={cond} renderOn={cond}> for runtime dynamic conditions.`,
        );
      }
      if (staticOpts.ssr === false && staticOpts.hydrateOn !== undefined) {
        pushBoundaryDiag(
          line,
          `stagedComponent() sets both ssr: false and hydrateOn. Remove hydrateOn and use renderOn for client-only components.`,
        );
      }
      if (staticOpts.ssr === false && staticOpts.prefetch === 'interaction') {
        pushBoundaryDiag(
          line,
          `stagedComponent() sets prefetch: "interaction" with ssr: false, which has no server-rendered interactive host element. Use stagedImport.interaction() and bind ref={loader.trigger} on the trigger element instead.`,
          'warn',
        );
      }
      if (
        staticOpts.clientCode === 'omit' &&
        staticOpts.hydrateOn !== 'never'
      ) {
        pushBoundaryDiag(
          line,
          `stagedComponent() sets clientCode: "omit" without hydrateOn: "never".`,
        );
      }

      if (nestedStage) {
        return;
      }

      const loaderInfo = parseLoaderExpr(loaderArg, offsetOf);
      if (!loaderInfo) {
        pushBoundaryDiag(
          line,
          `stagedComponent() first argument must be a static function returning import('<path>'). Falling back to runtime behavior.`,
        );
        return;
      }

      const optsSlice = optsArg?.span
        ? bytes
            .subarray(offsetOf(optsArg.span.start), offsetOf(optsArg.span.end))
            .toString('utf-8')
        : '{}';

      const isClientOnly = staticOpts.ssr === false;
      const isNever = !isClientOnly && staticOpts.hydrateOn === 'never';
      const isOmit = isNever && staticOpts.clientCode === 'omit';
      const chunkKind: keyof typeof STAGE_CHUNK_PREFIX = isClientOnly
        ? 'clientOnly'
        : isNever
          ? 'never'
          : staticOpts.hydrateOn === 'viewport'
            ? 'viewport'
            : 'ssr';
      const chunkName = getStageChunkName(
        relFile,
        loaderInfo.request,
        chunkKind,
      );

      if (options.target === 'server') {
        if (isClientOnly) {
          // Template 2 (Server): zero server import of browser-only component
          ensureHelper(runtimePkg, '__stageNoSSRServerComponent');
          replacements.push({
            start: callStart,
            end: callEnd,
            text: `__stageNoSSRServerComponent(${optsSlice})`,
          });
        } else {
          // Templates 1, 3, 4 (Server): sync import + isomorphic <StageBoundary><Suspense> wrapper
          ensureHelper(runtimePkg, '__stageServerComponent');
          const modVar = `__modernStageMod_${modIndex++}`;
          serverImports.push(
            `import * as ${modVar} from ${JSON.stringify(loaderInfo.request)};`,
          );
          const compExpr = loaderInfo.namedExport
            ? `${modVar}[${JSON.stringify(loaderInfo.namedExport)}]`
            : `(${modVar}.default ?? ${modVar})`;
          replacements.push({
            start: callStart,
            end: callEnd,
            text: `__stageServerComponent(${compExpr}, ${optsSlice})`,
          });
        }
      } else {
        // Client Target
        if (isOmit) {
          // Template 4 (Client): zero client JS — component import completely erased
          ensureHelper(runtimePkg, '__stageOmitClientComponent');
          replacements.push({
            start: callStart,
            end: callEnd,
            text: `__stageOmitClientComponent(${optsSlice})`,
          });
        } else if (loaderArg?.span) {
          // Templates 1, 2, 3 (Client): inject deterministic webpackChunkName (+ optional prefetch wrapper)
          const loaderStart = offsetOf(loaderArg.span.start);
          const loaderEnd = offsetOf(loaderArg.span.end);
          const beforeImport = bytes
            .subarray(loaderStart, loaderInfo.importArgStart)
            .toString('utf-8');
          const afterImport = bytes
            .subarray(loaderInfo.importArgStart, loaderEnd)
            .toString('utf-8');
          const chunkedLoader = `${beforeImport}/* webpackChunkName: ${JSON.stringify(chunkName)} */ ${afterImport}`;
          let finalLoader = chunkedLoader;
          if (staticOpts.prefetch) {
            ensureHelper(runtimePkg, 'stagedImport', '__modernStagedImport');
            const isElementStage = (ELEMENT_STAGES as string[]).includes(
              staticOpts.prefetch,
            );
            finalLoader = isElementStage
              ? `__modernStagedImport[${JSON.stringify(staticOpts.prefetch)}](${chunkedLoader}, ${JSON.stringify(getElementDeclarationKey(relFile, line))})`
              : `__modernStagedImport[${JSON.stringify(staticOpts.prefetch)}](${chunkedLoader})`;
          }
          replacements.push({
            start: loaderStart,
            end: loaderEnd,
            text: finalLoader,
          });
        }
      }
      return;
    }

    for (const key of Object.keys(cur)) {
      if (key !== 'span') visit(cur[key]);
    }
  };

  visit(program.body);

  if (!replacements.length) {
    return { code: source, changed: false, diagnostics };
  }

  // Apply replacements from back to front so byte offsets stay valid
  replacements.sort((a, b) => b.start - a.start);
  let outBytes = bytes;
  for (const rep of replacements) {
    outBytes = Buffer.concat([
      outBytes.subarray(0, rep.start),
      Buffer.from(rep.text),
      outBytes.subarray(rep.end),
    ]);
  }

  const preamble: string[] = [];
  for (const [pkg, helpers] of helperImportsByPkg) {
    const specs = [...helpers.entries()].map(([imported, local]) =>
      imported === local ? imported : `${imported} as ${local}`,
    );
    preamble.push(
      `import { ${specs.join(', ')} } from ${JSON.stringify(pkg)};`,
    );
  }
  preamble.push(...serverImports);

  const code = preamble.length
    ? `${preamble.join('\n')}\n${outBytes.toString('utf-8')}`
    : outBytes.toString('utf-8');

  return { code, changed: true, diagnostics };
}
