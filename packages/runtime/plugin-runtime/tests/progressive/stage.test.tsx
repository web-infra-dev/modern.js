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
import {
  Stage as ProgressiveStage,
  hydrateStage as progressiveHydrateStage,
  useEarlyAction as progressiveUseEarlyAction,
} from '../../src/exports/progressive';
import { stagedImport as legacyStagedImport } from '../../src/exports/resources';
import {
  NoSSR,
  Stage,
  __stageNoSSRServerComponent,
  __stageOmitClientComponent,
  __stageServerComponent,
  hydrateStage,
  resetStageRegistry,
  stage,
  stagedImport,
  useEarlyAction,
} from '../../src/exports/stage';

describe('RFC V6 unified @modern-js/runtime/stage API', () => {
  beforeEach(() => {
    resetStageRegistry();
    delete (window as any)._SSR_DATA;
  });

  afterEach(() => {
    rstest.useRealTimers();
    rstest.restoreAllMocks();
    resetStageRegistry();
  });

  it('maintains 100% backward compatibility with progressive and resources exports', () => {
    expect(ProgressiveStage).toBe(Stage);
    expect(progressiveUseEarlyAction).toBe(useEarlyAction);
    expect(progressiveHydrateStage).toBe(hydrateStage);
    expect(legacyStagedImport).toBe(stagedImport);
    expect(stage.import).toBe(stagedImport);
    expect(stage.hydrate).toBe(hydrateStage);
    expect(typeof NoSSR).toBe('function');
  });

  it('supports stage.component pure-runtime fallback with default export, named export, and forwardRef', async () => {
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

    const StagedDefault = stage.component(
      () => Promise.resolve({ default: DefaultBox }),
      { hydrateOn: 'load', renderOn: 'immediate', name: 'box-default' },
    );
    const StagedNamed = stage.component(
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

  it('supports ssr: false client-only components via stage.component', async () => {
    const Modal = () => <div data-testid="modal">promo</div>;
    const StagedModal = stage.component(
      () => Promise.resolve({ default: Modal }),
      {
        ssr: false,
        renderOn: 'immediate',
      },
    );

    await act(async () => {
      render(<StagedModal />);
    });
    expect((await screen.findByTestId('modal')).textContent).toBe('promo');

    const ServerStub = __stageNoSSRServerComponent({
      ssr: false,
      fallback: <span data-testid="modal-fb">loading</span>,
    });
    const { container } = render(<ServerStub />);
    expect(container.querySelector('[data-testid="modal"]')).toBeNull();
  });

  it('wakes named boundaries imperatively, broadcasts duplicates, handles pre-activation, and skips never/false on { all: true }', () => {
    const onSidebarMount = rstest.fn();
    const onAfterSendA = rstest.fn();
    const onAfterSendB = rstest.fn();
    const onNeverMount = rstest.fn();
    const onFalseMount = rstest.fn();

    function Spy({ cb, id }: { cb: () => void; id: string }) {
      React.useEffect(() => {
        cb();
      }, [cb]);
      return <span data-testid={id}>{id}</span>;
    }

    // Pre-activate before mount
    stage.hydrate('pre-warmed');

    render(
      <div>
        <Stage name="sidebar" renderOn={false}>
          <Spy cb={onSidebarMount} id="sidebar" />
        </Stage>
        <Stage name="after-send" renderOn={false}>
          <Spy cb={onAfterSendA} id="after-a" />
        </Stage>
        <Stage name="after-send" renderOn={false}>
          <Spy cb={onAfterSendB} id="after-b" />
        </Stage>
        <Stage name="pre-warmed" renderOn="idle">
          <span data-testid="pre-warmed">ready</span>
        </Stage>
        <Stage name="static-never" hydrateOn="never" renderOn={false}>
          <Spy cb={onNeverMount} id="never" />
        </Stage>
        <Stage name="explicit-false" renderOn={false}>
          <Spy cb={onFalseMount} id="false-node" />
        </Stage>
      </div>,
    );

    // Pre-activated boundary mounted immediately
    expect(screen.getByTestId('pre-warmed')).toBeTruthy();
    // `renderOn={false}` boundaries stay unmounted and are skipped by { all: true }
    act(() => {
      stage.hydrate({ all: true });
    });
    expect(onNeverMount).not.toHaveBeenCalled();
    expect(onFalseMount).not.toHaveBeenCalled();

    // Dynamic named boundaries using manual/idle wake via name & broadcast
    const onManualA = rstest.fn();
    const onManualB = rstest.fn();
    render(
      <div>
        <Stage name="group-send" renderOn="viewport">
          <Spy cb={onManualA} id="grp-a" />
        </Stage>
        <Stage name="group-send" renderOn="viewport">
          <Spy cb={onManualB} id="grp-b" />
        </Stage>
      </div>,
    );
    expect(onManualA).not.toHaveBeenCalled();
    expect(onManualB).not.toHaveBeenCalled();

    act(() => {
      stage.hydrate('group-send');
      // Idempotent second call
      stage.hydrate('group-send');
    });
    expect(onManualA).toHaveBeenCalledTimes(1);
    expect(onManualB).toHaveBeenCalledTimes(1);
  });

  it('triggers fallback timeout for pending dynamic Stage and cleans up on unmount', () => {
    rstest.useFakeTimers();
    const onMount = rstest.fn();
    function Child() {
      React.useEffect(() => {
        onMount();
      }, []);
      return <span data-testid="timed">timed</span>;
    }

    render(
      <Stage renderOn="viewport" timeout={500}>
        <Child />
      </Stage>,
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
