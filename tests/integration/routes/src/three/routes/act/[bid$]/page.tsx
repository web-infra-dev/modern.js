import { useParams } from '@modern-js/runtime/router';

const Page = () => {
  const { bid } = useParams<'bid'>();
  return <h1 className="act">{bid ? `Activity ${bid}` : 'All activities'}</h1>;
};

export default Page;
