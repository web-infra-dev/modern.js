import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { type ActionPhase, type EarlyAction, installActions } from './actions';

const useCommit = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/**
 * Bind one intent to one DOM node. Spread scopeProps on a persistent container
 * (or a form), fieldProps on an uncontrolled text field or plaintext editing host, and
 * buttonProps on a button. The form's submit event is also supported.
 */
export function useEarlyAction<T = void>(options: EarlyAction<T>) {
  const [phase, setPhase] = useState<ActionPhase>('idle');
  const root = useRef<HTMLElement | null>(null);
  const ref = useCallback((element: HTMLElement | null) => {
    root.current = element;
  }, []);

  // Never publish callbacks from a speculative render. In a client-only app
  // or with a blocked head script the same listeners start on first commit.
  useCommit(() => {
    if (root.current) {
      return installActions().bind(root.current, {
        ...options,
        onAction: options.onAction as EarlyAction<unknown>['onAction'],
        notify: setPhase,
      });
    }
    return undefined;
  });

  const snapshot = useCallback(() => {
    return root.current ? installActions().snapshot(root.current) : undefined;
  }, []);
  const cancel = useCallback(() => {
    if (root.current) {
      installActions().cancel(root.current);
    }
  }, []);
  const request = useCallback(() => {
    if (root.current) {
      installActions().request(root.current);
    }
  }, []);

  return {
    phase,
    snapshot,
    request,
    cancel,
    scopeProps: {
      ref,
      'data-modern-action': options.scope,
      'data-modern-enter': options.enter,
      'data-modern-paste-files': options.onPasteFiles ? '' : undefined,
    },
    fieldProps: { 'data-modern-field': '' },
    buttonProps: { type: 'button' as const, 'data-modern-button': '' },
    cancelProps: { type: 'button' as const, 'data-modern-cancel': '' },
    pendingProps: {
      'data-modern-pending': '',
      role: 'status',
      hidden: phase !== 'pending',
      // The head script can reveal this one element before hydration.
      suppressHydrationWarning: true,
    },
  };
}
