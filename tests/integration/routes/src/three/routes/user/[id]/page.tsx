import {
  Link,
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
  if (typeof revalidate === 'string') {
    return flag;
  }
  return defaultShouldRevalidate;
};

const Page = () => {
  const { id } = useParams<'id'>();
  const data = useLoaderData() as { id: string };
  return (
    <>
      <h1 data-testid="selected-user">User {id}</h1>
      <div className="item-page">item page, param is {data.id}</div>
      <Link to="profile" aria-label="Open this user's profile">
        Open profile
      </Link>
    </>
  );
};

export default Page;
