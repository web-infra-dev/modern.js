import { useLoaderData } from '@modern-js/runtime/router';
import { useState } from 'react';

export interface User {
  name: string;
  age: number;
}

const Page = () => {
  const user = useLoaderData() as User;
  const [showDetails, setShowDetails] = useState(false);

  return (
    <div>
      user info:
      <div id="data">
        {user.name}-{user.age}
      </div>
      <button type="button" onClick={() => setShowDetails(true)}>
        Show details
      </button>
      {showDetails && <output>{`${user.name} is ${user.age}`}</output>}
    </div>
  );
};

export default Page;
