import { useState } from 'react';
import { ProducerUpdateControls } from '../components/ProducerUpdateControls';

export default function IndexPage() {
  const [run, setRun] = useState(0);
  const multiEntry = process.env.MF_LAB_MULTI_ENTRY === '1';
  const query = new URLSearchParams({
    render: 'ssr',
    data: 'local',
    target: 'provider/Weather',
    labFrame: '1',
  });
  if (multiEntry) query.set('static', '1');
  return (
    <main>
      <h1>Module Federation SSR Fixture</h1>
      <ProducerUpdateControls
        scenario="ordinary"
        onUpdate={() => setRun(value => value + 1)}
        verifyURL={`/weather?${query}`}
      />
      <iframe
        key={run}
        data-testid="ssr-frame"
        title="SSR"
        src={`/weather?${query}&run=${run}`}
      />
    </main>
  );
}
