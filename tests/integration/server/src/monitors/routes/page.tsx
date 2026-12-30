import { Link, useLoaderData } from '@modern-js/runtime/router';
import React, { useEffect, useState } from 'react';

function App() {
  const data = useLoaderData() as { exist: boolean; report: string };
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);

  return (
    <div>
      <div id="indexSign">
        monitors exist in page index: {data.exist ? 1 : 0}
      </div>
      <p id="current-report">Viewing report: {data.report}</p>
      <div>
        <Link
          to={`/user?report=${encodeURIComponent(data.report)}`}
          id="toUser"
          data-ready={ready}
        >
          To Next Page
        </Link>
      </div>
    </div>
  );
}

export default App;
