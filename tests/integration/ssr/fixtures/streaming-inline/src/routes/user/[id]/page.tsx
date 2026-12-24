import { Await, useLoaderData } from '@modern-js/runtime/router';
import { Suspense, useState } from 'react';

export interface User {
  name: string;
  age: number;
}

interface Data {
  data: User;
}

const Page = () => {
  const data = useLoaderData() as Data;
  const [confirmed, setConfirmed] = useState('');

  return (
    <div>
      user info:
      <Suspense fallback={<div id="loading">loading user data ...</div>}>
        <Await resolve={data.data}>
          {(user: User) => {
            return (
              <>
                <div id="data">
                  {user.name}-{user.age}
                </div>
                <button
                  type="button"
                  id="confirm-user"
                  onClick={() => setConfirmed(user.name)}
                >
                  Confirm user
                </button>
                <output id="confirmed-user">{confirmed}</output>
              </>
            );
          }}
        </Await>
      </Suspense>
    </div>
  );
};

export default Page;
