import { useLoaderData, useNavigate } from '@modern-js/runtime/router';
import { useEffect, useState } from 'react';

export interface User {
  name: string;
  age: number;
}

const Page = () => {
  const user = useLoaderData() as User;
  const navigate = useNavigate();
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);

  return (
    <div>
      user info:
      <div id="data">
        {user.name}-{user.age}
      </div>
      <button
        type="button"
        disabled={!ready}
        onClick={() => navigate('/user/1')}
      >
        Switch to user 1
      </button>
    </div>
  );
};

export default Page;
