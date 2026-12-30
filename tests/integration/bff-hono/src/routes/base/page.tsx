import hello, { post, postHello, getHello, getImage } from '@api/lambda/index';
import { useEffect, useState } from 'react';

const Page = () => {
  const [message, setMessage] = useState('bff-hono');
  const [username, setUsername] = useState('username');
  const [imageUrl, setImageUrl] = useState('');

  const fetchImage = async () => {
    const response = await getImage();
    const blob = await (response as any).blob();
    const url = URL.createObjectURL(blob);
    setImageUrl(url);
  };

  useEffect(() => {
    hello().then(res => setMessage(res.message));
    postHello({
      params: {
        id: '1111',
      },
      query: {
        user: 'modern@email.com',
        ext: [{ from: '123' }],
        arr: ['1', '2'],
        obj: {
          a: '1',
        },
      },
      data: {
        message: '3333',
      },
      headers: {
        'x-header': '3333',
      },
    });

    getHello({
      query: {
        user: 'modern@email.com',
      },
    });
    fetchImage();
  }, []);

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = new FormData(event.currentTarget).get('username');
    const params = new URLSearchParams({ username: String(name) });
    const result = await post({ formUrlencoded: params.toString() });
    setUsername(result.confirmation);
  };

  return (
    <div>
      <div className="hello">{message}</div>
      <form onSubmit={submit}>
        <label>
          Username <input name="username" />
        </label>
        <button type="submit">Submit</button>
      </form>
      <output className="username">{username}</output>
      <img
        src={imageUrl}
        alt=""
        className="captcha-img"
        onError={e => {
          console.error('error', e);
        }}
      />
    </div>
  );
};

export default Page;
