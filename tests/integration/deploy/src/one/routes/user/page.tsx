import { Link } from '@modern-js/runtime/router';
import { useEffect, useState } from 'react';

export default () => {
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);

  return (
    <div>
      Hello User
      {ready && (
        <Link to="/?name=modernjs" id="home-btn">
          To Home Page
        </Link>
      )}
    </div>
  );
};
