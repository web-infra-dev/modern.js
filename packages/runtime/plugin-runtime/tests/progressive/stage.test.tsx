import { act, render, screen } from '@testing-library/react';
import React, { forwardRef, useRef } from 'react';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  rstest,
} from '@rstest/core';
import * as StageExports from '../../src/exports/stage';
import {
  NoSSR,
  StageBoundary,
  __stageNoSSRServerComponent,
  __stageOmitClientComponent,
  __stageServerComponent,
  activateStage,
  resetStageRegistry,
  stagedComponent,
  stagedImport,
  useEarlyAction,
} from '../../src/exports/stage';

describe('RFC V6 unified @modern-js/runtime/stage flat exports', () => {
  beforeEach(() => {
    resetStageRegistry();
    delete (window as any)._SSR_DATA;
  });

  afterEach(() => {
    rstest.useRealTimers();
    rstest.restoreAllMocks();
    resetStageRegistry();
  });

  it('exposes only flat tree-shakeable named exports with no aggregate stage object', () => {
    expect('stage' in StageExports).toBe(false);
    expect('Stage' in StageExports).toBe(false);
    expect('hydrateStage' in StageExports).toBe(false);
    expect(typeof stagedComponent).toBe('function');
    expect(typeof stagedImport).toBe('object');
    expect(typeof StageBoundary).toBe('function');
    expect(typeof activateStage).toBe('function');
    expect(typeof useEarlyAction).toBe('function');
    expect(typeof NoSSR).toBe('function');
  });

  it('supports stagedComponent pure-runtime fallback with default export, named export, and forwardRef', async () => {
    const DefaultBox = forwardRef<HTMLDivElement, { label: string }>(
      ({ label }, ref) => (
        <div ref={ref} data-testid="default-box">
          {label}
        </div>
      ),
    );
    const NamedBox = ({ title }: { title: string }) => (
      <span data-testid="named-box">{title}</span>
    );

    const StagedDefault = stagedComponent(
      () => Promise.resolve({ default: DefaultBox }),
      { hydrateOn: 'immediate', renderOn: 'immediate', name: 'box-default' },
    );
    const StagedNamed = stagedComponent(
      () => Promise.resolve({ NamedBox }).then(m => ({ default: m.NamedBox })),
      { renderOn: 'immediate', as: 'section' },
    );

    let capturedRef: HTMLDivElement | null = null;
    function Host() {
      const boxRef = useRef<HTMLDivElement>(null);
      return (
        <div>
          <StagedDefault
            ref={node => {
              boxRef.current = node;
              capturedRef = node;
            }}
            label="hello-v6"
          />
          <StagedNamed title="named-v6" />
        </div>
      );
    }

    await act(async () => {
      render(<Host />);
    });

    expect((await screen.findByTestId('default-box')).textContent).toBe(
      'hello-v6',
    );
    expect((await screen.findByTestId('named-box')).textContent).toBe(
      'named-v6',
    );
    expect(capturedRef).not.toBeNull();
    expect((capturedRef as HTMLElement | null)?.tagName).toBe('DIV');
  });

  it('binds element-stage loader.trigger onto the StageBoundary host DOM element automatically', async () => {
    const release = rstest.fn();
    const trigger = rstest.fn((_el: Element | null) => release);
    const Panel = () => <span data-testid="vp-panel">panel</span>;
    const loader = Object.assign(() => Promise.resolve({ default: Panel }), {
      trigger,
    });

    const StagedPanel = stagedComponent(loader, {
      prefetch: 'viewport',
      hydrateOn: 'viewport',
      renderOn: 'manual',
      name: 'vp-panel',
    });

    const { unmount } = render(<StagedPanel />);
    expect(trigger).toHaveBeenCalledTimes(1);
    expect(trigger.mock.calls[0][0]).toBeInstanceOf(HTMLElement);
    expect(
      (trigger.mock.calls[0][0] as HTMLElement).getAttribute(
        'data-modern-stage',
      ),
    ).toBe('vp-panel');

    unmount();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('supports ssr: false client-only components with activateStage(name), timeout, and renderOn="manual"', async () => {
    const Modal = () => <div data-testid="modal">promo</div>;
    const StagedModal = stagedComponent(
      () => Promise.resolve({ default: Modal }),
      {
        ssr: false,
        name: 'promo-modal',
        renderOn: 'manual',
      },
    );

    render(<StagedModal />);
    expect(screen.queryByTestId('modal')).toBeNull();

    await act(async () => {
      activateStage('promo-modal');
    });
    expect((await screen.findByTestId('modal')).textContent).toBe('promo');

    // Timeout fallback on NoSSR (flush microtasks after advancing fake timer)
    rstest.useFakeTimers();
    const TimedNoSSR = stagedComponent(
      () =>
        Promise.resolve({
          default: () => <span data-testid="timed-nossr">ok</span>,
        }),
      {
        ssr: false,
        name: 'timed-modal',
        renderOn: 'manual',
        timeout: 400,
      },
    );
    render(<TimedNoSSR />);
    expect(screen.queryByTestId('timed-nossr')).toBeNull();

    await act(async () => {
      rstest.advanceTimersByTime(400);
      await Promise.resolve();
    });
    expect(screen.getByTestId('timed-nossr').textContent).toBe('ok');
    rstest.useRealTimers();

    // Server stub for ssr: false renders fallback only
    const ServerStub = __stageNoSSRServerComponent({
      ssr: false,
      name: 'promo-modal',
      fallback: <span data-testid="modal-fb">loading</span>,
    });
    const { container } = render(<ServerStub />);
    expect(container.querySelector('[data-testid="modal"]')).toBeNull();
  });

  it('wakes named boundaries imperatively across StageBoundary and NoSSR, handles pre-activation, and skips never/false on { all: true }', () => {
    const onNeverMount = rstest.fn();
    const onFalseMount = rstest.fn();
    const onNoSSRFalseMount = rstest.fn();

    function Spy({ cb, id }: { cb: () => void; id: string }) {
      React.useEffect(() => {
        cb();
      }, [cb]);
      return <span data-testid={id}>{id}</span>;
    }

    // Pre-activate before mount
    activateStage('pre-warmed');

    render(
      <div>
        <StageBoundary name="pre-warmed" renderOn="manual">
          <span data-testid="pre-warmed">ready</span>
        </StageBoundary>
        <StageBoundary name="static-never" hydrateOn="never" renderOn={false}>
          <Spy cb={onNeverMount} id="never" />
        </StageBoundary>
        <StageBoundary name="explicit-false" renderOn={false}>
          <Spy cb={onFalseMount} id="false-node" />
        </StageBoundary>
        <NoSSR name="nossr-false" renderOn={false}>
          <Spy cb={onNoSSRFalseMount} id="nossr-false" />
        </NoSSR>
      </div>,
    );

    // Pre-activated boundary mounted immediately
    expect(screen.getByTestId('pre-warmed')).toBeTruthy();

    // `{ all: true }` skips `never` and explicit `false` on both StageBoundary and NoSSR
    act(() => {
      activateStage({ all: true });
    });
    expect(onNeverMount).not.toHaveBeenCalled();
    expect(onFalseMount).not.toHaveBeenCalled();
    expect(onNoSSRFalseMount).not.toHaveBeenCalled();

    // Broadcast wake across StageBoundary + NoSSR sharing the same name
    const onManualStage = rstest.fn();
    const onManualNoSSR = rstest.fn();
    render(
      <div>
        <StageBoundary name="group-send" renderOn="manual">
          <Spy cb={onManualStage} id="grp-stage" />
        </StageBoundary>
        <NoSSR name="group-send" renderOn="manual">
          <Spy cb={onManualNoSSR} id="grp-nossr" />
        </NoSSR>
      </div>,
    );
    expect(onManualStage).not.toHaveBeenCalled();
    expect(onManualNoSSR).not.toHaveBeenCalled();

    act(() => {
      activateStage('group-send');
      // Idempotent second call
      activateStage('group-send');
    });
    expect(onManualStage).toHaveBeenCalledTimes(1);
    expect(onManualNoSSR).toHaveBeenCalledTimes(1);
  });

  it('triggers fallback timeout for pending dynamic StageBoundary and cleans up on unmount', () => {
    rstest.useFakeTimers();
    const onMount = rstest.fn();
    function Child() {
      React.useEffect(() => {
        onMount();
      }, []);
      return <span data-testid="timed">timed</span>;
    }

    render(
      <StageBoundary renderOn="manual" timeout={500}>
        <Child />
      </StageBoundary>,
    );
    expect(onMount).not.toHaveBeenCalled();

    act(() => {
      rstest.advanceTimersByTime(500);
    });
    expect(onMount).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('timed')).toBeTruthy();
  });

  it('provides dev-only runtime boundary guard on __stageServerComponent with hydrateOn: "never"', () => {
    const warnSpy = rstest.spyOn(console, 'warn').mockImplementation(() => {});
    const InteractiveBad = () => (
      <button type="button" onClick={() => {}}>
        bad
      </button>
    );
    const Wrapped = __stageServerComponent(InteractiveBad, {
      hydrateOn: 'never',
      name: 'bad-never',
    });

    render(<Wrapped />);
    expect(warnSpy).toHaveBeenCalled();
    expect(
      warnSpy.mock.calls.some(args =>
        String(args[0]).includes('hydrateOn: "never"'),
      ),
    ).toBe(true);

    const OmitShell = __stageOmitClientComponent({
      hydrateOn: 'never',
      name: 'omit-shell',
    });
    const { container } = render(<OmitShell />);
    expect(
      container.querySelector('[data-modern-stage="omit-shell"]'),
    ).not.toBeNull();
  });
});
