import React, {
  type HTMLAttributes,
  type ReactNode,
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useRef,
  useMemo,
  useState,
} from 'react';
import { interacted, listen } from './activation';
import { registerStageBoundary } from './registry';
import {
  type HydrationTrigger,
  type RenderTrigger,
  markStage,
  schedule,
} from './schedule';

export type StageBoundaryProps = HTMLAttributes<HTMLElement> & {
  /** Pick a legal host in a table, list or other constrained container. */
  as?: keyof HTMLElementTagNameMap;
  /** Optional boundary name for imperative `activateStage(name)` wakeup. */
  name?: string;
  /** Only when adopting server markup. Never suppresses server rendering. */
  hydrateOn?: HydrationTrigger;
  /** Only when mounting without server markup, e.g. after client navigation. */
  renderOn?: RenderTrigger;
  /** Fallback timeout (ms) after which a pending dynamic boundary hydrates anyway. Ignored for `never` and `false`. */
  timeout?: number;
};

type InternalStageBoundaryProps = StageBoundaryProps & {
  /** Internal hook used by `stagedComponent` to bind element-stage prefetch observers onto the host DOM node. */
  _prefetchTrigger?: (element: Element | null) => void | (() => void);
};

const subscribe = () => () => {};
const client = () => false;
const server = () => true;
const useCommit = typeof window === 'undefined' ? useEffect : useLayoutEffect;

function Content({
  children,
  onReady,
}: {
  children?: ReactNode;
  onReady?: (done: null) => void;
}) {
  useCommit(() => {
    if (onReady) React.startTransition(() => onReady(null));
  }, [onReady]);
  return <>{children}</>;
}

// Resolve the lazy component without updating the parent of a dehydrated
// Suspense boundary. An urgent parent update may discard SSR nodes in React 18.
function createGate() {
  let open!: () => void;
  const ready = new Promise<{ default: typeof Content }>(resolve => {
    open = () => resolve({ default: Content });
  });
  return { View: lazy(() => ready), open };
}

/** Schedule one instance. Its first activation is permanent until unmount. */
export function StageBoundary({
  as = 'div',
  name,
  hydrateOn = true,
  renderOn = true,
  timeout,
  _prefetchTrigger,
  children,
  ...props
}: InternalStageBoundaryProps) {
  if (!React.useSyncExternalStore) {
    throw new Error(
      'StageBoundary requires React 18 or newer. Check the runtime peer dependencies.',
    );
  }
  // Latch the hydration snapshot. Client navigation in the same document
  // creates a fresh instance that uses renderOn.
  const snapshot = React.useSyncExternalStore(subscribe, client, server);
  const [fromServer] = useState(snapshot);
  const rawWhen = fromServer ? hydrateOn : renderOn;
  const when = rawWhen === 'immediate' ? true : rawWhen;
  const host = useRef<HTMLElement>(null);
  const [immediate] = useState(when === true);
  const [mounted, mount] = useState(immediate);
  const [gate] = useState(() => {
    if (!fromServer || immediate || typeof window === 'undefined') return null;
    // Keep the Suspense markup on both sides. String SSR must hydrate as
    // usual, even for `false` or `'never'`: there is no independently streamed boundary.
    if (window._SSR_DATA && window._SSR_DATA.mode !== 'stream') {
      if (process.env.NODE_ENV !== 'production') {
        console.warn(
          'StageBoundary: hydrateOn requires streaming SSR. Hydrating immediately for string SSR.',
        );
      }
      return null;
    }
    return createGate();
  });
  const activated = useRef(immediate || (fromServer && !gate));

  useEffect(() => {
    const node = host.current;
    if (!node || !_prefetchTrigger) return;
    const release = _prefetchTrigger(node);
    return () => {
      if (typeof release === 'function') {
        release();
      } else {
        _prefetchTrigger(null);
      }
    };
  }, [_prefetchTrigger]);

  useCommit(() => {
    const node = host.current;
    if (!node || activated.current) return;

    const isStaticNever = when === 'never';
    const allowGlobalWake = !isStaticNever && when !== false;

    let disposed = false;
    let cancel: (() => void) | undefined;
    let unlisten: (() => void) | undefined;
    let unregister: (() => void) | undefined;
    let timer: number | undefined;

    const cleanup = () => {
      disposed = true;
      cancel?.();
      unlisten?.();
      unregister?.();
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
    };

    function start(reason: string) {
      if (disposed || activated.current) return;
      activated.current = true;
      cleanup();
      markStage(fromServer ? 'hydrate' : 'render', reason, node?.id ?? name);
      if (gate) gate.open();
      else mount(true);
    }

    // Never-hydrate boundaries stay dehydrated on streaming SSR permanently.
    if (isStaticNever) {
      return;
    }

    // Register for imperative `activateStage(name)` / `activateStage({ all: true })`.
    unregister = registerStageBoundary(name, start, { allowGlobalWake });
    if (activated.current) {
      return cleanup;
    }

    if (when === false) {
      return cleanup;
    }

    if (gate && when !== true) {
      if (interacted(node)) {
        start('interaction');
        return cleanup;
      }
      unlisten = listen(node, () => start('interaction'));
      if (!unlisten) {
        start('unsupported');
        return cleanup;
      }
    }

    cancel = schedule(when, node, start);

    if (
      typeof timeout === 'number' &&
      Number.isFinite(timeout) &&
      timeout >= 0 &&
      when !== true &&
      !activated.current
    ) {
      timer = window.setTimeout(() => start('timeout'), timeout);
    }

    return cleanup;
  }, [as, fromServer, gate, name, timeout, when]);

  // Until hydration commits, even a parent render with identical JSX can
  // force React to discard the server nodes. Keep the server snapshot stable.
  const [initial, release] = useState(() => (gate ? { children } : null));
  const visible = initial ? initial.children : children;
  const region = useMemo(() => {
    if (!fromServer || immediate) return null;
    const View = gate ? gate.View : Content;
    return (
      <Suspense fallback={null}>
        <View onReady={gate ? release : undefined}>{visible}</View>
      </Suspense>
    );
  }, [visible, fromServer, gate, immediate]);
  const content = fromServer && !immediate ? region : mounted ? children : null;
  return React.createElement(
    as,
    {
      ...props,
      ref: host,
      // Do not invoke handlers belonging to a superseded server snapshot.
      'data-modern-updating': visible !== children ? '' : undefined,
      'data-modern-interaction':
        fromServer && !immediate && when !== 'never' ? '' : undefined,
      'data-modern-stage': name || undefined,
    },
    content,
  );
}
