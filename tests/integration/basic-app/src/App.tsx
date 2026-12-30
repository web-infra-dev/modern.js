import './App.css';

// Public references can be inlined even when there is no browser `process`.
// Read the reference first so the absence of that global can't hide a leak.
function optionalEnv(read: () => string | undefined) {
  try {
    return read();
  } catch (error) {
    if (error instanceof ReferenceError && typeof process === 'undefined') {
      return undefined;
    }
    throw error;
  }
}

const App = () => (
  <div className="container">
    <main>
      <h1>Basic app home</h1>
      <p className="description">
        Get started by editing <code className="code">src/App.tsx</code>
      </p>
      <div className="grid">
        <a href="https://modernjs.dev/docs/start" className="card">
          <h2>Quick Start</h2>
        </a>
        <a href="https://modernjs.dev/docs/guides" className="card">
          <h2>Handbook</h2>
        </a>
        <a href="https://modernjs.dev/docs/apis" className="card">
          <h2>API Reference </h2>
        </a>
      </div>
    </main>
    <dl aria-label="Client environment">
      {Object.entries({
        NODE_ENV: process.env.NODE_ENV,
        MODERN_TEST_VAR: process.env.MODERN_TEST_VAR,
        MODERN_LOCAL_VAR: optionalEnv(() => process.env.MODERN_LOCAL_VAR),
        MODERN_DEV_ONLY: optionalEnv(() => process.env.MODERN_DEV_ONLY),
        MODERN_PROD_ONLY: optionalEnv(() => process.env.MODERN_PROD_ONLY),
        BASIC_APP_PRIVATE: optionalEnv(() => process.env.BASIC_APP_PRIVATE),
      }).map(([name, value]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>{value ?? 'not set'}</dd>
        </div>
      ))}
    </dl>
    <footer className="footer">
      <a href="https://modernjs.dev" target="_blank" rel="noopener noreferrer">
        Powered by Modern.js
      </a>
    </footer>
  </div>
);

export default App;
