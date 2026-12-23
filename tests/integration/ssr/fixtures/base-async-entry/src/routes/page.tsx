import { useState } from 'react';

export default function Page() {
  const [greeting, setGreeting] = useState('hello');
  return (
    <button type="button" onClick={() => setGreeting('welcome')}>
      {greeting}
    </button>
  );
}
