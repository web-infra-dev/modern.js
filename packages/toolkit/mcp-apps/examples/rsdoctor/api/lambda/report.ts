import { useHonoContext } from '@modern-js/server-runtime';
import { z } from 'zod';
import { ReportError, samplePath } from '../../shared/report';
import { sampleData } from '../server/sample';
import { dataUrl, openReport, publicOrigin } from '../server/source';

const input = z.strictObject({ dataUrl });
const headers = {
  'Access-Control-Allow-Origin': '*',
  'Cache-Control': 'no-store',
  'Content-Type': 'application/json',
  'X-Content-Type-Options': 'nosniff',
};

export function OPTIONS() {
  return new Response(null, {
    status: 204,
    headers: {
      ...headers,
      'Access-Control-Allow-Methods': 'POST',
      'Access-Control-Allow-Headers':
        'Content-Type, ngrok-skip-browser-warning',
    },
  });
}

export async function POST({ data }: { data?: unknown }) {
  const parsed = input.safeParse(data);
  if (!parsed.success)
    return Response.json(
      { error: '请提供 rsdoctor-data.json 的 HTTP(S) 直链。' },
      { status: 400, headers },
    );

  const request = useHonoContext().req.raw;
  const url = parsed.data.dataUrl;
  try {
    if (url === new URL(samplePath, publicOrigin(request)).href)
      return Response.json({ data: await sampleData() }, { headers });
    return new Response(await openReport(url, request.signal), { headers });
  } catch (error) {
    const message =
      error instanceof ReportError
        ? error.message
        : '报告下载失败，请检查地址和访问权限。';
    return Response.json({ error: message }, { status: 502, headers });
  }
}
