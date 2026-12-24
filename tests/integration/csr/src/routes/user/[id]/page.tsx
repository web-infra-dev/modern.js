import {
  type ShouldRevalidateFunction,
  useLoaderData,
  useParams,
} from '@modern-js/runtime/router';

export const shouldRevalidate: ShouldRevalidateFunction = ({
  nextUrl,
  defaultShouldRevalidate,
}) => {
  const revalidate = nextUrl.searchParams.get('revalidate');
  const flag = revalidate !== 'false';
  if (revalidate) {
    return flag;
  }
  return defaultShouldRevalidate;
};

const Page = () => {
  const { id } = useParams();
  const data = useLoaderData() as { record: string } | undefined;
  return (
    <>
      <h2>User {id}</h2>
      <p className="item-page">Loaded user: {data?.record ?? 'unavailable'}</p>
    </>
  );
};

export default Page;
