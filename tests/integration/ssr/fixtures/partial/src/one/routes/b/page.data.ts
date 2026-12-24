export const loader = () =>
  `PageB Data (${typeof document === 'undefined' ? 'server' : 'browser'})`;
