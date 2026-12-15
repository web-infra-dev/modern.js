import Module from 'module';
import { builtinModules } from 'module';
import path from 'path';
import type {
  AppTools,
  CliPlugin,
  AppNormalizedConfig as NormalizedConfig,
} from '@modern-js/app-tools';
import type { Entrypoint } from '@modern-js/types/cli';
import {
  fs,
  MAIN_ENTRY_NAME,
  createDebugger,
  findExists,
  getEntryOptions,
  isUseRsc,
  logger,
} from '@modern-js/utils';
import type { Rspack, RspackChain } from '@rsbuild/core';
import { decodeHTML } from 'entities';

import {
  BODY_PARTICALS_SEPARATOR,
  DOCUMENT_CHUNKSMAP_PLACEHOLDER,
  DOCUMENT_COMMENT_PLACEHOLDER_END,
  DOCUMENT_COMMENT_PLACEHOLDER_START,
  DOCUMENT_FILE_NAME,
  DOCUMENT_LINKS_PLACEHOLDER,
  DOCUMENT_META_PLACEHOLDER,
  DOCUMENT_SCRIPTS_PLACEHOLDER,
  DOCUMENT_SCRIPT_ATTRIBUTES_END,
  DOCUMENT_SCRIPT_ATTRIBUTES_START,
  DOCUMENT_SCRIPT_PLACEHOLDER_END,
  DOCUMENT_SCRIPT_PLACEHOLDER_START,
  DOCUMENT_SSRDATASCRIPT_PLACEHOLDER,
  DOCUMENT_SSR_PLACEHOLDER,
  DOCUMENT_STYLE_PLACEHOLDER_END,
  DOCUMENT_STYLE_PLACEHOLDER_START,
  DOCUMENT_TITLE_PLACEHOLDER,
  DOC_EXT,
  HEAD_PARTICALS_SEPARATOR,
  HTML_SEPARATOR,
  PLACEHOLDER_REPLACER_MAP,
  TOP_PARTICALS_SEPARATOR,
} from '../constants';

interface DocumentParams {
  processEnv: NodeJS.ProcessEnv;
  config: {
    output: NormalizedConfig['output'];
  };
  entryName: string;
  templateParams: Record<string, unknown>;
}

interface PartialsContent {
  partialsTop: string;
  partialsHead: string;
  partialsBody: string;
}

interface HtmlRspackPluginTags {
  headTags: Array<{ tagName: string; toString(): string }>;
  bodyTags: { toString(): string };
}

interface HtmlRspackPlugin {
  tags: HtmlRspackPluginTags;
}

interface HtmlTemplateData {
  htmlPlugin?: HtmlRspackPlugin;
  [key: string]: unknown;
}

interface ExternalRequest {
  request?: string;
}

type Compiler = Rspack.Compiler;
type Compilation = Rspack.Compilation;

const debug = createDebugger('document');

const entryName2DocCode = new Map<string, string>();
let tempEntrySequence = 0;
const pendingEntryWrites = new Map<string, Promise<void>>();
const TRANSIENT_RENAME_ERROR_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

async function renameWithWindowsRetry(
  tmpPath: string,
  filePath: string,
  maxAttempts = 20,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await fs.rename(tmpPath, filePath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (
        !code ||
        !TRANSIENT_RENAME_ERROR_CODES.has(code) ||
        attempt >= maxAttempts
      ) {
        throw error;
      }
      await new Promise(resolve =>
        setTimeout(resolve, Math.min(attempt * 5, 50)),
      );
    }
  }
}

export async function writeDocumentEntryAtomically(
  filePath: string,
  content: string,
): Promise<void> {
  const key = path.resolve(filePath);
  const previous = pendingEntryWrites.get(key) ?? Promise.resolve();
  const current = previous
    .catch(() => {})
    .then(async () => {
      await fs.ensureDir(path.dirname(filePath));
      try {
        const existing = await fs.readFile(filePath, 'utf-8');
        if (existing === content) {
          return;
        }
      } catch {
        // Entry file does not exist yet; proceed with atomic write.
      }
      const tmpPath = `${filePath}.${process.pid}.${++tempEntrySequence}.tmp`;
      try {
        await fs.writeFile(tmpPath, content, 'utf-8');
        await renameWithWindowsRetry(tmpPath, filePath);
      } catch (error) {
        await fs.remove(tmpPath).catch(() => {});
        throw error;
      }
    });
  pendingEntryWrites.set(key, current);
  try {
    await current;
  } finally {
    if (pendingEntryWrites.get(key) === current) {
      pendingEntryWrites.delete(key);
    }
  }
}

