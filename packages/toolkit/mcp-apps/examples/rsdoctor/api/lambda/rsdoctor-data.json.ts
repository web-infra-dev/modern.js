import { sampleData } from '../server/sample';

export async function GET() {
  return Response.json(
    { data: await sampleData() },
    {
      headers: { 'Access-Control-Allow-Origin': '*' },
    },
  );
}
