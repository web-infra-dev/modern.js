import { createHash } from 'crypto';
import path from 'path';
import { type NormalizedBoundaryCheck, matchesPatternList } from './config';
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
  nonStaticKeys: string[];
}

const STATIC_ONLY_KEYS = new Set([
  'hydrateOn',
  'ssr',
  'clientCode',
  'prefetch',
]);

function parseStaticOptions(node: Node | undefined): ParsedStaticOptions {
  const res: ParsedStaticOptions = { nonStaticKeys: [] };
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
    if (prop.type !== 'KeyValueProperty') continue;
    const key =
      prop.key?.type === 'Identifier'
        ? prop.key.value
        : getStaticString(prop.key);
    if (!key) continue;
    const val = unwrap(prop.value);
    if (val?.type === 'BooleanLiteral') {
      if (key === 'hydrateOn') res.hydrateOn = val.value;
      else if (key === 'renderOn') res.renderOn = val.value;
      else if (key === 'ssr') res.ssr = val.value;
    } else {
      const str = getStaticString(val);
      if (str !== undefined) {
        if (key === 'hydrateOn') res.hydrateOn = str;
        else if (key === 'renderOn') res.renderOn = str;
        else if (key === 'prefetch') res.prefetch = str;
        else if (key === 'clientCode') res.clientCode = str;
        else if (key === 'name') res.name = str;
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

/**
 * Independent SWC macro transformer for `stage.component(loader, options)`.
 *
 * Implements the 4 isomorphic dual-target codegen templates:
 * 1. Standard dynamic deferred (`idle` / `viewport` / `interaction` / `manual` / `load`)
 * 2. Client-only (`ssr: false`): server erases import completely; client splits `stage_csr_*`
 * 3. Static safe default (`hydrateOn: 'never'`, `clientCode: 'fallback'`): server sync + client `stage_never_*` fallback chunk
 * 4. Static zero-code strip (`hydrateOn: 'never'`, `clientCode: 'omit'`): server sync + client erases import completely
 */
export function transformStageComponents(
  source: string,
  filename: string,
  options: StageMacroOptions,
): StageMacroTransformResult {
  if (!source.includes('component') || !source.includes('stage')) {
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

  // Map local identifier of `stage` -> runtime package specifier (`@modern-js/runtime/stage`, etc.)
  const stageBindings = new Map<string, string>();
  for (const item of program.body as Node[]) {
    if (item.type !== 'ImportDeclaration') continue;
    const src = item.source?.value as string | undefined;
    if (!src || !isStageRuntimeSource(src)) continue;
    for (const spec of item.specifiers as Node[]) {
      if (spec.type === 'ImportSpecifier') {
        const imported = spec.imported?.value ?? spec.local?.value;
        if (imported === 'stage') {
          stageBindings.set(spec.local.value, src);
        }
      }
    }
  }

  if (!stageBindings.size) {
    return { code: source, changed: false, diagnostics: [] };
  }

  const diagnostics: StageMacroDiagnostic[] = [];
  const checkEnabled = Boolean(options.boundaryCheck?.enabled);
  const checkMode = options.boundaryCheck?.mode ?? 'warn';
  const checkAllowed =
    checkEnabled &&
    matchesPatternList(relFile, options.boundaryCheck?.allowlist ?? []);

  const pushBoundaryDiag = (line: number, message: string) => {
    if (!checkEnabled || checkAllowed) return;
    diagnostics.push({
      level: checkMode,
      file: relFile,
      line,
      message: `${relFile}:${line}: ${message}`,
    });
  };

  interface Replacement {
    start: number;
    end: number;
    text: string;
  }

  const replacements: Replacement[] = [];
  const serverImports: string[] = [];
  const helperImportsByPkg = new Map<string, Set<string>>();
  let modIndex = 0;

  const ensureHelper = (pkg: string, name: string) => {
    let set = helperImportsByPkg.get(pkg);
    if (!set) {
      set = new Set();
      helperImportsByPkg.set(pkg, set);
    }
    set.add(name);
  };

  const visit = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const cur = node as Node;

    if (
      cur.type === 'CallExpression' &&
      cur.callee?.type === 'MemberExpression' &&
      cur.callee.object?.type === 'Identifier' &&
      cur.callee.property?.type === 'Identifier' &&
      cur.callee.property.value === 'component' &&
      stageBindings.has(cur.callee.object.value)
    ) {
      const stageIdent = cur.callee.object.value as string;
      const runtimePkg = stageBindings.get(stageIdent)!;
      const callStart = offsetOf(cur.span!.start);
      const callEnd = offsetOf(cur.span!.end);
      const line = getLine(bytes, callStart);

      const loaderArg = cur.arguments?.[0]?.expression as Node | undefined;
      const optsArg = cur.arguments?.[1]?.expression as Node | undefined;
      const loaderInfo = parseLoaderExpr(loaderArg, offsetOf);
      const staticOpts = parseStaticOptions(optsArg);

      if (staticOpts.nonStaticKeys.length) {
        pushBoundaryDiag(
          line,
          `stage.component() requires static literal values for ${staticOpts.nonStaticKeys.join(', ')}. Use <Stage hydrateOn={cond} renderOn={cond}> for runtime dynamic conditions.`,
        );
      }
      if (staticOpts.ssr === false && staticOpts.hydrateOn !== undefined) {
        pushBoundaryDiag(
          line,
          `stage.component() sets both ssr: false and hydrateOn. Remove hydrateOn and use renderOn for client-only components.`,
        );
      }
      if (
        staticOpts.clientCode === 'omit' &&
        staticOpts.hydrateOn !== 'never'
      ) {
        pushBoundaryDiag(
          line,
          `stage.component() sets clientCode: "omit" without hydrateOn: "never".`,
        );
      }

      if (!loaderInfo) {
        pushBoundaryDiag(
          line,
          `stage.component() first argument must be a static function returning import('<path>'). Falling back to runtime behavior.`,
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
          // Templates 1, 3, 4 (Server): sync import + isomorphic <Stage><Suspense> wrapper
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
          const finalLoader = staticOpts.prefetch
            ? `${stageIdent}.import[${JSON.stringify(staticOpts.prefetch)}](${chunkedLoader})`
            : chunkedLoader;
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
    preamble.push(
      `import { ${[...helpers].join(', ')} } from ${JSON.stringify(pkg)};`,
    );
  }
  preamble.push(...serverImports);

  const code = preamble.length
    ? `${preamble.join('\n')}\n${outBytes.toString('utf-8')}`
    : outBytes.toString('utf-8');

  return { code, changed: true, diagnostics };
}
