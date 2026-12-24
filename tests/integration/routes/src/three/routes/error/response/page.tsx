import { useLoaderData } from '@modern-js/runtime/router';

export default function Page() {
  useLoaderData();
  return <h1 className="response-page">Response Page</h1>;
}
