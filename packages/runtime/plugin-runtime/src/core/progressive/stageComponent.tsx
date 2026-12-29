import React, {
  type ComponentPropsWithRef,
  type ComponentType,
  type ForwardRefExoticComponent,
  type ReactElement,
  type ReactNode,
  Suspense,
  forwardRef,
  isValidElement,
  lazy,
} from 'react';
import { NoSSR } from '../server/react/nossr';
import { Stage } from './Stage';
import type { HydrationTrigger, RenderTrigger } from './schedule';

export type StageHydrateOn =
  'load' | 'idle' | 'viewport' | 'interaction' | 'manual' | 'never' | boolean;

export type StageRenderOn = 'immediate' | 'idle' | 'viewport' | boolean;

export type StagePrefetch =
  'critical' | 'visible' | 'interactive' | 'idle' | 'viewport' | 'interaction';

export type StageClientCode = 'fallback' | 'omit';

export interface StageComponentOptions {
  /** When to hydrate server-rendered markup. `'load'` equals `true`. */
  hydrateOn?: StageHydrateOn;
  /** When to mount when no server markup exists (CSR / client navigation). `'immediate'` equals `true`. */
  renderOn?: StageRenderOn;
  /** Optional resource stage used to prefetch the split chunk ahead of hydration. */
  prefetch?: StagePrefetch;
  /** Set `false` for client-only components (e.g. modals). Server build omits the import completely. */
  ssr?: boolean;
  /**
   * Controls client bundle strategy when `hydrateOn: 'never'`:
   * - `'fallback'` (default): keeps an async fallback chunk so CSR remounts or hydration fallbacks still render (0 bytes downloaded on initial SSR visit).
   * - `'omit'`: erases client component JS completely; only valid for non-remounted Stream SSR static shells.
   */
  clientCode?: StageClientCode;
  /** Legal host element tag for the `<Stage>` or `<NoSSR>` boundary. */
  as?: keyof HTMLElementTagNameMap;
  /** Optional name for imperative `stage.hydrate(name)` activation. */
  name?: string;
  /** Fallback hydration timeout in milliseconds (ignored when `hydrateOn` is `'never'` or `false`). */
  timeout?: number;
  /** Suspense / NoSSR fallback shown while the client chunk loads. */
  fallback?: ReactElement | string | null;
}

export type StageComponentLoader<T extends ComponentType<any>> = () => Promise<
  { default: T } | T
>;

function normalizeHydrateOn(
  value: StageHydrateOn | undefined,
): HydrationTrigger {
  if (value === undefined || value === 'load') {
    return true;
  }
  return value;
}

function normalizeRenderOn(value: StageRenderOn | undefined): RenderTrigger {
  if (value === undefined || value === 'immediate') {
    return true;
  }
  return value;
}

const EVENT_PROP_PATTERN = /^on[A-Z]/;
const warnedNeverComponents = new WeakSet<object>();

