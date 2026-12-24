import { RuntimeContext } from '@modern-js/runtime';
import { useLoaderData } from '@modern-js/runtime/router';
import { use, useState } from 'react';

export default function Page() {
  const { requestContext } = use(RuntimeContext);
  const [headers, setHeaders] = useState('');
  const data = useLoaderData() as
    | {
        method: string;
        header: string | null;
        aborted: boolean;
      }
    | undefined;
  if (!data) return <div>No loader result</div>;
  return (
    <>
      <div id="loader-result">{`loader-result:${data.method}:${data.header}:${data.aborted}`}</div>
      <button
        type="button"
        onClick={() =>
          setHeaders(JSON.stringify(requestContext.request.headers ?? {}))
        }
      >
        Show request headers
      </button>
      <output>{headers}</output>
    </>
  );
}
