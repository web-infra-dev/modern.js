import { RuntimeContext } from '@modern-js/runtime';
import { BrowserRouter, Route, Routes } from '@modern-js/runtime/router';
import { useContext, useRef } from 'react';

function About() {
  const { initialData } = useContext(RuntimeContext);
  const sourceOnFirstRender = useRef(initialData?.source);
  return (
    <main>
      <h1>About</h1>
      <p>Initial data: {String(sourceOnFirstRender.current ?? 'Missing')}</p>
    </main>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route
          index
          element={
            <main>
              <h1>Home</h1>
            </main>
          }
        />
        <Route path="about" element={<About />} />
      </Routes>
    </BrowserRouter>
  );
}
