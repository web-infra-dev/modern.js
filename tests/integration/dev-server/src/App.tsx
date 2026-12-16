import { BrowserRouter, Link, Outlet, Route, Routes } from 'react-router-dom';

const App = () => (
  <BrowserRouter>
    <Routes>
      <Route
        path="/"
        element={
          <div>
            home
            <div>
              <Link to="/a">A</Link>
            </div>
            <div>
              <Link to="/b">B</Link>
            </div>
            <Outlet />
          </div>
        }
      />
      <Route path="/a" element={<main>A</main>} />
      <Route path="/b" element={<main>B</main>} />
    </Routes>
  </BrowserRouter>
);

export default App;
