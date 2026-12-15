import { applyBaseConfig } from '../../utils/applyBaseConfig';

const enableCompiler = process.env.TEST_REACT_COMPILER !== 'off';

export default applyBaseConfig({
  source: enableCompiler ? { reactCompiler: true } : {},
});
