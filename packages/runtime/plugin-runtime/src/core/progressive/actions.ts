/** The action is local to a mounted scope. No DOM events are re-dispatched. */
export type ActionPhase =
  'idle' | 'pending' | 'running' | 'done' | 'denied' | 'failed';

type Trigger = 'button' | 'submit' | 'enter' | 'ctrl' | 'meta' | 'request';

export type EarlyAction<T = void> = {
  /** Change when the route, account or entity changes. Must match the server. */
  scope: string;
  /** false waits for a later commit. 'denied' discards the pending action. */
  when?: boolean | 'denied';
  /** Only for explicitly marked text controls. Defaults to native behavior. */
  enter?: 'enter' | 'ctrl' | 'meta';
  /** Opt in to receiving file-only pastes on the marked field. */
  onPasteFiles?: (files: File[]) => void;
  /** Optionally revalidate the text against a model after editor upgrade. */
  read?: () => string | undefined;
  onAction: (intent: {
    value: string | undefined;
    trigger: Trigger;
    resource: T;
    signal: AbortSignal;
  }) => void | Promise<void>;
  onError?: (error: unknown) => void;
} & (void extends T
  ? { prepare?: (signal: AbortSignal) => Promise<T> }
  : {
      /** Load code or data without performing the action. Can overlap with when. */
      prepare: (signal: AbortSignal) => Promise<T>;
    });

type Owner = EarlyAction<unknown> & { notify: (phase: ActionPhase) => void };

type Intent = {
  scope: string;
  url: string;
  trigger: Trigger;
  value?: string;
  controller: AbortController;
  preparing?: boolean;
  resource?: unknown;
};

type RecordState = {
  owner?: Owner;
  phase: ActionPhase;
  intent?: Intent;
  composing?: boolean;
  edited?: boolean;
  files?: File[];
  scope?: string;
};

type Actions = {
  bind: (root: HTMLElement, owner: Owner) => () => void;
  cancel: (root: HTMLElement) => void;
  request: (root: HTMLElement) => void;
  activated: (root: HTMLElement) => boolean;
  snapshot: (root: HTMLElement) => {
    phase: ActionPhase;
    composing: boolean;
    edited: boolean;
    /** Current text of the marked control, independent of the application model. */
    value: string | undefined;
  };
};

declare global {
  interface Window {
    __MODERN_ACTIONS_V1__?: Actions;
  }
}

