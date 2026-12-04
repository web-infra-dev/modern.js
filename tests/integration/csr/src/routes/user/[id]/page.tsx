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
  const data = useLoaderData() as { id: string };
  return (
    <>
      <h2>User {id}</h2>
      <p className="item-page">Loaded user: {data.id}</p>
    </>
  );
};

export default Page;
