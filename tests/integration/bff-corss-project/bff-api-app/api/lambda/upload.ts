import { Api, Upload } from '@modern-js/plugin-bff/server';
import { z } from 'zod';

const FileSchema = z.object({
  images: z.file(),
  params: z.string(),
});

export const upload = Api(
  Upload('/upload', FileSchema),
  async ({ formData }) => {
    return {
      data: {
        code: 0,
        file_name: formData.images.name,
        size: formData.images.size,
        from: 'bff-api-app',
        params: JSON.parse(formData.params),
      },
    };
  },
);
