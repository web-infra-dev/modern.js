import { Await, useLoaderData } from '@modern-js/runtime/router';
import { Suspense, useEffect, useState } from 'react';

export interface User {
  name: string;
  age: number;
}

interface Data {
  data: User;
}

function UserCard({ user }: { user: User }) {
  const [ready, setReady] = useState(false);
  const [selected, select] = useState('');
  useEffect(() => setReady(true), []);

  return (
    <section>
      <div id="data">
        {user.name}-{user.age}
      </div>
      <button type="button" disabled={!ready} onClick={() => select(user.name)}>
        Select user
      </button>
      <output aria-label="Selected user">{selected}</output>
    </section>
  );
}

const Page = () => {
  const data = useLoaderData() as Data;

  return (
    <div>
      user info:
      <Suspense fallback={<div id="loading">loading user data ...</div>}>
        <Await resolve={data.data}>
          {(user: User) => <UserCard user={user} />}
        </Await>
      </Suspense>
    </div>
  );
};

export default Page;
