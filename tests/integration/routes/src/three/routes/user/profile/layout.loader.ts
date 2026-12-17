const wait = (time: number) =>
  new Promise(resolve => setTimeout(resolve, time));

export default async function loader() {
  await wait(200);
  return Response.json('request profile layout', {
    headers: { 'x-fixture-loader': 'profile-layout' },
  });
}
