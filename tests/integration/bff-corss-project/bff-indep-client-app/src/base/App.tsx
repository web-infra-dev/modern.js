import innerHello from '@api/index';
import { configure as innerConfigure } from '@modern-js/plugin-bff/client';
import type { AxiosRequestHeaders, Method } from 'axios';
import axios from 'axios';
import hello from 'bff-api-app/api/index';
import { configure } from 'bff-api-app/runtime';
import { useEffect, useState } from 'react';

configure({
  setDomain: () => process.env.MODERN_BFF_API_ORIGIN!,
});

innerConfigure({
  async request(...[url, params]: Parameters<typeof fetch>) {
    const response = await axios({
      url: String(url),
      method: params?.method as Method,
      data: params?.body,
      headers: params?.headers as AxiosRequestHeaders,
    });
    return response.data;
  },
});

const App = () => {
  const [remoteMessage, setRemoteMessage] = useState('Loading…');
  const [localMessage, setLocalMessage] = useState('Loading…');

  useEffect(() => {
    hello().then(
      response => setRemoteMessage(response.message),
      () => setRemoteMessage('Could not load the producer greeting'),
    );
    innerHello().then(
      response => setLocalMessage(response.message),
      () => setLocalMessage('Could not load the local greeting'),
    );
  }, []);

  return (
    <>
      <div className="hello">hello：{remoteMessage}</div>
      <div className="inner-hello">inner-hello：{localMessage}</div>
    </>
  );
};

export default App;