function inspectElementForEvents(node: ReactNode, depth = 0): string | null {
  if (depth > 8 || node == null || typeof node !== 'object') {
    return null;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = inspectElementForEvents(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (isValidElement(node)) {
    const props = node.props as Record<string, unknown> | null;
    if (props) {
      for (const key of Object.keys(props)) {
        if (EVENT_PROP_PATTERN.test(key) && typeof props[key] === 'function') {
          return key;
        }
      }
      if (props.children !== undefined) {
        return inspectElementForEvents(props.children as ReactNode, depth + 1);
      }
    }
  }
  return null;
}

function warnInvalidNeverConfig(options: StageComponentOptions): void {
  if (process.env.NODE_ENV === 'production') {
    return;
  }
  if (options.ssr === false && options.hydrateOn !== undefined) {
    console.warn(
      '[Modern.js stage] `hydrateOn` has no effect when `ssr: false` is set. Use `renderOn` instead.',
    );
  }
  if (options.clientCode === 'omit' && options.hydrateOn !== 'never') {
    console.warn(
      '[Modern.js stage] `clientCode: "omit"` only applies when `hydrateOn: "never"` is set.',
    );
  }
}

/**
 * Dev-only runtime boundary guard for `hydrateOn: 'never'` components.
 * Catches indirect event handlers or interactive children that single-file
 * static AST analysis cannot prove.
 */
function DevNeverGuard<T extends ComponentType<any>>({
  Comp,
  compProps,
  forwardedRef,
}: {
  Comp: T;
  compProps: Record<string, unknown>;
  forwardedRef: unknown;
}) {
  const rendered =
    typeof Comp === 'function' &&
    !(Comp.prototype && Comp.prototype.isReactComponent)
      ? (Comp as (p: unknown, r?: unknown) => ReactNode)(
          compProps,
          forwardedRef,
        )
      : React.createElement(Comp as any, { ...compProps, ref: forwardedRef });

  if (
    process.env.NODE_ENV !== 'production' &&
    typeof Comp === 'function' &&
    !warnedNeverComponents.has(Comp)
  ) {
    const eventProp = inspectElementForEvents(rendered);
    if (eventProp) {
      warnedNeverComponents.add(Comp);
      const label =
        (Comp as { displayName?: string; name?: string }).displayName ||
        Comp.name ||
        'Anonymous';
      console.warn(
        `[Modern.js stage] Component "${label}" is configured with hydrateOn: "never" but rendered an interactive prop "${eventProp}". Event handlers will never attach in streaming SSR.`,
      );
    }
  }
  return <>{rendered}</>;
}

/**
 * Pure-runtime implementation of `stage.component(loader, options)`.
 *
 * In production/dev builds with `@modern-js/app-tools`, the independent SWC
 * stage macro loader rewrites calls to dual-target generated templates for
 * Server, Client, `ssr: false`, and `hydrateOn: 'never'`. In non-bundled
 * environments (Jest, Vitest, Storybook), this runtime fallback works out of
 * the box with full `React.lazy` + `<Stage>` / `<NoSSR>` semantics.
 */
export function createStageComponent<T extends ComponentType<any>>(
  loader: StageComponentLoader<T>,
  options: StageComponentOptions = {},
): ForwardRefExoticComponent<ComponentPropsWithRef<T>> {
  warnInvalidNeverConfig(options);

  const hydrateOn = normalizeHydrateOn(options.hydrateOn);
  const renderOn = normalizeRenderOn(options.renderOn);
  const isClientOnly = options.ssr === false;
  const fallback = options.fallback ?? null;

  const LazyComp = lazy(() =>
    Promise.resolve(loader()).then(mod =>
      mod && typeof mod === 'object' && 'default' in mod
        ? (mod as { default: T })
        : { default: mod as T },
    ),
  );

  const StageComponent = forwardRef<unknown, any>((props, ref) => {
    if (isClientOnly) {
      return (
        <NoSSR
          as={options.as}
          renderOn={renderOn}
          fallback={fallback ?? undefined}
        >
          <Suspense fallback={fallback}>
            {React.createElement(LazyComp as ComponentType<any>, {
              ...props,
              ref,
            })}
          </Suspense>
        </NoSSR>
      );
    }

    return (
      <Stage
        as={options.as}
        name={options.name}
        hydrateOn={hydrateOn}
        renderOn={renderOn}
        timeout={options.timeout}
      >
        <Suspense fallback={fallback}>
          {React.createElement(LazyComp as ComponentType<any>, {
            ...props,
            ref,
          })}
        </Suspense>
      </Stage>
    );
  });

  StageComponent.displayName = options.name
    ? `StageComponent(${options.name})`
    : 'StageComponent';

  return StageComponent as unknown as ForwardRefExoticComponent<
    ComponentPropsWithRef<T>
  >;
}

/**
 * Internal Server Target helper emitted by the SWC stage macro loader.
 * Renders the exact same `<Stage>` + `<Suspense>` host structure as the client
 * to guarantee zero structural hydration mismatch.
 */
export function __stageServerComponent<T extends ComponentType<any>>(
  Comp: T,
  options: StageComponentOptions = {},
): ForwardRefExoticComponent<ComponentPropsWithRef<T>> {
  warnInvalidNeverConfig(options);

  const hydrateOn = normalizeHydrateOn(options.hydrateOn);
  const renderOn = normalizeRenderOn(options.renderOn);
  const fallback = options.fallback ?? null;
  const checkNever =
    process.env.NODE_ENV !== 'production' && hydrateOn === 'never';

  const ServerStageComponent = forwardRef<unknown, any>((props, ref) => (
    <Stage
      as={options.as}
      name={options.name}
      hydrateOn={hydrateOn}
      renderOn={renderOn}
      timeout={options.timeout}
    >
      <Suspense fallback={fallback}>
        {checkNever ? (
          <DevNeverGuard Comp={Comp} compProps={props} forwardedRef={ref} />
        ) : (
          React.createElement(Comp as any, { ...props, ref })
        )}
      </Suspense>
    </Stage>
  ));

  ServerStageComponent.displayName = options.name
    ? `StageServerComponent(${options.name})`
    : 'StageServerComponent';

  return ServerStageComponent as unknown as ForwardRefExoticComponent<
    ComponentPropsWithRef<T>
  >;
}

/**
 * Internal Server Target helper emitted by the SWC stage macro loader when
 * `ssr: false` is configured. Never imports the browser-only component module.
 */
export function __stageNoSSRServerComponent(
  options: StageComponentOptions = {},
): ForwardRefExoticComponent<any> {
  warnInvalidNeverConfig(options);
  const renderOn = normalizeRenderOn(options.renderOn);
  const fallback = options.fallback ?? undefined;

  const ServerNoSSRComponent = forwardRef<unknown, any>(() => (
    <NoSSR as={options.as} renderOn={renderOn} fallback={fallback}>
      {null}
    </NoSSR>
  ));

  ServerNoSSRComponent.displayName = options.name
    ? `StageNoSSRServer(${options.name})`
    : 'StageNoSSRServer';

  return ServerNoSSRComponent;
}

/**
 * Internal Client Target helper emitted by the SWC stage macro loader when
 * `hydrateOn: 'never'` and `clientCode: 'omit'` are explicitly configured.
 * Zero component JS is imported on the client.
 */
export function __stageOmitClientComponent(
  options: StageComponentOptions = {},
): ForwardRefExoticComponent<any> {
  const OmitClientComponent = forwardRef<unknown, any>(() => (
    <Stage as={options.as} name={options.name} hydrateOn="never">
      {null}
    </Stage>
  ));

  OmitClientComponent.displayName = options.name
    ? `StageOmitClient(${options.name})`
    : 'StageOmitClient';

  return OmitClientComponent;
}
