import { registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import type { McpServer } from '@modelcontextprotocol/server';
import {
  createParser,
  isElementNode,
  type ElementNode,
  type Library,
} from '@openuidev/lang-core';
import { z } from 'zod';

export interface OpenUIToolsOptions {
  /** Shared OpenUI library. The server does not need the React implementations. */
  library: Library;
  /** Extra render_ui arguments passed to the card alongside ui. */
  context?: z.ZodRawShape;
  instructions?: string;
  examples?: string[];
  /** Return an error for application-specific layout constraints. */
  validate?: (root: ElementNode) => string | undefined;
}

const text = (text: string) => ({ type: 'text' as const, text });

/** Prepare the parser once, then register tools on each request's MCP server. */
export function createOpenUITools({
  library,
  context = {},
  instructions = '',
  examples = [],
  validate,
}: OpenUIToolsOptions) {
  const { root: rootName, components } = library;
  if (!rootName || !Object.hasOwn(components, rootName))
    throw new Error('OpenUI requires a registered root component.');
  if (Object.hasOwn(context, 'ui') || Object.hasOwn(context, 'mcpApp'))
    throw new Error('ui and mcpApp are reserved card props.');
  const parser = createParser(library.toJSONSchema(), rootName);
  const spec = [
    instructions,
    `Write static OpenUI Lang for render_ui. Start with root = ${rootName}(...).`,
    'One assignment per line. Use positional arguments, double-quoted strings, arrays, nested components or named references. No Markdown, queries, mutations, state or expressions.',
    ...Object.values(library.toSpec().components).map(
      c => `${c.signature} — ${c.description}`,
    ),
    ...examples.map(ui => `Example:\n${ui}`),
  ]
    .filter(Boolean)
    .join('\n');
  const inputSchema = z.strictObject({
    ...context,
    ui: z.string().trim().min(1).max(8192),
  });

  function check(ui: string) {
    const result = parser.parse(ui);
    const { root, meta } = result;
    if (meta.errors.length) return meta.errors[0].message;
    if (meta.unresolved.length)
      return 'Undefined references: ' + meta.unresolved.join(', ');
    if (meta.orphaned.length)
      return 'Unused statements: ' + meta.orphaned.join(', ');
    if (!root || root.typeName !== rootName || meta.incomplete || root.partial)
      return `Expected a complete root = ${rootName}(...).`;
    if (
      result.rootExpression ||
      result.queryStatements.length ||
      result.mutationStatements.length ||
      Object.keys(result.stateDeclarations).length ||
      root.hasDynamicProps
    )
      return 'Only static OpenUI components are supported.';

    // OpenUI refs are Zod schemas for child props, not parser ElementNode wrappers.
    // Recheck constraints such as string lengths and array bounds after parsing.
    let count = 0;
    let invalid: string | undefined;
    function props(value: unknown): unknown {
      if (Array.isArray(value)) return value.map(props);
      if (!value || typeof value !== 'object') return value;
      if (isElementNode(value)) {
        if (
          ++count > 128 ||
          value.partial ||
          value.hasDynamicProps ||
          !Object.hasOwn(components, value.typeName)
        )
          throw new Error('Invalid OpenUI component tree.');
        const data = props(value.props);
        if (!z.safeParse(components[value.typeName].props, data).success)
          invalid ??= `Invalid props for ${value.typeName}. Check get_openui_spec.`;
        return data;
      }
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, props(v)]),
      );
    }
    props(root);
    return invalid ?? validate?.(root);
  }

  return function registerOpenUITools(server: McpServer, resourceUri: string) {
    server.registerTool(
      'get_openui_spec',
      {
        description:
          'Get the OpenUI component signatures, usage and examples before calling render_ui.',
        inputSchema: z.object({}),
        annotations: { readOnlyHint: true },
      },
      async () => ({ content: [text(spec)] }),
    );

    registerAppTool(
      server,
      'render_ui',
      {
        description:
          'Render an interactive MCP App using the OpenUI Lang returned by get_openui_spec. ' +
          instructions,
        inputSchema,
        annotations: { readOnlyHint: true },
        _meta: { ui: { resourceUri } },
      },
      async args => {
        let error: string | undefined;
        try {
          error = check(args.ui);
        } catch {
          error =
            'Invalid OpenUI tree or component props. Check get_openui_spec.';
        }
        if (error) return { isError: true, content: [text(error)] };
        return {
          content: [text('OpenUI view ready.')],
          structuredContent: args,
        };
      },
    );
  };
}