// The CLI also serializes this function into the HTML head. Keep it free of
// imports, build-time defines, emitted helpers and application data.
export function installActions(bootstrap = false): Actions {
  if (window.__MODERN_ACTIONS_V1__) {
    return window.__MODERN_ACTIONS_V1__;
  }

  const records = new WeakMap<HTMLElement, RecordState>();
  const activated = new WeakSet<HTMLElement>();
  const marker = '[data-modern-interaction]';
  // A terminal line break in a plaintext editing host may leave an extra
  // newline for the caret. Never trim a real blank line or a pasted value.
  const terminalBreaks = new WeakSet<HTMLElement>();
  const active = new Set<HTMLElement>();
  const selector = '[data-modern-action]';

  function state(root: HTMLElement): RecordState {
    let record = records.get(root);
    if (!record) {
      record = { phase: 'idle', scope: root.dataset.modernAction };
      records.set(root, record);
    }
    return record;
  }

  function find(root: HTMLElement, part: string) {
    return Array.from(root.querySelectorAll<HTMLElement>(part)).find(
      el => el.closest(selector) === root,
    );
  }

  function read(root: HTMLElement, owner?: Owner) {
    if (owner?.read) {
      return owner.read();
    }
    const field = find(root, '[data-modern-field]');
    if (
      field instanceof HTMLTextAreaElement ||
      (field instanceof HTMLInputElement &&
        ['text', 'search'].includes(field.type))
    ) {
      return field.value;
    }
    if (field?.getAttribute('contenteditable') === 'plaintext-only') {
      const text = field.textContent ?? '';
      return terminalBreaks.has(field) && text.endsWith('\n')
        ? text.slice(0, -1)
        : text;
    }
    return undefined;
  }

  function update(root: HTMLElement, record: RecordState, phase: ActionPhase) {
    record.phase = phase;
    if (phase === 'pending' || phase === 'running') {
      if (!active.size) {
        observer.observe(document, {
          childList: true,
          subtree: true,
          attributeFilter: ['data-modern-updating'],
        });
      }
      active.add(root);
    } else {
      record.intent = undefined;
      active.delete(root);
      if (!active.size) {
        observer.disconnect();
      }
    }
    // With immediate readiness React can batch pending -> running in the
    // first commit, so the SSR hidden attribute needs explicit reconciliation.
    const status = find(root, '[data-modern-pending]');
    if (status) {
      status.hidden = phase !== 'pending';
    }
    record.owner?.notify(phase);
  }

  function cancel(root: HTMLElement, dispose = false) {
    const record = records.get(root);
    if (record?.intent && (record.phase === 'pending' || dispose)) {
      const { controller } = record.intent;
      update(root, record, 'idle');
      controller.abort();
    }
  }

  const observer = new MutationObserver(changes => {
    active.forEach(root => {
      if (!root.isConnected) {
        cancel(root, true);
      } else if (
        changes.some(
          change =>
            change.type === 'attributes' && change.target.contains(root),
        )
      ) {
        // A memoized owner need not re-bind when its stage catches up.
        drain(root, state(root));
      }
    });
  });

  function drain(root: HTMLElement, record: RecordState) {
    const { owner, intent } = record;
    if (!intent || !owner || record.phase !== 'pending') {
      return;
    }
    if (
      !root.isConnected ||
      intent.url !== location.href ||
      intent.scope !== owner.scope ||
      intent.scope !== root.dataset.modernAction ||
      record.composing
    ) {
      cancel(root);
      return;
    }
    if (root.closest('[data-modern-updating]')) return;
    if (owner.when === 'denied') {
      cancel(root);
      update(root, record, 'denied');
      return;
    }
    const fail = (error: unknown) => {
      if (record.intent === intent) {
        update(root, record, 'failed');
        record.owner?.onError?.(error);
      }
    };
    try {
      const { signal } = intent.controller;
      if (intent.preparing === undefined && owner.prepare) {
        intent.preparing = true;
        Promise.resolve(owner.prepare(signal)).then(resource => {
          if (record.intent === intent) {
            intent.resource = resource;
            intent.preparing = false;
            drain(root, record);
          }
        }, fail);
      }
      if (
        intent.preparing ||
        owner.when === false ||
        record.intent !== intent
      ) {
        return;
      }
      if (
        (intent.trigger === 'button' &&
          root.matches('button:disabled,button[aria-disabled="true"]')) ||
        read(root, owner) !== intent.value
      ) {
        cancel(root);
        return;
      }
      // Claim synchronously, before any user callback or subsequent React commit.
      update(root, record, 'running');
      Promise.resolve(
        owner.onAction({
          value: intent.value,
          trigger: intent.trigger,
          resource: intent.resource,
          signal,
        }),
      ).then(() => {
        if (record.intent === intent) {
          update(root, record, 'done');
        }
      }, fail);
    } catch (error) {
      fail(error);
    }
  }

  function request(root: HTMLElement, trigger: Trigger = 'request') {
    const record = state(root);
    const scope = root.dataset.modernAction;
    if (!root.isConnected || !scope || record.intent || record.composing) {
      return;
    }
    let value: string | undefined;
    try {
      value = read(root, record.owner);
    } catch (error) {
      update(root, record, 'failed');
      record.owner?.onError?.(error);
      return;
    }
    record.intent = {
      scope,
      trigger,
      url: location.href,
      value,
      controller: new AbortController(),
    };
    update(root, record, 'pending');
    drain(root, record);
  }

  function handle(event: Event) {
    const target = event.target;
    if (event.defaultPrevented || !(target instanceof Element)) {
      return;
    }
    const type = event.type;
    if (type === 'click' || type === 'focusin') {
      // Remember the path for boundaries whose entry has not loaded yet.
      let stage = target.closest<HTMLElement>(marker);
      while (stage) {
        activated.add(stage);
        stage = stage.parentElement?.closest<HTMLElement>(marker) ?? null;
      }
    }
    const root = target.closest<HTMLElement>(selector);
    if (!root || type === 'focusin') {
      return;
    }
    const key = event as KeyboardEvent;
    if (type === 'click') {
      const button = target.closest<HTMLButtonElement>(
        'button[data-modern-button],button[data-modern-cancel]',
      );
      if (
        button &&
        button.closest(selector) === root &&
        !button.matches(':disabled,[aria-disabled="true"]')
      ) {
        event.preventDefault();
        if (button.hasAttribute('data-modern-cancel')) {
          cancel(root);
        } else {
          request(root, 'button');
        }
      }
      return;
    }
    if (
      type === 'submit' &&
      target === root &&
      target instanceof HTMLFormElement
    ) {
      event.preventDefault();
      request(root, 'submit');
      return;
    }
    if (type === 'keydown' && key.key === 'Escape' && !key.isComposing) {
      cancel(root);
      return;
    }
    if (!target.hasAttribute('data-modern-field')) {
      return;
    }
    const record = state(root);
    if (type === 'paste' && root.hasAttribute('data-modern-paste-files')) {
      const data = (event as ClipboardEvent).clipboardData;
      if (data?.files.length && !data.getData('text/plain')) {
        event.preventDefault();
        cancel(root);
        const files = Array.from(data.files);
        if (record.owner?.onPasteFiles) {
          record.owner.onPasteFiles(files);
        } else {
          record.files = (record.files || []).concat(files);
        }
      }
    } else if (type === 'input' || type === 'compositionstart') {
      if (type === 'compositionstart') {
        record.composing = true;
      } else {
        record.edited = true;
        if (
          target instanceof HTMLElement &&
          target.getAttribute('contenteditable') === 'plaintext-only'
        ) {
          const type = (event as InputEvent).inputType;
          if (!target.textContent?.endsWith('\n')) {
            terminalBreaks.delete(target);
          } else if (type === 'insertLineBreak' || type === 'insertParagraph') {
            const selection = target.ownerDocument.getSelection();
            if (
              selection?.isCollapsed &&
              selection.focusNode &&
              target.contains(selection.focusNode)
            ) {
              const tail = target.ownerDocument.createRange();
              tail.selectNodeContents(target);
              tail.setStart(selection.focusNode, selection.focusOffset);
              if (tail.toString() === '\n') {
                terminalBreaks.add(target);
              }
            }
          }
        }
      }
      cancel(root);
    } else if (type === 'compositionend') {
      record.composing = false;
    } else if (
      type === 'keydown' &&
      key.key === 'Enter' &&
      !record.composing &&
      !key.isComposing &&
      key.keyCode !== 229 &&
      !key.shiftKey &&
      !key.altKey
    ) {
      const mode = root.dataset.modernEnter;
      if (
        (mode === 'enter' || mode === 'ctrl' || mode === 'meta') &&
        key.ctrlKey === (mode === 'ctrl') &&
        key.metaKey === (mode === 'meta')
      ) {
        event.preventDefault();
        if (!key.repeat) {
          request(root, mode);
        }
      }
    }
  }

  const types = [
    'click',
    'focusin',
    'submit',
    'paste',
    'input',
    'keydown',
    'compositionstart',
    'compositionend',
  ];
  const reset = () => active.forEach(root => cancel(root, true));
  const navigation = ['pagehide', 'popstate', 'hashchange'];
  for (const type of types) document.addEventListener(type, handle, true);
  for (const type of navigation) window.addEventListener(type, reset);
  let owners = 0;

  const actions: Actions = {
    activated: root => activated.has(root),
    snapshot(root) {
      const record = state(root);
      return {
        phase: record.phase,
        composing: Boolean(record.composing),
        edited: Boolean(record.edited),
        value: read(root),
      };
    },
    request,
    cancel: root => cancel(root),
    bind(root, owner) {
      const record = state(root);
      owners++;
      record.owner = owner;
      if (record.scope !== owner.scope) {
        cancel(root, true);
        record.scope = owner.scope;
        record.files = undefined;
        record.phase = 'idle';
        record.composing = record.edited = false;
      }
      if (record.files) {
        const { files } = record;
        record.files = undefined;
        owner.onPasteFiles?.(files);
      }
      owner.notify(record.phase);
      drain(root, record);
      return () => {
        owners--;
        if (record.owner === owner) {
          record.owner = undefined;
          // Effects can rebind immediately in StrictMode and on every commit.
          queueMicrotask(() => {
            if (!record.owner) {
              cancel(root, true);
            }
            // Only the head script has to survive between page entries.
            if (
              !bootstrap &&
              !owners &&
              window.__MODERN_ACTIONS_V1__ === actions
            ) {
              reset();
              for (const type of types)
                document.removeEventListener(type, handle, true);
              for (const type of navigation)
                window.removeEventListener(type, reset);
              delete window.__MODERN_ACTIONS_V1__;
            }
          });
        }
      };
    },
  };
  window.__MODERN_ACTIONS_V1__ = actions;
  return actions;
}
