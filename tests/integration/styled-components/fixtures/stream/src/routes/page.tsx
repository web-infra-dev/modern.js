import styled from '@modern-js/plugin-styled-components/styled';
import { Await, useLoaderData } from '@modern-js/runtime/router';
import React, { Suspense } from 'react';

const RedDiv = styled.div`
  color: red;
`;

const Page = () => {
  const { details } = useLoaderData() as { details: Promise<string> };

  return (
    <div>
      <h1>Hello, world!</h1>
      <RedDiv id="styled-message">styled-components is working</RedDiv>
      <Suspense fallback={<p role="status">Loading details…</p>}>
        <Await resolve={details}>{(text: string) => <p>{text}</p>}</Await>
      </Suspense>
    </div>
  );
};

export default Page;
