// Only serverReload.test.ts installs these packages. All production builds
// of this fixture type-check the server middleware that imports them.
declare module 'dev-server-esm-only' {
  export const value: string;
}

declare module 'dev-server-esm-tla' {
  export const value: string;
}
