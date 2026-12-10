import {
  Body,
  Comment,
  DocumentContext,
  Head,
  Html,
  Root,
  Script,
  Style,
} from '@modern-js/runtime/document';
// biome-ignore lint/style/useImportType: <explanation>
import React, { useContext } from 'react';
import AliasMessage from '../test/App';

// Render the function name so the output reveals unwanted name mangling.
function DocumentNameProbe(): null {
  return null;
}

export default function Document(): React.ReactElement {
  const { entryName, templateParams } = useContext(DocumentContext);
  const comments = (
    <>
      <Comment comment="<!-- Document: ignored fallback -->">
        {'<!-- Document: explicit comment -->'}
      </Comment>
      <Comment comment="<!-- Document: standalone prop -->" />
    </>
  );

  const inlineAssets = (
    <>
      <Style>{'body > footer { color: green; }'}</Style>
      <Script
        defer
        async
        id="document-script"
        content={() => {
          const { dataset } = document.documentElement;
          dataset.documentScriptRuns = String(
            Number(dataset.documentScriptRuns ?? 0) + 1,
          );
        }}
      />
    </>
  );

  return (
    <Html lang="zh-CN">
      <Head {...{ class: 'head' }}>
        <meta name="document-name-probe" content={DocumentNameProbe.name} />
        {inlineAssets}
        {comments}
      </Head>
      <Body {...{ dir: 'ltr' }}>
        <Root {...{ class: 'root' }}>
          <h1 role="status">Loading the application…</h1>
          <dl>
            <dt>Entry</dt>
            <dd>{entryName}</dd>
            <dt>Mount ID</dt>
            <dd>{templateParams.mountId}</dd>
            <dt>Alias message</dt>
            <dd>
              <AliasMessage />
            </dd>
          </dl>
        </Root>
        <footer>Document footer</footer>
      </Body>
    </Html>
  );
}
