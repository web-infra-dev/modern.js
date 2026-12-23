import {
  type HTMLAttributes,
  type ReactNode,
  lazy,
  Suspense,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  type HydrationTrigger,
  type RenderTrigger,
  markStage,
  schedule,
} from './schedule';

export type StageProps = HTMLAttributes<HTMLDivElement> & {
  /** Only when adopting server markup. Never suppresses server rendering. */
  hydrateOn?: HydrationTrigger;
  /** Only when mounting without server markup, e.g. after client navigation. */
  renderOn?: RenderTrigger;
};

const subscribe = () => () => {};
const client = () => false;
const server = () => true;
const gestures = [
  'pointerdown',
  'focusin',
  'click',
  'keydown',
  'modern:activate',
];

type ContentProps = {
  host: { readonly current: HTMLElement | null };
  children?: ReactNode;
};

function Content({ children, host }: ContentProps) {
  // Run inside Suspense: a parent effect can fire before the lazy child is
  // hydrated. Passive effects also run after refs on ancestors are attached.
  useEffect(() => {
    if (host.current) window.__MODERN_ACTIONS_V1__?.commit(host.current);
  }, [host]);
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
  hydrateOn = true,
  renderOn = true,
  children,
  ...props
}: StageProps) {
  // getServerSnapshot runs on the server and during hydration. Latch it once:
  // a client navigation in the same document must use renderOn instead.
  const snapshot = useSyncExternalStore(subscribe, client, server);
  const [fromServer] = useState(snapshot);
  const when = fromServer ? hydrateOn : renderOn;
  const host = useRef<HTMLDivElement>(null);
  const [immediate] = useState(when === true);
  const [mounted, mount] = useState(immediate);
  const [gate] = useState(() =>
    fromServer && !immediate && typeof window !== 'undefined'
      ? createGate()
      : null,
  );
  const activated = useRef(immediate);

  useEffect(() => {
    const node = host.current;
    if (!node || activated.current || when === false) return;
    let disposed = false;
    let cancel: (() => void) | undefined;
    const cleanup = () => {
      disposed = true;
      cancel?.();
      for (const event of gestures) node.removeEventListener(event, interact);
    };
    function start(reason: string) {
      if (disposed || activated.current) return;
      activated.current = true;
      cleanup();
      markStage(fromServer ? 'hydrate' : 'render', reason, node?.id);
      if (gate) gate.open();
      else mount(true);
    }
    function interact() {
      start('interaction');
    }
    if (fromServer && when !== true) {
      if (
        window.__MODERN_ACTIONS_V1__?.activated(node) ||
        node.contains(document.activeElement)
      ) {
        interact();
        return;
      }
      for (const event of gestures) node.addEventListener(event, interact);
    }
    cancel = schedule(when, node, start);
    return cleanup;
  }, [fromServer, gate, when]);

  const region = useMemo(() => {
    if (!fromServer) return null;
    const View = gate ? gate.View : Content;
    const body = <View host={host}>{children}</View>;
    return immediate ? body : <Suspense fallback={null}>{body}</Suspense>;
  }, [children, fromServer, gate, immediate]);
  const deferred = useDeferredValue(region);
  return (
    <div
      {...props}
      ref={host}
      data-modern-interaction={fromServer ? '' : undefined}
    >
      {fromServer ? (immediate ? region : deferred) : mounted ? children : null}
    </div>
  );
}
