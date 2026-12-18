export const loader = ({ request }: { request: Request }) => ({
  message: `Server visit: ${new URL(request.url).searchParams.get('visit')}`,
});
