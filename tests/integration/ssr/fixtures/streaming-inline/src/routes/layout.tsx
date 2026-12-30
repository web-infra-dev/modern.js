import { RuntimeContext } from '@modern-js/runtime';
import { Link, Outlet } from '@modern-js/runtime/router';
import { use, useState } from 'react';

export default function Layout() {
  const { requestContext } = use(RuntimeContext);
  const [visitor, setVisitor] = useState('');
  return (
    <div>
      Root layout
      <button
        type="button"
        id="show-visitor"
        onClick={() =>
          setVisitor(
            String(requestContext.request.headers?.['x-visitor'] ?? ''),
          )
        }
      >
        Show visitor
      </button>
      <output>{visitor}</output>
      <div>
        <Link to="/user/1" id="user-btn">
          Go User 1
        </Link>
        <Link to="/about" id="about-btn">
          Go About
        </Link>
        <Link to="/error" id="error-btn">
          Go Error
        </Link>
        <Link to="/redirect" id="redirect-btn">
          Go Redirect
        </Link>
      </div>
      <Outlet />
    </div>
  );
}
