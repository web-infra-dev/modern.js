import type { BridgeServicePolicy } from '@module-federation/bridge-react/service-node';
import type { StatsAssetResource } from '@module-federation/rsbuild-plugin/utils';
import type {
  ProjectModuleInfoOptions,
  SnapshotAssetsMode,
  moduleFederationPlugin,
} from '@module-federation/sdk';

export type ModernBridgeServicePolicy = BridgeServicePolicy & {
  /**
   * Allow pure static CSR hosts (without a Host server / BFF ingress) to request
   * the Producer's CORS-enabled Service endpoint directly.
   * @default false
   */
  direct?: boolean;
  /**
   * Browser Fetch credentials mode (for example `'include'` for cross-origin cookie authentication).
   */
  credentials?: RequestCredentials;
  /**
   * Browser-safe HTTP transport headers attached to browser Service requests.
   * Keep server-only secrets in `serviceHeaders` instead.
   */
  headers?: Record<string, string>;
};

export type ModernBridgeServices = Record<string, ModernBridgeServicePolicy>;

export interface ServicePrefetchRouteConfig {
  /** Route pattern matched against `location.pathname` (for example `'/orders/*'`, `'/orders/:id'`, `'/orders'`, `'/'`). */
  route: string;
  /** Target MF module ID (`'<remoteNameOrAlias>/<expose>'` or `'<remoteNameOrAlias>'` for root `'.'`). */
  module: string;
  /**
   * Explicit router basename sent to the Service Producer (`false` omits basename).
   * When omitted, `basename` is inferred from the matched route prefix unless `inferBasename: false` is set.
   */
  basename?: string | false;
  /** Infer `basename` from the matched route prefix (matching `createReactRemote` / Discovery routes). @default true */
  inferBasename?: boolean;
  /** Optional JSON-serializable initial business props. */
  props?: Record<string, unknown>;
  /** Optional explicit Service endpoint URL override when `window.__FEDERATION__.moduleInfo` is not pre-injected in HTML. */
  url?: string;
}

export interface ServicePrefetchOptions {
  /** Enable early CSR Service App SSR prefetching in HTML `<head>`. @default true */
  enabled?: boolean;
  /** Short-lived unclaimed prefetch TTL in milliseconds. @default 15000 */
  ttlMs?: number;
  /** Host router basename prefix stripped before matching route patterns (defaults to `'/'`). */
  routerBasename?: string;
  /** Explicit route-to-Service-App mappings. Also auto-discovers Service routes from HTML-injected `__MODERN_DISCOVERY_DATA__` / `__MF_SERVICE_ROUTES__`. */
  routes?: ServicePrefetchRouteConfig[];
}
import type { SSRApplicationOptions } from '@modern-js/server-core/node';
import type {
  ServiceProviderCorsOptions,
  ServiceProviderForwardHeaderPatterns,
  ServiceProviderForwardHeaders,
  ServiceOptions,
} from '../serviceProvider';

export type {
  ServiceProviderCorsOptions,
  ServiceProviderForwardHeaderPatterns,
  ServiceProviderForwardHeaders,
  ServiceOptions,
};

export type DiscoveryStrategy = 'matched-then-idle' | 'on-demand' | 'eager';

export type DiscoverySnapshotAssetsMode = SnapshotAssetsMode;

export interface DiscoverySnapshotOptions extends Pick<
  ProjectModuleInfoOptions,
  'assetsMode' | 'includeShared'
> {}

export interface DiscoveryOptions {
  /** Path to the runtime discovery resolver module (e.g. './src/discovery.ts'). */
  resolver?: string;
  /** Automatically install discovered routes into the current consumer Router. @default true */
  autoRoutes?: boolean;
  /** Progressive discovery strategy. @default 'matched-then-idle' */
  strategy?: DiscoveryStrategy;
  /** Snapshot slimming/projection options for SSR dehydration and client indexing. */
  snapshot?: DiscoverySnapshotOptions;
  /** Timeout in milliseconds passed to requestIdleCallback for Stage 2 background completion. @default 2000 */
  idleTimeoutMs?: number;
  /** Maximum discovery recursion depth. @default 8 */
  maxDepth?: number;
  /** Timeout in milliseconds for a discovery run. @default 15000 */
  timeoutMs?: number;
  /**
   * When `true`, reject `sid` drift with `SnapshotExpiredError`.
   * When `false` (default), adopt the latest routes/`moduleInfo` and advance `sid`.
   * @default false
   */
  strictSid?: boolean;
  /**
   * Automatically prefetch the matched remote's sync JS/CSS assets and sibling
   * `.data(.client)` loader during early runtime initialization on CSR hosts.
   * Set to `false` to disable automatic early prefetching.
   * @default true
   */
  prefetch?: boolean;
}

