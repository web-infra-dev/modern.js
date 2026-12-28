import { useEffect, useState } from 'react';

const atModuleStart =
  typeof window === 'undefined' ? 'ssr' : String(window.__pre_entry_flag);

export default function Page() {
  const [value, setValue] = useState('ssr');
  useEffect(() => setValue(atModuleStart), []);
  return <div id="pre-entry-flag">{value}</div>;
}
