import ModernSandpack, {
  type ModernSandpackProps,
} from '@modern-js/sandpack-react';
import { NoSSR, useDark } from '@rspress/core/runtime';
import React, { type PropsWithChildren } from 'react';

import './index.css';

const Sandpack = (props: PropsWithChildren<ModernSandpackProps>) => {
  const dark = useDark();
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Keep children out of the forwarded props.
  const { children, files, ...otherProps } = props;
  return (
    <NoSSR>
      <ModernSandpack
        files={files}
        theme={dark ? 'dark' : 'light'}
        {...otherProps}
      />
    </NoSSR>
  );
};
export default Sandpack;
