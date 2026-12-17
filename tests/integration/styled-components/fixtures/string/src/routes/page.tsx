import styled from '@modern-js/plugin-styled-components/styled';
import React from 'react';

const StyledMessage = styled.p`
  color: red;
`;

const Page = () => {
  return (
    <main style={{ color: 'black' }}>
      <h1>Hello, world!</h1>
      <StyledMessage>styled-components is working</StyledMessage>
      <p>Plain text</p>
    </main>
  );
};

export default Page;
