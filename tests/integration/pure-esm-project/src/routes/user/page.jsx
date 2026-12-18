import { Link } from '@modern-js/runtime/router';
import { useEffect, useState } from 'react';

export default () => {
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);

  return (
    <div>
      Hello User
      <Link to="/?name=modernjs" id="home-btn" data-hydrated={hydrated}>
        To Home Page
      </Link>
    </div>
  );
};
