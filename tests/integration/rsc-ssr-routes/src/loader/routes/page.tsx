'use client';

import { useLoaderData } from '@modern-js/runtime/router';

import { useState } from 'react';

export default function Page() {
  const loaderData = useLoaderData() as string;
  const [showDetails, setShowDetails] = useState(false);
  return (
    <>
      <div className="root-page">{loaderData}</div>
      <button
        type="button"
        aria-expanded={showDetails}
        onClick={() => setShowDetails(!showDetails)}
      >
        Page details
      </button>
      {showDetails && <p className="home-details">Home page details</p>}
    </>
  );
}
