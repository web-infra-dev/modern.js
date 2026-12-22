import hello from 'bff-api-app/api/index';
import { configure } from 'bff-api-app/runtime';
import { useLoader } from '../useLoader';

configure({ setDomain: () => window.location.origin });

const App = () => {
  const { data, loading } = useLoader(hello);
  return <div className="hello">{loading ? 'Loading…' : data?.message}</div>;
};

export default App;
