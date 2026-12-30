import { parseSync } from '@swc/core';
import { findClosestMatch } from './config';
import { STAGE_CHUNK_PREFIX, getStageChunkName } from './stageMacro';

export interface StageDeclaration {
  stage: string;
  /** The `import()` request, e.g. `./Editor`. */
  request: string;
  /** 1-based line of the declaration, for messages. */
  line: number;
  /**
   * UTF-8 byte offset in the source right after the first argument, where the
   * build adds the declaration key of an element stage.
   */
  argumentEnd?: number;
}

export interface StageComponentDeclaration {
  file: string;
  line: number;
  request: string;
  hydrateOn?: string | boolean;
  renderOn?: string | boolean;
  prefetch?: string;
  ssr?: boolean;
  clientCode?: string;
  name?: string;
  chunkName: string;
}

export interface ComponentTiming {
  file: string;
  line: number;
  boundary: 'NoSSR' | 'StageBoundary';
  component?: string;
  /** Set when `<StageBoundary>` directly wraps a statically imported unsplit component. */
  staticChildRequest?: string;
  hydrateOn?: string | boolean;
  renderOn?: string | boolean;
}

export interface ParseResult {
  components?: ComponentTiming[];
  stageComponents?: StageComponentDeclaration[];
  declarations: StageDeclaration[];
  /**
   * Declarations that are not prefetched, e.g. an unknown stage. They only
   * lose the prefetch: the `import()` still loads when the code calls it.
   */
  warnings: string[];
}

type Node = {
  type?: string;
  span?: { start: number; end: number };
  [key: string]: any;
};

const API_NAME = 'stagedImport';

/**
 * Line of a byte offset. SWC spans are UTF-8 byte offsets into a source map
 * shared by every parse in the process, so callers pass offsets relative to
 * the start of this file.
 */
const getLine = (bytes: Buffer, offset: number) => {
  let line = 1;
  for (let i = 0; i < offset && i < bytes.length; i++) {
    if (bytes[i] === 10) {
      line++;
    }
  }
  return line;
};

const getStaticString = (node: Node | undefined): string | undefined => {
  if (!node) {
    return undefined;
  }
  if (node.type === 'StringLiteral') {
    return node.value;
  }
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis.map((quasi: Node) => quasi.cooked ?? quasi.raw).join('');
  }
  return undefined;
};

const PROMISE_METHODS = new Set(['then', 'catch', 'finally']);

/** Unwrap parentheses, TS assertions and `await`. */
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

/**
 * The request of `import('x')`, also through `.then()`, `.catch()` and
 * `.finally()`, e.g. `import('./A').then(m => ({ default: m.A }))`.
 */
const getImportCallRequest = (node: Node | undefined): string | undefined => {
  let current = unwrap(node);
  while (
    current?.type === 'CallExpression' &&
    current.callee?.type === 'MemberExpression' &&
    current.callee.property?.type === 'Identifier' &&
    PROMISE_METHODS.has(current.callee.property.value)
  ) {
    current = unwrap(current.callee.object);
  }
  if (current?.type !== 'CallExpression' || current.callee?.type !== 'Import') {
    return undefined;
  }
  return getStaticString(current.arguments?.[0]?.expression);
};

/**
 * `() => import('x')`, `async () => { return await import('x') }`,
 * `function () { return import('x') }`, each optionally followed by
 * `.then()` on the import.
 */
const getImportRequest = (fn: Node | undefined): string | undefined => {
  const target = unwrap(fn);
  if (
    !target ||
    (target.type !== 'ArrowFunctionExpression' &&
      target.type !== 'FunctionExpression')
  ) {
    return undefined;
  }
  let body: Node | undefined = target.body;
  if (body?.type === 'BlockStatement' || body?.type === 'FunctionBody') {
    const statements = body.stmts as Node[];
    if (statements.length !== 1 || statements[0].type !== 'ReturnStatement') {
      return undefined;
    }
    body = statements[0].argument;
  }
  return getImportCallRequest(body);
};

