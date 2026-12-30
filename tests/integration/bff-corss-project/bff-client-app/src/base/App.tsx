import hello from 'bff-api-app/api/index';
import { useEffect, useState } from 'react';

const App = () => {
  const [message, setMessage] = useState('Loading…');
  useEffect(() => {
    hello().then(
      response => setMessage(response.message),
      () => setMessage('Could not load the mounted greeting'),
    );
  }, []);
  return <div className="hello">{message}</div>;
};

export default App;
