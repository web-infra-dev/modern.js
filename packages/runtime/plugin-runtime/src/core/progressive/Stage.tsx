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
import {
  type HydrationTrigger,
  type RenderTrigger,
  markStage,
  schedule,
} from './schedule';

export type StageProps = HTMLAttributes<HTMLElement> & {
  /** Pick a legal host in a table, list or other constrained container. */
  as?: keyof HTMLElementTagNameMap;
  /** Only when adopting server markup. Never suppresses server rendering. */
  hydrateOn?: HydrationTrigger;
  /** Only when mounting without server markup, e.g. after client navigation. */
  renderOn?: RenderTrigger;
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
export function Stage({
  as = 'div',
  hydrateOn = true,
  renderOn = true,
  children,
  ...props
}: StageProps) {
  if (!React.useSyncExternalStore) {
    throw new Error(
      'Stage requires React 18 or newer. Check the runtime peer dependencies.',
    );
  }
  // Latch the hydration snapshot. Client navigation in the same document
  // creates a fresh instance that uses renderOn.
  const snapshot = React.useSyncExternalStore(subscribe, client, server);
  const [fromServer] = useState(snapshot);
  const when = fromServer ? hydrateOn : renderOn;
  const host = useRef<HTMLElement>(null);
  const [immediate] = useState(when === true);
  const [mounted, mount] = useState(immediate);
  const [gate] = useState(() => {
    if (!fromServer || immediate || typeof window === 'undefined') return null;
    // Keep the Suspense markup on both sides. String SSR must hydrate as
    // usual, even for false: there is no independently streamed boundary.
    if (window._SSR_DATA && window._SSR_DATA.mode !== 'stream') {
      if (process.env.NODE_ENV !== 'production') {
        console.warn(
          'Stage: hydrateOn needs streaming SSR. Hydrating immediately for string SSR.',
        );
      }
      return null;
    }
    return createGate();
  });
  const activated = useRef(immediate || (fromServer && !gate));

  useCommit(() => {
    const node = host.current;
    if (!node || activated.current || when === false) return;
    let disposed = false;
    let cancel: (() => void) | undefined;
    let unlisten: (() => void) | undefined;
    const cleanup = () => {
      disposed = true;
      cancel?.();
      unlisten?.();
    };
    function start(reason: string) {
      if (disposed || activated.current) return;
      activated.current = true;
      cleanup();
      markStage(fromServer ? 'hydrate' : 'render', reason, node?.id);
      if (gate) gate.open();
      else mount(true);
    }
    if (gate && when !== true) {
      if (interacted(node)) {
        start('interaction');
        return;
      }
      unlisten = listen(node, () => start('interaction'));
      if (!unlisten) {
        start('unsupported');
        return;
      }
    }
    cancel = schedule(when, node, start);
    return cleanup;
  }, [as, fromServer, gate, when]);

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
      'data-modern-interaction': fromServer && !immediate ? '' : undefined,
    },
    content,
  );
}
