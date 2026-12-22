import React from 'react';
import tw from 'twin.macro';

const ConfigTest = () => {
  const DirectColorDiv = tw.div`w-[200px] h-[50px] bg-yellow-300`;

  return (
    <DirectColorDiv role="img" aria-label="Macro swatch">
      Macro swatch
    </DirectColorDiv>
  );
};

export default ConfigTest;