const getStageName = (property: Node | undefined): string | undefined => {
  if (property?.type === 'Identifier') {
    return property.value;
  }
  if (property?.type === 'Computed') {
    return getStaticString(property.expression);
  }
  return undefined;
};

const parseStageComponentOpts = (node: Node | undefined) => {
  const res: {
    hydrateOn?: string | boolean;
    renderOn?: string | boolean;
    prefetch?: string;
    ssr?: boolean;
    clientCode?: string;
    name?: string;
  } = {};
  const obj = unwrap(node);
  if (!obj || obj.type !== 'ObjectExpression') {
    return res;
  }
  for (const prop of obj.properties as Node[]) {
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
      }
    }
  }
  return res;
};

/**
 * Parse a source file. Every span is shifted by where this file starts in the
 * shared source map; a leading `;` gives a node at the first byte, whatever
 * comments or blank lines the file starts with.
 */
export const parseSource = (source: string, filename: string) => {
  const program = parseSync(`;${source}`, {
    syntax: /\.tsx?$|\.[cm]ts$/.test(filename) ? 'typescript' : 'ecmascript',
    tsx: /\.tsx$/.test(filename),
    jsx: /\.jsx?$|\.mjs$|\.cjs$/.test(filename),
    decorators: true,
    target: 'esnext',
  }) as unknown as Node;
  const base = (program.body as Node[])[0]?.span?.start ?? program.span!.start;
  return {
    program,
    /** Byte offset in `source` of a span position. */
    offsetOf: (position: number) => position - base - 1,
  };
};

const isStageEntrySource = (source: string) =>
  /\/runtime\/stage$/.test(source) || /\/kit\/stage$/.test(source);

const isNoSSRSource = (source: string) =>
  /\/runtime\/(ssr|stage)$/.test(source) || /\/kit\/stage$/.test(source);

const formatHint = (stage: string, knownStages: Set<string>): string => {
  const best = findClosestMatch(stage, knownStages);
  return best ? ` Did you mean "${best}"?` : '';
};

/**
 * Find `stagedImport.<stage>(() => import('...'))`, `stagedComponent(...)`,
 * and `<StageBoundary>` / `<NoSSR>` boundaries in a source file.
 * Supports named imports (with aliases) and `import * as NS` namespace imports.
 */
