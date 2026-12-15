import type {
  AsyncPipelineHook,
  ServerContext as BaseServerContext,
  ServerPlugin as BaseServerPlugin,
  ServerPluginAPI as BaseServerPluginAPI,
  ServerPluginExtends as BaseServerPluginExtends,
} from '@modern-js/plugin';
import type { Hooks } from '@modern-js/plugin/server';
import type {
  AfterMatchContext,
  AfterRenderContext,
  AfterStreamingRenderContext,
} from '@modern-js/types';
import type { MiddlewareHandler } from 'hono';
import type { MiddlewareObj } from './base';
import type {
  APIServerStartInput,
  ServerConfig,
  WebAdapter,
  WebServerStartInput,
} from './base';

export type PrepareWebServerFn = (
  input: WebServerStartInput,
) => Promise<WebAdapter | null>;
export type PrepareApiServerFn = (
  input: APIServerStartInput,
) => Promise<MiddlewareHandler>;
export type AfterMatchFn = (ctx: AfterMatchContext) => Promise<any>;
export type AfterRenderFn = (ctx: AfterRenderContext) => Promise<any>;
export type AfterStreamingRenderContextFn = (
  ctx: AfterStreamingRenderContext,
) => Promise<AfterStreamingRenderContext>;

export type MFServiceAuthorizeOutcome =
  | void
  | Response
  | {
      /** Optional tenant / role / permission partition key mixed into the render cache key. */
      cacheScope?: string;
    };

export type MFServiceAuthorize = (
  request: Request,
) => MFServiceAuthorizeOutcome | Promise<MFServiceAuthorizeOutcome>;

export interface ServerPluginExtends extends BaseServerPluginExtends {
  config: ServerConfig;
  extendContext: {
    middlewares: MiddlewareObj[];
    renderMiddlewares: MiddlewareObj[];
    /** Internal compiler publication barrier, independent of request admission. */
    canPrepareSSRResources?: (stats: unknown) => boolean;
    ssrUpdateOwnerId?: string;
    /**
     * Optional CORS-safe authorization hook for Module Federation Service Provider endpoints.
     * Runs after CORS preflight (`OPTIONS`) and before render cache lookup; returning a `Response`
     * rejects the request with CORS headers preserved, while returning `{ cacheScope }` partitions
     * cross-user render cache entries by tenant/role.
     */
    mfServiceAuthorize?: MFServiceAuthorize;
    [key: string]: any;
  };
  extendHooks: {
    prepareWebServer: AsyncPipelineHook<PrepareWebServerFn>;
    prepareApiServer: AsyncPipelineHook<PrepareApiServerFn>;
    afterMatch: AsyncPipelineHook<AfterMatchFn>;
    afterRender: AsyncPipelineHook<AfterRenderFn>;
    afterStreamingRender: AsyncPipelineHook<AfterStreamingRenderContextFn>;
  };
}
export type ServerPlugin = BaseServerPlugin<ServerPluginExtends>;

export type ServerContext = BaseServerContext<ServerPluginExtends> &
  ServerPluginExtends['extendContext'];

export type ServerPluginHooks = Hooks<ServerPluginExtends> &
  ServerPluginExtends['extendHooks'];

export type ServerPluginAPI = BaseServerPluginAPI<ServerPluginExtends> &
  ServerPluginExtends['extendApi'];
