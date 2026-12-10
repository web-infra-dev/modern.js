import { useEffect, useRef, useState } from 'react';

type Scenario = 'ordinary' | 'bridge' | 'service';
type UpdateState = {
  mode: 'dev' | 'production';
  scenario: Scenario;
  selectedVersion: string;
  versions: { version: string; url: string }[];
  pending?: boolean;
};
type MemorySample = {
  role: string;
  pid: number;
  heapUsed: number;
  rss: number;
};
type Entry = { entry: string; runtime: number; modules: (number | null)[] };
type Observation = {
  pid: number;
  operation?: {
    version: string;
    completed: boolean;
    held: boolean;
    before: Entry[];
    after?: Entry[];
    result?: { mode: string };
    error?: string;
  };
};
type Frame = {
  id: number;
  url: string;
  policy: string;
  status?: number;
};

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, options);
  if (!response.ok) throw new Error(await response.text());
  return response.json();
}

export function ProducerUpdateControls({
  scenario,
  onUpdate,
  verifyURL,
}: {
  scenario: Scenario;
  onUpdate?: () => void;
  verifyURL?: string;
}) {
  const [state, setState] = useState<UpdateState>();
  const [selected, setSelected] = useState('v1');
  const [busy, setBusy] = useState(false);
  const [delayMs, setDelayMs] = useState(0);
  const [error, setError] = useState('');
  const [samples, setSamples] = useState<MemorySample[]>([]);
  const [rounds, setRounds] = useState(4);
  const [progress, setProgress] = useState('');
  const [observation, setObservation] = useState<Observation>();
  const [reqOpen, setReqOpen] = useState(false);
  const [policy, setPolicy] = useState('wait');
  const [frames, setFrames] = useState<Frame[]>([]);
  const nextId = useRef(0);
  const pending = useRef(new Set<AbortController>());

  useEffect(
    () => () => {
      pending.current.forEach(controller => controller.abort());
      pending.current.clear();
    },
    [],
  );

  useEffect(() => {
    if (!process.env.MF_LAB_UPDATES) return;
    void request<UpdateState>(`/_lab/update/state?scenario=${scenario}`)
      .then(next => {
        setState(next);
        setSelected(next.selectedVersion);
      })
      .catch(err => setError(String(err)));
  }, [scenario]);

  const opPending = Boolean(
    observation?.operation && !observation.operation.completed,
  );
  useEffect(() => {
    if (!process.env.MF_LAB_UPDATES || state?.mode !== 'production') return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function poll() {
      try {
        const next = await request<Observation>('/_lab/update/lab/status');
        if (!stopped) {
          setObservation(next);
          if (
            busy ||
            reqOpen ||
            (next.operation && !next.operation.completed)
          ) {
            timer = setTimeout(poll, 200);
          }
        }
      } catch {
        if (!stopped && (busy || reqOpen)) timer = setTimeout(poll, 250);
      }
    }
    void poll();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [state?.mode, busy, reqOpen, opPending]);

  async function replace(version: string) {
    const controller = new AbortController();
    pending.current.add(controller);
    const signal =
      delayMs === -1
        ? controller.signal
        : AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
    try {
      const check = await request<UpdateState>(
        `/_lab/update/state?version=${encodeURIComponent(version)}`,
        { signal },
      );
      if (check.pending) {
        await request('/_lab/update/lab/start', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ version, delayMs }),
          signal,
        });
        for (;;) {
          signal.throwIfAborted();
          const status = await request<Observation>('/_lab/update/lab/status', {
            signal,
          });
          setObservation(status);
          if (status.operation?.completed) {
            if (status.operation.error) throw new Error(status.operation.error);
            break;
          }
          await new Promise(resolve => setTimeout(resolve, 100));
        }
      }
      const next = await request<UpdateState>(
        `/_lab/update/state?version=${encodeURIComponent(version)}`,
        { signal },
      );
      setState(next);
      setSelected(next.selectedVersion);
    } finally {
      pending.current.delete(controller);
    }
  }

  async function applyUpdate() {
    setBusy(true);
    setError('');
    try {
      await replace(selected);
      if (onUpdate) {
        onUpdate();
        setBusy(false);
      } else if (reqOpen) {
        setBusy(false);
      } else {
        window.location.reload();
      }
    } catch (err) {
      setError(String(err));
      setBusy(false);
    }
  }

  async function captureMemory() {
    const result = await request<{ samples: MemorySample[] }>(
      `/_lab/update/memory?gc=1&scenario=${scenario}`,
    );
    setSamples(result.samples);
  }

  async function repeat() {
    if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > 100) return;
    setBusy(true);
    setError('');
    try {
      await captureMemory();
      const check = await request<UpdateState>('/_lab/update/state?version=v1');
      let current = check.pending ? 'v2' : 'v1';
      for (let index = 0; index < rounds; index++) {
        const version = current === 'v1' ? 'v2' : 'v1';
        setProgress(`${index + 1} / ${rounds} · ${version}`);
        await replace(version);
        const response = await fetch(verifyURL!, {
          signal: AbortSignal.timeout(30000),
        });
        const html = await response.text();
        if (!response.ok || !html.includes(`${version}:initial`))
          throw new Error(
            `Round ${index + 1} did not return ${version} SSR output`,
          );
        await captureMemory();
        current = version;
      }
      onUpdate?.();
      setProgress('Switches, SSR checks and GC completed');
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }

  function addFrame() {
    const url = new URL(
      scenario === 'ordinary'
        ? '/weather?render=ssr&data=local'
        : `/${scenario === 'bridge' ? 'bridge-ssr' : 'service'}/forecast/today`,
      location.origin,
    );
    url.searchParams.set('__labPolicy', policy);
    url.searchParams.set('labFrame', '1');
    url.searchParams.set('__labRequest', String(++nextId.current));
    if (scenario === 'ordinary' && process.env.MF_LAB_SSR_SCOPE === 'entries')
      url.searchParams.set('static', '1');
    setFrames(prev => [...prev, { id: nextId.current, url: url.href, policy }]);
  }

  if (!process.env.MF_LAB_UPDATES) return null;
  const op = observation?.operation;
  const badgeState = op?.result
    ? 'applied'
    : op?.completed
      ? 'failed'
      : op?.held
        ? 'paused'
        : 'updating';

  return (
    <section aria-label="Producer updates">
      {state?.mode === 'production' && (
        <>
          <div>
            <select
              data-testid="update-select"
              value={selected}
              disabled={busy}
              onChange={event => setSelected(event.target.value)}
            >
              {state.versions.map(({ version }) => (
                <option key={version} value={version}>
                  {version}
                </option>
              ))}
            </select>
            <select
              data-testid="update-delay"
              value={String(delayMs)}
              disabled={busy}
              onChange={event => setDelayMs(Number(event.target.value))}
            >
              <option value="0">0</option>
              <option value="1000">1000</option>
              <option value="3000">3000</option>
              <option value="5000">5000</option>
              <option value="-1">-1</option>
            </select>
            <button
              type="button"
              data-testid="update-apply"
              disabled={busy}
              onClick={applyUpdate}
            >
              Update
            </button>
            <button
              type="button"
              data-testid="update-memory"
              onClick={() =>
                captureMemory().catch(err => setError(String(err)))
              }
            >
              GC
            </button>
          </div>
          {verifyURL && (
            <div className="lab-repeat-controls">
              <input
                type="number"
                min="1"
                max="100"
                value={rounds}
                disabled={busy}
                onChange={event => setRounds(Number(event.target.value))}
              />
              <button
                type="button"
                data-testid="update-repeat"
                disabled={busy || delayMs === -1}
                onClick={repeat}
              >
                Run switches
              </button>
              <span role="status" data-testid="update-progress">
                {progress}
              </span>
            </div>
          )}
          {op && (
            <div data-testid="update-evidence">
              <strong
                className={`lab-result-badge is-${badgeState}`}
                data-testid="update-mode"
                data-state={badgeState}
              >
                {op.result
                  ? op.result.mode === 'entries'
                    ? 'Partial update'
                    : 'Application update'
                  : op.completed
                    ? 'Update failed'
                    : op.held
                      ? 'Paused'
                      : 'Updating'}
              </strong>
              {!op.completed && op.held && (
                <button
                  type="button"
                  data-testid="request-release"
                  onClick={() =>
                    void fetch('/_lab/update/lab/release', { method: 'POST' })
                  }
                >
                  Resume
                </button>
              )}
              {op.after && (
                <table data-testid="update-entry-diff">
                  <tbody>
                    {op.after.map(after => {
                      const before = op.before.find(
                        item => item.entry === after.entry,
                      );
                      const changed =
                        before?.runtime !== after.runtime ||
                        JSON.stringify(before?.modules) !==
                          JSON.stringify(after.modules);
                      return (
                        <tr
                          key={after.entry}
                          data-entry={after.entry}
                          data-changed={changed}
                        >
                          <td>{after.entry}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          )}
          <details
            data-testid="update-request-lab"
            onToggle={event => setReqOpen(event.currentTarget.open)}
          >
            <summary>Requests during updates</summary>
            {reqOpen && (
              <>
                <select
                  data-testid="request-policy"
                  value={policy}
                  onChange={event => setPolicy(event.target.value)}
                >
                  <option value="wait">wait</option>
                  <option value="csr">csr</option>
                  <option value="reject">reject</option>
                </select>
                <button
                  type="button"
                  data-testid="request-add"
                  onClick={addFrame}
                >
                  Request
                </button>
                <p
                  data-testid="request-state"
                  data-held={Boolean(op?.held && opPending)}
                >
                  {opPending ? (op?.held ? 'Paused' : 'Updating') : 'Ready'}
                </p>
                {frames.map(frame => (
                  <section
                    key={frame.id}
                    data-testid="request-frame"
                    data-policy={frame.policy}
                    data-status={frame.status || 'pending'}
                  >
                    <iframe
                      title={`Update request ${frame.id}`}
                      src={frame.url}
                      onLoad={event => {
                        const target = event.currentTarget.contentWindow;
                        if (!target || target.location.href === 'about:blank')
                          return;
                        const nav = target.performance.getEntriesByType(
                          'navigation',
                        )[0] as PerformanceNavigationTiming;
                        setFrames(prev =>
                          prev.map(item =>
                            item.id === frame.id
                              ? { ...item, status: nav.responseStatus }
                              : item,
                          ),
                        );
                      }}
                    />
                  </section>
                ))}
              </>
            )}
          </details>
        </>
      )}
      {error && (
        <p role="alert" data-testid="update-error">
          {error}
        </p>
      )}
      {samples.length > 0 && (
        <table data-testid="update-memory-table">
          <tbody>
            {samples.map(sample => (
              <tr key={sample.role}>
                <th>{sample.role}</th>
                <td>{sample.pid}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
