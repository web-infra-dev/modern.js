// @ts-ignore
import { getAliasMessage } from '@aliasTest';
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

// Rendered by its function name to show the Document bundle is not minified.
function DocumentNameProbe(): null {
  return null;
}

export default function Document(): React.ReactElement {
  const {
    config: { output: htmlConfig },
    entryName,
    templateParams,
  } = useContext(DocumentContext);

  return (
    <Html {...{ fromUserDoc: true, lang: 'cn' }}>
      <Head {...{ class: 'head' }}>
        <Style>
          {`
            .logo-spin > div:last-child {
              margin-right: 0;
            }
          `}
        </Style>
        {/* comment should be render to html by Comment.children */}
        <Comment comment="!== COMMENT BY APP but inline ==">
          {'<!-- COMMENT BY APP -->'}
        </Comment>
        {/* comment should be render to html by Comment.comment */}
        <Comment comment="!== COMMENT BY APP in inline ==" />
        <link href="/ababad" />
        <meta name="document-name-probe" content={DocumentNameProbe.name} />
        <script
          dangerouslySetInnerHTML={{
            __html: `window.b = 22`,
          }}
        />
        <script
          dangerouslySetInnerHTML={{
            __html: `var a = function() {console.log('sss')}; a();`,
          }}
        />
        <Script
          defer
          async
          id="script-has-id"
          content={() => {
            console.log('this is a IIFE function');
          }}
        />
      </Head>
      <Body {...{ dir: 'ltr' }}>
        <Root {...{ class: 'root' }}>
          <h1 style={{ color: 'red' }}>以下为构建时传过来的参数：</h1>
          <h2> entryName：{entryName}</h2>
          <h2> title：{htmlConfig.title}</h2>
          <h2> rootId: {templateParams.mountId}</h2>
          <h2> props: {JSON.stringify(htmlConfig)}</h2>
          <h2> alias message: {getAliasMessage()}</h2>
        </Root>
        <h1>bottom</h1>
      </Body>
    </Html>
  );
}
