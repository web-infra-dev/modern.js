import { useLoaderData } from '@modern-js/runtime/router';
import React from 'react';

function App() {
  const data = useLoaderData() as { exist: boolean; report: string };

  return (
    <div>
      <div id="userSign">monitors exist in page user: {data.exist ? 1 : 0}</div>
      <p id="user-report">Details for report: {data.report}</p>
    </div>
  );
}

export default App;
