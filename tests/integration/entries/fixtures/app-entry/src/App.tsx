import { RuntimeContext } from '@modern-js/runtime';
import { BrowserRouter, Route, Routes } from '@modern-js/runtime/router';
import { useContext } from 'react';

const App = () => {
  const context = useContext(RuntimeContext);
  const { initialData } = context;
  return (
    <BrowserRouter>
      <Routes>
        <Route index element={<main>index</main>} />
        <Route
          path="about"
          element={<main>about {initialData?.data as string}</main>}
        />
      </Routes>
    </BrowserRouter>
  );
};

export default App;
