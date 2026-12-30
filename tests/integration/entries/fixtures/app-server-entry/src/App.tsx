import { RouterProvider, createBrowserRouter } from '@modern-js/runtime/router';
import { useEffect } from 'react';
import { showStartupStatus } from './client-startup';
import { routes } from './routes';

const App = () => {
  useEffect(() => {
    showStartupStatus('Browser router ready');
  }, []);
  if (typeof document === 'undefined') return null;
  return <RouterProvider router={createBrowserRouter(routes)} />;
};

export default App;