export interface AutoSharedOptions {
  /**
   * Share `react`, `react-dom`, and `react-dom/client` as singletons with
   * unified `requiredVersion` resolved from the project's `package.json`.
   * Applies when `autoShared` is configured as an object.
   * @default true
   */
  react?: boolean;
}

export interface PluginOptions {
  /** Optional container name when enabling built-in MF without module-federation.config.ts. */
  name?: string;
  /** Enable dynamic remote application discovery (shorthand resolver path or full options). */
  discovery?: boolean | string | DiscoveryOptions;
  /**
   * Early Module Federation runtime configuration forwarded to `ModuleFederationPlugin`.
   * Set to `false` to disable automatic early runtime injection (including when `discovery` is enabled),
   * or pass an `afterInit` module path / options object for custom early prefetch rules.
   */
  earlyRuntime?: moduleFederationPlugin.ModuleFederationPluginOptions['earlyRuntime'];
  /** Compile and publish Bridge Service exposes. Object fields are manifest metadata only. */
  service?: boolean | ServiceOptions;
  /** Browser-only policy for static CSR deployments (never put secrets here). */
  serviceBrowser?: Record<
    string,
    Pick<
      ModernBridgeServicePolicy,
      'timeoutMs' | 'direct' | 'credentials' | 'headers'
    >
  >;
  /**
   * Early CSR Service App streaming SSR prefetch configuration.
   * When enabled on a CSR Host, injects a lightweight `<head>` bootstrap that matches
   * `location.pathname` against configured or discovered Service App routes and fires
   * the streaming Service `POST` in parallel with Host JS download and initialization.
   */
  servicePrefetch?: boolean | ServicePrefetchOptions;
  config?: moduleFederationPlugin.ModuleFederationPluginOptions;
  configPath?: string;
  /**
   * Automatically set the federation optimization target from the Modern.js
   * SSR and bundler target configuration.
   * @default true
   */
  autoOptimization?: boolean;
  /**
   * Opt-in preset to automatically share React runtime packages (`react`,
   * `react-dom`, `react-dom/client`) as singletons.
   * Disabled by default (`false`) when omitted.
   * @default false
   */
  autoShared?: boolean | AutoSharedOptions;
  ssr?:
    | {
        distOutputDir?: string;
        /** Admission and drain policy used by explicit updates and development refresh. */
        application?: Partial<
          Pick<
            SSRApplicationOptions,
            | 'requestPolicy'
            | 'maxPendingRequests'
            | 'requestTimeoutMs'
            | 'drainTimeoutMs'
            | 'maxResumeConcurrency'
            | 'maxPendingUpdates'
          >
        >;
      }
    | boolean;
  fetchServerQuery?: Record<string, unknown>;
  secondarySharedTreeShaking?: boolean;
}

export type AssetFileNames = {
  statsFileName: string;
  manifestFileName: string;
};
export interface InternalModernPluginOptions {
  csrConfig?: moduleFederationPlugin.ModuleFederationPluginOptions;
  ssrConfig?: moduleFederationPlugin.ModuleFederationPluginOptions;
  workerConfig?: moduleFederationPlugin.ModuleFederationPluginOptions;
  distOutputDir: string;
  workerDistOutputDir?: string;
  edgeBridgeStreamPluginPath?: string;
  edgeServiceEntryPath?: string;
  edgeServiceEntryName?: string;
  rscServiceExposeKeys?: string[];
  rscServerAnchorPath?: string;
  originPluginOptions: PluginOptions;
  browserPlugin?: BundlerPlugin;
  nodePlugin?: BundlerPlugin;
  workerPlugin?: BundlerPlugin;
  assetFileNames: {
    node?: AssetFileNames;
    browser?: AssetFileNames;
  };
  assetResources: {
    browser?: StatsAssetResource;
    node?: StatsAssetResource;
  };
  devManifestPublication?: ReturnType<
    typeof import('../cli/devManifest').createDevManifestPublication
  >;
  devManifestReady?: boolean;
  recoverDevSSR?: () => Promise<void>;
  waitForServiceRuntimePlugins?: (compilation?: object) => Promise<void>;
  userConfig?: PluginOptions;
  enableNodeSsrCacheUpdates?: boolean;
  fetchServerQuery?: Record<string, unknown>;
  secondarySharedTreeShaking?: boolean;
}

export type BundlerPlugin = any;

export type ModuleFederationConfig = boolean | PluginOptions;

export type {
  ServiceServerOptions,
  ServiceConsumerServerOptions,
  ServiceProducerServerOptions,
} from '../server/serviceServerConfig';
