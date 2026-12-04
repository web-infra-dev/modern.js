import { useFetcher, useLoaderData } from '@modern-js/runtime/router';

const Page = () => {
  const name = useLoaderData() as string | null;
  const fetcher = useFetcher();

  return (
    <div>
      <span>profile page</span>
      <output>{name}</output>
      <fetcher.Form method="post">
        <label>
          Profile name <input name="name" />
        </label>
        <button type="submit">Save</button>
      </fetcher.Form>
    </div>
  );
};

export default Page;
