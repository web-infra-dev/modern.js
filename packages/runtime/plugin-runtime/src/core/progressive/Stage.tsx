import {
  type HTMLAttributes,
  type ReactNode,
  lazy,
  Suspense,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

/** A one-shot dependency owned by a page instance. Never shared across requests. */
export type StageSignal = {
  mark: () => void;
  subscribe: (callback: () => void) => () => void;
};

function createSignal(): StageSignal {
  let ready = false;
  const listeners = new Set<() => void>();
  return {
    mark() {
      if (ready) return;
      ready = true;
      for (const listener of listeners) listener();
      listeners.clear();
    },
    subscribe(listener) {
      if (ready) listener();
      else listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** Remount the owner for a new navigation or a different item. */
export function useStageSignal() {
  return useState(createSignal)[0];
}

type Trigger = 'initial' | 'idle' | 'viewport' | 'interaction' | boolean;
export type StageProps = HTMLAttributes<HTMLDivElement> & {
  when?: Trigger;
  /** Reserve space in the same wrapper while waiting or suspending. */
  fallback?: ReactNode;
  /** Mark the first content commit inside this stage's own Suspense boundary. */
  signal?: StageSignal;
  /** User interaction can advance an automatic trigger but never this prerequisite. */
  after?: StageSignal;
  /** Also render delayed content on the server. Boolean visibility always wins. */
  ssr?: boolean;
};

type ContentProps = {
  signal?: StageSignal;
  didHydrate?: (value: boolean) => void;
  children?: ReactNode;
};
const useCommit = typeof window === 'undefined' ? useEffect : useLayoutEffect;

function Content({ children, signal, didHydrate }: ContentProps) {
  useCommit(() => {
    signal?.mark();
  }, [signal]);
  useEffect(() => {
    didHydrate?.(true);
  }, [didHydrate]);
  return <>{children}</>;
}

// Resolve a React.lazy boundary instead of updating its parent while the
// server HTML is still dehydrated. An urgent setState there forces client
// rendering in React 18, losing the original DOM and any input in it.
function createBarrier() {
  const gate = createSignal();
  const View = lazy(
    () =>
      new Promise<{ default: typeof Content }>(resolve => {
        gate.subscribe(() => resolve({ default: Content }));
      }),
  );
  return { View, start: gate.mark };
}

function schedule(node: HTMLElement, when: Trigger, start: () => void) {
  if (when === 'idle') {
    if (typeof window.requestIdleCallback === 'function') {
      const id = window.requestIdleCallback(start, { timeout: 2000 });
      return () => window.cancelIdleCallback(id);
    }
    const id = setTimeout(start, 1);
    return () => clearTimeout(id);
  }
  if (when === 'viewport' && typeof IntersectionObserver === 'function') {
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) start();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }
  if (when !== 'interaction' && when !== false) start();
  return undefined;
}

const interactionEvents = ['pointerenter', 'pointerdown', 'focusin', 'click'];

/**
 * Delay mounting or hydration in the same React tree. Use React.lazy to keep
 * the component's own code out of the entry. Declare a fixed dependency per
 * instance. For an async business milestone call signal.mark() explicitly.
 */
export function Stage({
  when = 'initial',
  after,
  signal,
  ssr = false,
  fallback,
  children,
  ...props
}: StageProps) {
  const host = useRef<HTMLDivElement>(null);
  const automatic = typeof when !== 'boolean' && when !== 'initial';
  const initial = !after && !automatic && Boolean(when);
  const [started, setStarted] = useState(false);
  const [barrier] = useState(() =>
    ssr && !initial && typeof when !== 'boolean' ? createBarrier() : null,
  );
  // Signalling a commit is independent of adding a Suspense boundary.
  // Wrapping a synchronous control in one can detach it from the parent
  // handling early actions and cause a client render on the first edit.
  const [boundary] = useState(() => !initial || fallback !== undefined);
  const intent = useRef(false);

  useEffect(() => {
    const node = host.current;
    if (!node || started || when === false || initial) return;
    let allowed = false;
    let finished = false;
    let cancel: (() => void) | undefined;
    function start() {
      if (finished || !allowed) return;
      finished = true;
      cancel?.();
      if (barrier) barrier.start();
      else setStarted(true);
    }
    const activate = () => {
      intent.current = true;
      start();
    };
    if (automatic) {
      if (
        window.__MODERN_ACTIONS_V1__?.activated(node) ||
        node.contains(document.activeElement)
      ) {
        intent.current = true;
      }
      for (const event of interactionEvents)
        node.addEventListener(event, activate);
    }
    const arm = () => {
      allowed = true;
      if (automatic && intent.current) start();
      else cancel = schedule(node, when, start);
    };
    const unsubscribe = after ? after.subscribe(arm) : undefined;
    if (!after) arm();
    return () => {
      finished = true;
      unsubscribe?.();
      cancel?.();
      if (automatic) {
        for (const event of interactionEvents)
          node.removeEventListener(event, activate);
      }
    };
  }, [after, automatic, barrier, initial, started, when]);

  const View =
    barrier && typeof window !== 'undefined' ? barrier.View : Content;
  const region = useMemo(
    () =>
      boundary ? (
        <Suspense fallback={fallback}>
          <View signal={signal} didHydrate={barrier ? setStarted : undefined}>
            {children}
          </View>
        </Suspense>
      ) : signal ? (
        <Content signal={signal}>{children}</Content>
      ) : (
        children
      ),
    [View, barrier, boundary, children, fallback, signal],
  );
  const deferred = useDeferredValue(barrier ? region : null);
  const ready = when !== false && (initial || started);
  // Changing a visibility flag is always an explicit request to hide or show.
  const useServerHTML = barrier && when !== false;
  return (
    <div
      {...props}
      ref={host}
      data-modern-interaction={automatic && !started ? '' : undefined}
    >
      {useServerHTML ? deferred : ready ? region : fallback}
    </div>
  );
}
