import React from 'react';
import type { CSSProperties, PropsWithChildren } from 'react';
import './style.scss';

import mermaid, { type MermaidConfig } from 'mermaid';
import { useEffect, useId, useState } from 'react';
interface Props {
  style?: CSSProperties;
  title?: string;
  config?: MermaidConfig;
}
export default function Mermaid({
  style,
  children,
  title,
  config,
}: PropsWithChildren<Props>) {
  const id = useId();
  const [svg, setSvg] = useState('');
  const [renderError, setRenderError] = useState(false);

  async function renderMermaid2SVG() {
    if (typeof document === 'undefined') {
      return;
    }
    // https://github.com/mermaid-js/mermaid/blob/1b40f552b20df4ab99a986dd58c9d254b3bfd7bc/packages/mermaid/src/docs/.vitepress/theme/Mermaid.vue#L53
    const hasDarkClass = document.documentElement.classList.contains('dark');

    const mermaidConfig: MermaidConfig = {
      securityLevel: 'loose',
      startOnLoad: false,
      theme: hasDarkClass ? 'dark' : 'default',
      ...config,
    };

    try {
      mermaid.initialize(mermaidConfig);

      const { svg } = await mermaid.render(
        id.replace(/:/g, ''),
        children as string,
      );

      setSvg(svg);
      // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Keep the render error binding.
    } catch (error) {
      setRenderError(true);
    }
  }

  useEffect(() => {
    renderMermaid2SVG();
  }, [children]);
  return (
    <>
      {renderError || !svg ? null : (
        <div style={style} className="modern-mermaid">
          <h3>{title}</h3>
          <div dangerouslySetInnerHTML={{ __html: svg }} />
        </div>
      )}
    </>
  );
}