export const parseStageDeclarations = (
  source: string,
  filename: string,
  knownStages: Set<string>,
): ParseResult => {
  const result: ParseResult = { declarations: [], warnings: [] };
  if (
    !source.includes(API_NAME) &&
    !source.includes('stagedComponent') &&
    !source.includes('StageBoundary') &&
    !source.includes('NoSSR') &&
    !source.includes('hydrateOn') &&
    !source.includes('renderOn')
  ) {
    return result;
  }

  let parsed: ReturnType<typeof parseSource>;
  try {
    parsed = parseSource(source, filename);
  } catch (error) {
    result.warnings.push(
      `${filename}: failed to parse for staged rendering, its declarations are not prefetched: ${(error as Error).message}`,
    );
    return result;
  }
  const { program, offsetOf } = parsed;
  const bytes = Buffer.from(source);

  const stagedImportNames = new Set([API_NAME]);
  const stagedComponentNames = new Set<string>();
  const stageNamespaceNames = new Set<string>();
  const boundaries = new Map<string, ComponentTiming['boundary']>();
  /** Static ESM import local binding -> module request (to flag `<StageBoundary><StaticHeavy /></StageBoundary>`). */
  const staticImportBindings = new Map<string, string>();

  for (const item of program.body as Node[]) {
    if (item.type !== 'ImportDeclaration') {
      continue;
    }
    const importSrc = item.source?.value as string | undefined;
    if (!importSrc || item.typeOnly) {
      continue;
    }
    for (const specifier of item.specifiers as Node[]) {
      if (specifier.isTypeOnly) continue;
      if (specifier.type === 'ImportNamespaceSpecifier') {
        if (isStageEntrySource(importSrc)) {
          stageNamespaceNames.add(specifier.local.value);
        }
        continue;
      }
      const imported = specifier.imported?.value ?? specifier.local?.value;
      const local = specifier.local?.value as string | undefined;
      if (local && !importSrc.startsWith('react')) {
        staticImportBindings.set(local, importSrc);
      }
      if (
        specifier.type === 'ImportSpecifier' &&
        ((imported === 'StageBoundary' && isStageEntrySource(importSrc)) ||
          (imported === 'NoSSR' && isNoSSRSource(importSrc)))
      ) {
        boundaries.set(specifier.local.value, imported);
      }
      if (specifier.type === 'ImportSpecifier' && imported === API_NAME) {
        stagedImportNames.add(specifier.local.value);
      }
      if (
        specifier.type === 'ImportSpecifier' &&
        imported === 'stagedComponent' &&
        isStageEntrySource(importSrc)
      ) {
        stagedComponentNames.add(specifier.local.value);
      }
    }
  }

  const isStagedImportApi = (node: Node | undefined) =>
    (node?.type === 'Identifier' && stagedImportNames.has(node.value)) ||
    (node?.type === 'MemberExpression' &&
      node.property?.type === 'Identifier' &&
      node.property.value === API_NAME);

  const isStagedComponentCall = (callee: Node | undefined) =>
    (callee?.type === 'Identifier' && stagedComponentNames.has(callee.value)) ||
    (callee?.type === 'MemberExpression' &&
      callee.object?.type === 'Identifier' &&
      stageNamespaceNames.has(callee.object.value) &&
      callee.property?.type === 'Identifier' &&
      callee.property.value === 'stagedComponent');

  const resolveJsxBoundary = (
    nameNode: Node | undefined,
  ): ComponentTiming['boundary'] | undefined => {
    if (!nameNode) return undefined;
    if (nameNode.type === 'Identifier') {
      return boundaries.get(nameNode.value);
    }
    if (
      nameNode.type === 'JSXMemberExpression' &&
      nameNode.object?.type === 'Identifier' &&
      stageNamespaceNames.has(nameNode.object.value) &&
      nameNode.property?.type === 'Identifier'
    ) {
      if (nameNode.property.value === 'StageBoundary') return 'StageBoundary';
      if (nameNode.property.value === 'NoSSR') return 'NoSSR';
    }
    return undefined;
  };

  // Only report explicit JSX. Dynamic expressions and spreads are runtime
  // decisions. They never change the resource planner or its budgets.
  const collectTiming = (node: Node) => {
    const boundary = resolveJsxBoundary(node.opening?.name);
    if (!boundary) return;
    const firstElement = (parent: Node) =>
      (parent.children as Node[]).find(n => n.type === 'JSXElement');
    let child = firstElement(node);
    while (child && child.opening.name?.value === 'Suspense') {
      child = firstElement(child);
    }
    const childName = child?.opening.name?.value as string | undefined;
    const staticChildRequest =
      boundary === 'StageBoundary' && childName && /^[A-Z]/.test(childName)
        ? staticImportBindings.get(childName)
        : undefined;
    const timing: ComponentTiming = {
      file: filename,
      line: getLine(bytes, offsetOf(node.opening.span.start)),
      boundary,
      component: childName,
      ...(staticChildRequest ? { staticChildRequest } : {}),
    };
    for (const prop of node.opening.attributes as Node[]) {
      const name = prop.name?.value;
      if (prop.type === 'SpreadElement') {
        timing.renderOn = 'runtime';
        if (boundary === 'StageBoundary') timing.hydrateOn = 'runtime';
      } else if (
        name === 'renderOn' ||
        (boundary === 'StageBoundary' && name === 'hydrateOn')
      ) {
        const value = prop.value?.expression ?? prop.value;
        timing[name as 'renderOn' | 'hydrateOn'] = !value
          ? true
          : value.type === 'BooleanLiteral'
            ? value.value
            : (getStaticString(value) ?? 'runtime');
      }
    }
    if (timing.renderOn !== undefined || timing.hydrateOn !== undefined) {
      (result.components ??= []).push(timing);
    }
  };

  const visit = (node: unknown) => {
    if (!node || typeof node !== 'object') {
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item);
      }
      return;
    }
    const current = node as Node;
    if (
      (boundaries.size || stageNamespaceNames.size) &&
      current.type === 'JSXElement'
    ) {
      collectTiming(current);
    }

    // 1. `stagedComponent(() => import('./X'), opts)`
    if (
      (stagedComponentNames.size || stageNamespaceNames.size) &&
      current.type === 'CallExpression' &&
      isStagedComponentCall(current.callee)
    ) {
      const line = getLine(bytes, offsetOf(current.span?.start ?? 0));
      const loaderArg = current.arguments?.[0]?.expression as Node | undefined;
      const optsArg = current.arguments?.[1]?.expression as Node | undefined;
      const request = getImportRequest(loaderArg);
      const opts = parseStageComponentOpts(optsArg);
      if (request) {
        const isClientOnly = opts.ssr === false;
        const isNever = !isClientOnly && opts.hydrateOn === 'never';
        const chunkKind: keyof typeof STAGE_CHUNK_PREFIX = isClientOnly
          ? 'clientOnly'
          : isNever
            ? 'never'
            : opts.hydrateOn === 'viewport'
              ? 'viewport'
              : 'ssr';
        (result.stageComponents ??= []).push({
          file: filename,
          line,
          request,
          hydrateOn: opts.hydrateOn,
          renderOn: opts.renderOn,
          prefetch: opts.prefetch,
          ssr: opts.ssr,
          clientCode: opts.clientCode,
          name: opts.name,
          chunkName: getStageChunkName(filename, request, chunkKind),
        });
        if (opts.prefetch) {
          if (!knownStages.has(opts.prefetch)) {
            result.warnings.push(
              `${filename}:${line}: unknown prefetch stage "${opts.prefetch}" on stagedComponent().${formatHint(opts.prefetch, knownStages)} Declare it in performance.stagedRendering.stages.`,
            );
          } else {
            result.declarations.push({
              stage: opts.prefetch,
              request,
              line,
            });
          }
        }
      }
      // Do not recurse into loaderArg if we already processed stagedComponent
      for (const key of Object.keys(current)) {
        if (key !== 'span' && key !== 'arguments') {
          visit(current[key]);
        }
      }
      return;
    }

    // 2. `stagedImport.<stage>(...)` or `StageNS.stagedImport.<stage>(...)`
    const stage =
      current.type === 'CallExpression' &&
      current.callee?.type === 'MemberExpression' &&
      isStagedImportApi(current.callee.object)
        ? getStageName(current.callee.property)
        : undefined;
    if (stage !== undefined) {
      const line = getLine(bytes, offsetOf(current.span?.start ?? 0));
      const firstArgument: Node | undefined =
        current.arguments?.[0]?.expression;
      const request = getImportRequest(firstArgument);
      if (!knownStages.has(stage)) {
        result.warnings.push(
          `${filename}:${line}: unknown resource stage "${stage}", so it is not prefetched.${formatHint(stage, knownStages)} Declare it in performance.stagedRendering.stages.`,
        );
      } else if (request === undefined) {
        result.warnings.push(
          `${filename}:${line}: ${API_NAME}.${stage}() is not prefetched: it must receive a function that returns import('<static path>').`,
        );
      } else {
        result.declarations.push({
          stage,
          request,
          line,
          ...(firstArgument?.span && current.arguments.length === 1
            ? { argumentEnd: offsetOf(firstArgument.span.end) }
            : {}),
        });
      }
    }
    for (const key of Object.keys(current)) {
      if (key !== 'span') {
        visit(current[key]);
      }
    }
  };
  visit(program.body);
  return result;
};
