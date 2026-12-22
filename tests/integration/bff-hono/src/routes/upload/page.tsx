import { upload } from '@api/lambda/upload';
import { useEffect, useState } from 'react';

const Page = () => {
  const [files, setFiles] = useState<FileList | null>(null);
  const [fileName, setFileName] = useState('');
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);

  return (
    <form
      onSubmit={async event => {
        event.preventDefault();
        if (!files?.length) return;
        const response = await upload({ files: { images: files } });
        setFileName(response.data.file_name);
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
      <output>{fileName}</output>
    </form>
  );
};

export default Page;