const CONSTANTS = {
  GLOBAL_DOC_RENDERERS: '__MODERN_DOC_RENDERERS__',
  DOCUMENT_OUTPUT_DIR: 'document',
  TEMP_ENTRY_PREFIX: '_entry_',
  HTML_OUTPUT_PREFIX: '_',
  HTML_OUTPUT_SUFFIX: '.html.js',
  CHILD_COMPILER_PREFIX: 'modernjs-document-',
  COMMONJS_EXTERNAL_PREFIX: 'commonjs ',
  NODE_PREFIX: 'node:',
} as const;

const EXTERNAL_MAPPINGS = {
  react: 'react',
  'react/jsx-runtime': 'react/jsx-runtime',
  'react/jsx-dev-runtime': 'react/jsx-dev-runtime',
  'react-dom/server': 'react-dom/server',
} as const;

// global stores helpers
// Because Bundler will build IFEE, the components and renderers need to be stored on global.
const getGlobalDocRenderers = () => {
  const g = globalThis as any;
  g[CONSTANTS.GLOBAL_DOC_RENDERERS] = g[CONSTANTS.GLOBAL_DOC_RENDERERS] || {};
  return g[CONSTANTS.GLOBAL_DOC_RENDERERS] as Record<
    string,
    (p: DocumentParams) => string
  >;
};

// clear cached renderer to support HMR for Document.tsx
const clearGlobalDocRenderer = (entryName: string): void => {
  const renderers = getGlobalDocRenderers();
  if (renderers[entryName]) {
    delete renderers[entryName];
  }
};

const decodeHtmlEntities = (input: string): string => decodeHTML(input);

const isWindowsAbs = (req: string): boolean => /^[a-zA-Z]:[\\/]/.test(req);
const isRelativeOrAbs = (req: string): boolean =>
  req.startsWith('.') || req.startsWith('/') || isWindowsAbs(req);
