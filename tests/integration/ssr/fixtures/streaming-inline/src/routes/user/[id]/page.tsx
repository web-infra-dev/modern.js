import { RuntimeContext } from '@modern-js/runtime';
import { Await, useLoaderData } from '@modern-js/runtime/router';
import { Suspense, use, useEffect, useState } from 'react';

export interface User {
  name: string;
  age: number;
}

interface Data {
  account: string;
  data: User;
}

function UserDetails({ user }: { user: User }) {
  const [ready, setReady] = useState(false);
  const [selected, setSelected] = useState('');
  const { requestContext } = use(RuntimeContext);
  const region = requestContext?.request.headers['x-account-region'];
  useEffect(() => setReady(true), []);

  return (
    <>
      <p id="data">
        {user.name}-{user.age}
      </p>
      <button
        type="button"
        disabled={!ready}
        onClick={() => setSelected(`${user.name} / ${region ?? 'Unknown'}`)}
      >
        Select account
      </button>
      <output aria-label="Selected account">{selected}</output>
    </>
  );
}

export default function Page() {
  const { account, data } = useLoaderData() as Data;

  return (
    <main>
      <h1>{account}</h1>
      <Suspense fallback={<div id="loading">Loading user data</div>}>
        <Await resolve={data}>
          {(user: User) => <UserDetails user={user} />}
        </Await>
      </Suspense>
    </main>
  );
}
