import { applyBaseConfig } from '../../utils/applyBaseConfig';

export default applyBaseConfig({
  source: {
    mainEntryName: 'portal',
  },
  html: {
    title: ({ entryName }) => `${entryName} | Example site`,
  },
});
