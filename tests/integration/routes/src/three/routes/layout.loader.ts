export default () =>
  Response.json(
    { message: 'root layout' },
    { headers: { 'x-fixture-loader': 'root-layout' } },
  );