const isAsset = (req: string): boolean =>
  /\.(css|less|scss|sass|styl|png|jpe?g|gif|svg|ico|woff2?|ttf|eot)(?:[?#].*)?$/.test(
    req,
  );

const processScriptPlaceholders = (html: string, nonce?: string): string => {
  if (
    !html.includes(DOCUMENT_SCRIPT_PLACEHOLDER_START) ||
    !html.includes(DOCUMENT_SCRIPT_PLACEHOLDER_END)
  ) {
    return html;
  }

  const nonceAttr = nonce ? `nonce="${nonce}"` : '';
  return html.replace(
    new RegExp(
      `${DOCUMENT_SCRIPT_PLACEHOLDER_START}${DOCUMENT_SCRIPT_ATTRIBUTES_START}([\\s\\S]*?)${DOCUMENT_SCRIPT_ATTRIBUTES_END}([\\s\\S]*?)${DOCUMENT_SCRIPT_PLACEHOLDER_END}`,
      'g',
    ),
    (_scriptStr: string, $1: string, $2: string) =>
      `<script ${decodeURIComponent($1)} ${nonceAttr}>${decodeHtmlEntities(decodeURIComponent($2))}</script>`,
  );
};

const processStylePlaceholders = (html: string): string => {
  if (
    !html.includes(DOCUMENT_STYLE_PLACEHOLDER_START) ||
    !html.includes(DOCUMENT_STYLE_PLACEHOLDER_END)
  ) {
    return html;
  }

  return html.replace(
    new RegExp(
      `${DOCUMENT_STYLE_PLACEHOLDER_START}([\\s\\S]*?)${DOCUMENT_STYLE_PLACEHOLDER_END}`,
      'g',
    ),
    (_styleStr: string, $1: string) =>
      `<style>${decodeHtmlEntities(decodeURIComponent($1))}</style>`,
  );
};

const processCommentPlaceholders = (html: string): string => {
  if (
    !html.includes(DOCUMENT_COMMENT_PLACEHOLDER_START) ||
    !html.includes(DOCUMENT_COMMENT_PLACEHOLDER_END)
  ) {
    return html;
  }

  return html.replace(
    new RegExp(
      `${DOCUMENT_COMMENT_PLACEHOLDER_START}([\\s\\S]*?)${DOCUMENT_COMMENT_PLACEHOLDER_END}`,
      'g',
    ),
    (_scriptStr: string, $1: string) =>
      `${decodeHtmlEntities(decodeURIComponent($1))}`,
  );
};

// load CommonJS module from code string (evaluated in Node), returns exports
const requireFromString = (code: string, filename: string) => {
  const m = new Module.Module(
    filename,
    process.env.MODERN_LIB_FORMAT === 'esm'
      ? undefined
      : (module.parent as Module),
  );
  m.filename = filename;
  // set proper resolution paths for nested requires
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore private API used intentionally
  m.paths = Module.Module._nodeModulePaths(path.dirname(filename));

  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore private API _compile
  m._compile(code, filename);

  return m.exports;
};

/**
 * Whether the entry's HTML is processed for streaming, the same rule app-tools
 * uses to apply HtmlAsyncChunkPlugin.
 */
const isStreamingEntry = (
  config: NormalizedConfig,
  entryName: string,
  packageName?: string,
): boolean => {
  if (isUseRsc(config)) {
    return true;
  }
  const ssr = getEntryOptions(
    entryName,
    entryName === (config.source?.mainEntryName || MAIN_ENTRY_NAME),
    config.server?.ssr,
    config.server?.ssrByEntries,
    packageName,
  );
  if (!ssr) {
    return false;
  }
  return typeof ssr === 'boolean' ? ssr : ssr.mode !== 'string';
};

export const getDocumentByEntryName = function (
  entrypoints: Entrypoint[],
  entryName: string,
  fallbackDir?: string,
): string | undefined {
  const entryDir = entrypoints.find(
    item => item.entryName === entryName,
  )?.absoluteEntryDir;

  const entryDirs = DOC_EXT.map(
    item => `${entryDir}${path.sep}${DOCUMENT_FILE_NAME}.${item}`,
  );
  const fallbackDirs = fallbackDir
    ? DOC_EXT.map(item =>
        [fallbackDir, 'src', `${DOCUMENT_FILE_NAME}.${item}`].join(path.sep),
      )
    : [];

  const docFile = findExists([...entryDirs, ...fallbackDirs]);
  return docFile || undefined;
};

// external node buildin modules
const createExternalHandler =
  () =>
  ({ request }: ExternalRequest) => {
    const req = request || '';
    if (isAsset(req)) return;
    if (req.startsWith(CONSTANTS.NODE_PREFIX)) {
      return `${CONSTANTS.COMMONJS_EXTERNAL_PREFIX}${req}`;
    }
    if (builtinModules.includes(req)) {
      return `${CONSTANTS.COMMONJS_EXTERNAL_PREFIX}${req}`;
    }
    if (isRelativeOrAbs(req)) return;
    return;
  };

const configureChildCompiler = (
  child: Compiler,
  compiler: Compiler,
  appDirectory: string,
) => {
  child.options.mode = compiler.options.mode;
  child.options.target = 'node';
  child.options.context = compiler.options.context || appDirectory;
  child.options.resolve = {
    ...compiler.options.resolve,
    fallback: {},
  };
  child.options.module = compiler.options.module;
  child.options.externalsPresets = { node: true };
  child.options.devtool = false;
  if (
    child.options.optimization &&
    typeof child.options.optimization === 'object'
  ) {
    child.options.optimization.minimize = false;
  } else {
    child.options.optimization = { minimize: false };
  }
};

const applyExternalsPlugin = (child: Compiler, compiler: Compiler) => {
  const ExternalsPlugin = compiler.rspack?.ExternalsPlugin;
  if (ExternalsPlugin) {
    new ExternalsPlugin('commonjs', [
      createExternalHandler(),
      EXTERNAL_MAPPINGS,
    ]).apply(child);
  }
};

const generateEntryCode = (docPath: string, _entryName: string): string => {
  // this entry will always resolve to "./dist/esm/document/index.mjs"
  const esmRuntimeAPI = require.resolve('@modern-js/runtime/document');

  return `import React from 'react';
import ReactDomServer from 'react-dom/server';
import Document from ${JSON.stringify(docPath)};
import { DocumentContext } from ${JSON.stringify(esmRuntimeAPI)};

// expose to global for host to consume
var g = (typeof globalThis !== 'undefined' ? globalThis : global);
g.__MODERN_DOC_RENDERERS__ = g.__MODERN_DOC_RENDERERS__ || {};

function render(documentParams) {
  var HTMLElement = React.createElement(
    DocumentContext.Provider,
    { value: documentParams },
    React.createElement(Document, null)
  );
  return ReactDomServer.renderToStaticMarkup(HTMLElement);
}

g.__MODERN_DOC_RENDERERS__[${JSON.stringify(_entryName)}] = render;

export default { render: render };`;
};

const processChildCompilation = async (
  entryName: string,
  docPath: string,
  compilation: Compilation,
  compiler: Compiler,
  appDirectory: string,
  internalDirectory: string,
): Promise<void> => {
  return new Promise<void>((resolve, reject) => {
    const outFile = path.posix.join(
      CONSTANTS.DOCUMENT_OUTPUT_DIR,
      `${CONSTANTS.HTML_OUTPUT_PREFIX}${entryName}${CONSTANTS.HTML_OUTPUT_SUFFIX}`,
    );

    const child = compilation.createChildCompiler(
      `${CONSTANTS.CHILD_COMPILER_PREFIX}${entryName}`,
      {
        filename: outFile,
        library: { type: 'commonjs2' },
      },
      [],
    );

    configureChildCompiler(child, compiler, appDirectory);
    // external react related dependencies
    applyExternalsPlugin(child, compiler);

    const entryDir = path.join(
      internalDirectory,
      CONSTANTS.DOCUMENT_OUTPUT_DIR,
    );
    const tempEntry = path.join(
      entryDir,
      `${CONSTANTS.TEMP_ENTRY_PREFIX}${entryName}.js`,
    );

    const finalize = () => {
      try {
        const EntryPlugin = compiler.rspack?.EntryPlugin;
        if (!EntryPlugin) {
          throw new Error('EntryPlugin not available');
        }

        new EntryPlugin(compiler.context, tempEntry, {
          name: `${CONSTANTS.CHILD_COMPILER_PREFIX}${entryName}`,
        }).apply(child);

        child.runAsChild(
          (
            err?: Error | null,
            _entries?: any,
            childCompilation?: Compilation,
          ) => {
            if (err) {
              logger.error(
                `Document child compiler failed for entry "${entryName}": ${err.message}`,
              );
              return reject(err);
            }
            try {
              if (!childCompilation) {
                throw new Error('Child compilation is undefined');
              }
              const asset =
                childCompilation.assets[outFile] ||
                childCompilation.getAsset?.(outFile)?.source;
              const code: string =
                typeof asset?.source === 'function'
                  ? asset.source().toString()
                  : typeof asset === 'string'
                    ? asset
                    : asset?.buffer?.().toString?.() || '';

              if (!code) {
                const compilationErrors = (childCompilation.errors || [])
                  .map(e => (e instanceof Error ? e.message : String(e)))
                  .filter(Boolean);
                const detail = compilationErrors.length
                  ? ` Child compilation errors:\n${compilationErrors.join('\n')}`
                  : '';
                const errorMsg = `Document child compiler produced empty output for entry "${entryName}". Please check your Document component for syntax errors.${detail}`;
                logger.error(errorMsg);
                reject(new Error(errorMsg));
                return;
              }

              entryName2DocCode.set(entryName, code);
              debug(
                'Document child compiler: cached injected bundle for %s',
                entryName,
              );
              resolve();
            } catch (e) {
              const err = e as Error;
              logger.error(
                `Document child compiler failed to process output for entry "${entryName}": ${err.message}`,
              );
              reject(err);
            }
          },
        );
      } catch (e) {
        const err = e as Error;
        logger.error(
          `Document child compiler failed to initialize for entry "${entryName}": ${err.message}`,
        );
        reject(err);
      }
    };

    try {
      const entryCode = generateEntryCode(docPath, entryName);
      writeDocumentEntryAtomically(tempEntry, entryCode)
        .then(finalize)
        .catch((e: unknown) => {
          const err = e as Error;
          logger.error(
            `Document child compiler failed to prepare entry file for "${entryName}": ${err.message}`,
          );
          reject(err);
        });
    } catch (e) {
      const err = e as Error;
      logger.error(
        `Document child compiler failed to create entry directory for "${entryName}": ${err.message}`,
      );
      reject(err);
    }
  });
};

export const documentPlugin = (): CliPlugin<AppTools> => ({
  name: '@modern-js/plugin-document',

  pre: ['@modern-js/plugin-analyze'],
  setup: async (
    api: Parameters<NonNullable<CliPlugin<AppTools>['setup']>>[0],
  ) => {
    class ModernJsDocumentChildCompilerPlugin {
      name = 'ModernJsDocumentChildCompilerPlugin';

      apply(compiler: Compiler) {
        compiler.hooks.make.tapPromise(
          this.name,
          async (compilation: Compilation) => {
            try {
              const { entrypoints, appDirectory, internalDirectory } =
                api.getAppContext();
              const tasks: Promise<void>[] = [];

              for (const ep of entrypoints || []) {
                const entryName = ep.entryName;
                const docPath = getDocumentByEntryName(
                  entrypoints!,
                  entryName,
                  appDirectory,
                );
                if (!docPath) continue;

                // ensure host compiler watches Document file for HMR
                compilation.fileDependencies?.add?.(docPath);

                // clear cached renderer so updated Document takes effect
                clearGlobalDocRenderer(entryName);

                tasks.push(
                  processChildCompilation(
                    entryName,
                    docPath,
                    compilation,
                    compiler,
                    appDirectory,
                    internalDirectory,
                  ),
                );
              }
              await Promise.all(tasks);
            } catch (e) {
              const err = e as Error;
              logger.error(`Document child compiler failed: ${err.message}`);
              debug('Document child compiler make hook failed: %o', e);
              throw err;
            }
          },
        );
      }
    }

    api.config(() => {
      return {
        tools: {
          bundlerChain: (
            chain: RspackChain,
            {
              isServer,
              isWebWorker,
            }: { isServer?: boolean; isWebWorker?: boolean } = {},
          ) => {
            if (isServer || isWebWorker) {
              return;
            }
            chain
              .plugin('modernjs-document-child-compiler')
              .use(ModernJsDocumentChildCompilerPlugin, []);
          },
        },
      };
    });

    const getDocParams = (params: {
      config: NormalizedConfig;
      entryName: string;
      templateParameters: Record<string, unknown>;
    }): DocumentParams => {
      const { config, templateParameters, entryName } = params;
      return {
        processEnv: process.env,
        config: {
          output: config.output,
        },
        entryName,
        templateParams: templateParameters,
      };
    };

    const loadRender = async (
      entryName: string,
      internalDirectory: string,
    ): Promise<{ renderer: (p: DocumentParams) => string }> => {
      const renderers = getGlobalDocRenderers();
      const globalRenderer = renderers[entryName];
      if (globalRenderer) {
        return { renderer: globalRenderer };
      }

      const cached = entryName2DocCode.get(entryName);
      if (!cached) {
        throw new Error(
          `Document bundle not found for entry "${entryName}". The Document component compilation may have failed.`,
        );
      }

      const filename = path.join(
        internalDirectory,
        `./${CONSTANTS.DOCUMENT_OUTPUT_DIR}/${CONSTANTS.HTML_OUTPUT_PREFIX}${entryName}${CONSTANTS.HTML_OUTPUT_SUFFIX}`,
      );

      requireFromString(cached, filename);

      const renderer = renderers[entryName];
      if (!renderer) {
        throw new Error(
          `Document renderer not found for entry "${entryName}". Please ensure your Document component exports a valid default component.`,
        );
      }

      return { renderer };
    };

    const processPartials = (
      html: string,
      entryName: string,
      partialsByEntrypoint: Record<
        string,
        { top: string[]; head: string[]; body: string[] }
      >,
    ): string => {
      const partialsContent: PartialsContent = {
        partialsTop: '',
        partialsHead: '',
        partialsBody: '',
      };

      if (partialsByEntrypoint?.[entryName]) {
        partialsContent.partialsTop =
          partialsByEntrypoint[entryName].top.join('\n');
        partialsContent.partialsHead =
          partialsByEntrypoint[entryName].head.join('\n');
        partialsContent.partialsBody =
          partialsByEntrypoint[entryName].body.join('\n');
      }

      return html
        .replace(TOP_PARTICALS_SEPARATOR, () => partialsContent.partialsTop)
        .replace(HEAD_PARTICALS_SEPARATOR, () => partialsContent.partialsHead)
        .replace(BODY_PARTICALS_SEPARATOR, () => partialsContent.partialsBody);
    };

    const extractHtmlTags = (
      htmlPlugin: HtmlRspackPlugin,
      templateParameters: Record<string, unknown>,
      keepBodyTags: boolean,
    ) => {
      const headScripts = htmlPlugin.tags.headTags
        .filter(item => item.tagName === 'script')
        .join('');
      const allBodyTags = htmlPlugin.tags.bodyTags.toString();
      // Streaming entries move the script that starts the app into body, so it
      // runs after the root node and the SSR data. Keep it at the end of body;
      // other entries keep body tags at the Scripts placeholder as before.
      const scripts = keepBodyTags ? headScripts : headScripts + allBodyTags;
      const bodyTags = keepBodyTags ? allBodyTags : '';

      const links = htmlPlugin.tags.headTags
        .filter(item => item.tagName === 'link')
        .join('');

      const metas = [
        templateParameters.meta,
        htmlPlugin.tags.headTags
          .filter(
            item =>
              item.tagName !== 'script' &&
              item.tagName !== 'link' &&
              item.tagName !== 'title',
          )
          .join(''),
      ].join('');

      const titles: string = htmlPlugin.tags.headTags
        .filter(item => item.tagName === 'title')
        .join('')
        .replace('<title>', '')
        .replace('</title>', '');

      return { scripts, bodyTags, links, metas, titles };
    };

    const processPlaceholders = (
      html: string,
      config: NormalizedConfig,
      scripts: string,
      bodyTags: string,
      links: string,
      metas: string,
      titles: string,
    ): string => {
      const { nonce } = config.security || {};

      let processedHtml = processScriptPlaceholders(html, nonce);
      processedHtml = processStylePlaceholders(processedHtml);
      processedHtml = processCommentPlaceholders(processedHtml);

      return `<!DOCTYPE html>${processedHtml}`
        .replace(DOCUMENT_META_PLACEHOLDER, () => metas)
        .replace(DOCUMENT_SSR_PLACEHOLDER, () => HTML_SEPARATOR)
        .replace(DOCUMENT_SCRIPTS_PLACEHOLDER, () => scripts)
        .replace(DOCUMENT_LINKS_PLACEHOLDER, () => links)
        .replace(
          DOCUMENT_CHUNKSMAP_PLACEHOLDER,
          () => PLACEHOLDER_REPLACER_MAP[DOCUMENT_CHUNKSMAP_PLACEHOLDER],
        )
        .replace(
          DOCUMENT_SSRDATASCRIPT_PLACEHOLDER,
          () =>
            `${PLACEHOLDER_REPLACER_MAP[DOCUMENT_SSRDATASCRIPT_PLACEHOLDER]}${bodyTags}`,
        )
        .replace(DOCUMENT_TITLE_PLACEHOLDER, () => titles);
    };

    const documentEntry = (entryName: string) => {
      const { entrypoints, internalDirectory, appDirectory } =
        api.getAppContext();

      const documentFilePath = getDocumentByEntryName(
        entrypoints,
        entryName,
        appDirectory,
      );

      if (!documentFilePath) {
        return null;
      }
      return async (templateData: HtmlTemplateData) => {
        const config = api.getNormalizedConfig();
        const {
          compilation: _compilation,
          htmlPlugin,
          rspackConfig: _rspackConfig,
          ...templateParameters
        } = templateData;
        const documentParams = getDocParams({
          config: config as NormalizedConfig,
          entryName,
          templateParameters,
        });

        let html: string;
        try {
          const { renderer } = await loadRender(entryName, internalDirectory);
          html = renderer(documentParams);
        } catch (error) {
          const err = error as Error;
          logger.error(
            `Failed to render Document for entry "${entryName}": ${err.message}`,
          );
          throw err;
        }

        debug("entry %s's document jsx rendered html: %o", entryName, html);

        const { partialsByEntrypoint } = api.getAppContext();
        html = processPartials(html, entryName, partialsByEntrypoint || {});
        if (!htmlPlugin) {
          throw new Error(
            'Failed to get HTML plugin tags from template parameters.',
          );
        }
        const { scripts, bodyTags, links, metas, titles } = extractHtmlTags(
          htmlPlugin,
          templateParameters,
          isStreamingEntry(
            config as NormalizedConfig,
            entryName,
            api.getAppContext().packageName,
          ),
        );

        return processPlaceholders(
          html,
          config as NormalizedConfig,
          scripts,
          bodyTags,
          links,
          metas,
          titles,
        );
      };
    };

    api.config(() => {
      const userConfig = api.getConfig();

      if (userConfig.tools?.htmlPlugin === false) {
        return {};
      }

      return {
        tools: {
          htmlPlugin: (options: any, entry: any) => {
            const templateContent = documentEntry(entry.entryName);

            const documentHtmlOptions = templateContent
              ? {
                  templateContent,
                  inject: false,
                }
              : {};

            return {
              ...options,
              ...documentHtmlOptions,
            };
          },
        },
      };
    });
  },
});

export default documentPlugin;
