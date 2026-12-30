'use client';
import { Outlet } from '@modern-js/runtime/router';
import { Suspense, useEffect, useState } from 'react';
import UserData from './UserData';
import './layout.css';

export default function UserLayout({ loaderData }: { loaderData: any }) {
  const { user, Profile } = loaderData;
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  return (
    <div className="user-layout" data-hydrated={hydrated}>
      user layout
      <section aria-label="User profile">
        {Profile}
        <Suspense fallback={<div>Loading...</div>}>
          <UserData userData={user} />
        </Suspense>
      </section>
      <Outlet />
    </div>
  );
}
