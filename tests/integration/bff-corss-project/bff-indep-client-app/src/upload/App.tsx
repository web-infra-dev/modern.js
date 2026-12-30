import { upload } from 'bff-api-app/api/upload';
import { configure } from 'bff-api-app/runtime';
import { useEffect, useState } from 'react';

configure({
  setDomain: () => process.env.MODERN_BFF_API_ORIGIN!,
});

const App = () => {
  const [files, setFiles] = useState<FileList | null>(null);
  const [receipt, setReceipt] = useState('');
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);

  return (
    <form
      onSubmit={async event => {
        event.preventDefault();
        if (!files?.length) return;
        const { data } = await upload({
          files: {
            images: files,
            params: JSON.stringify({ album: 'A + B & C' }),
          },
        });
        setReceipt(
          `${data.from}: ${data.file_name} (${data.size} bytes), ${data.params.album}`,
        );
      }}
    >
      <label>
        File to upload{' '}
        <input
          type="file"
          disabled={!ready}
          onChange={event => setFiles(event.target.files)}
        />
      </label>
      <button type="submit" disabled={!files?.length}>
        Upload file
      </button>
      <output>{receipt}</output>
    </form>
  );
};

export default App;
