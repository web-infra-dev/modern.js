import { sampleData } from '../server/sample';

const headers = { 'Access-Control-Allow-Origin': '*' };

export function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: {
      ...headers,
      'Access-Control-Allow-Methods': 'GET',
      'Access-Control-Allow-Headers': 'ngrok-skip-browser-warning',
    },
  });
}

export async function GET() {
  return Response.json({ data: await sampleData() }, { headers });
}
