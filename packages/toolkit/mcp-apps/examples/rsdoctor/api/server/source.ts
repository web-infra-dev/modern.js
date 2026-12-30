import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { z } from 'zod';
import { parseReport } from '../../shared/data';
import { maxBytes, ReportError } from '../../shared/report';

function isReportUrl(url: URL | null) {
  return (
    !!url &&
    ['http:', 'https:'].includes(url.protocol) &&
    !url.username &&
    !url.password
  );
}

export const dataUrl = z
  .string()
  .trim()
  .max(8192)
  .refine(
    input => isReportUrl(URL.parse(input)),
    '请提供 rsdoctor-data.json 的 HTTP(S) 直链。',
  )
  .describe('原样使用用户给出的 rsdoctor-data.json 直链，保留查询参数。');

export function publicOrigin(request: Request) {
  const base = new URL(request.url);
  if (
    request.headers.get('x-forwarded-proto')?.split(',')[0].trim() === 'https'
  )
    base.protocol = 'https:';
  return base.origin;
}

const originAllowlist =
  process.env.RSDOCTOR_TRUSTED_ORIGINS?.split(',').map(s => s.trim()) ?? [];

// Check every target, including redirects. Connect to the
// checked address without resolving the hostname a second time.
async function openSource(
  url: URL,
  signal: AbortSignal,
  hops = 0,
): Promise<http.IncomingMessage> {
  if (!isReportUrl(url) || hops > 3)
    throw new ReportError('报告链接或重定向无效。');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = await lookup(host, { all: true, order: 'ipv4first' });
  const trusted = originAllowlist.includes(url.origin);
  // Some local VPNs map public names to synthetic addresses in 198.18/15.
  // Only opt in for named HTTPS endpoints with normal certificate checks.
  const proxyDNS =
    process.env.RSDOCTOR_PROXY_DNS === '1' &&
    url.protocol === 'https:' &&
    !url.port &&
    host.includes('.') &&
    !isIP(host);
  const ip = addresses.find(
    ({ address }) =>
      trusted ||
      ipaddr.process(address).range() === 'unicast' ||
      (proxyDNS && /^198\.1[89]\./.test(address)),
  );

  if (!ip)
    throw new ReportError(
      '报告位于受限网络。仅可在服务端通过 RSDOCTOR_TRUSTED_ORIGINS 指定可信来源。',
    );

  const transport = url.protocol === 'https:' ? https : http;
  const res = await new Promise<http.IncomingMessage>((resolve, reject) => {
    transport
      .get(
        url,
        {
          agent: false,
          headers: {
            accept: 'application/json',
            'accept-encoding': 'identity',
          },
          signal,
          family: ip.family,
          lookup: (_host, _opts, cb) => cb(null, ip.address, ip.family),
        },
        resolve,
      )
      .on('error', reject);
  });
  if (res.statusCode !== 200) {
    res.destroy();
    if (
      [301, 302, 303, 307, 308].includes(res.statusCode ?? 0) &&
      res.headers.location
    )
      return openSource(new URL(res.headers.location, url), signal, hops + 1);
    throw new ReportError(
      `报告返回 HTTP ${res.statusCode}，请检查访问权限和签名有效期。`,
    );
  }
  const type = res.headers['content-type']?.split(';')[0].trim().toLowerCase();
  // Static file hosts can serve JSON downloads as plain text or binary.
  const isJson = type === 'application/json' || type?.endsWith('+json');
  const isFile =
    url.pathname.endsWith('.json') &&
    (!type || type === 'text/plain' || type === 'application/octet-stream');
  if (!isJson && !isFile) {
    res.destroy();
    throw new ReportError(
      '报告地址未返回 JSON，请提供 rsdoctor-data.json 直链。',
    );
  }
  if (Number(res.headers['content-length']) > maxBytes) {
    res.destroy();
    throw new ReportError('报告超过 128 MiB。');
  }
  return res;
}

// Shared outbound policy for analysis and delivery. Streaming keeps the BFF
// independent of report schemas, with the same cap for chunked responses.
export async function openReport(input: string, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(30_000);
  const source = await openSource(
    new URL(input),
    signal ? AbortSignal.any([signal, timeout]) : timeout,
  );
  const chunks = source.iterator();
  let size = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await chunks.next();
      if (done) {
        controller.close();
        return;
      }
      size += value.byteLength;
      if (size > maxBytes) {
        source.destroy();
        throw new ReportError('报告超过 128 MiB。');
      }
      controller.enqueue(value);
    },
    cancel() {
      source.destroy();
    },
  });
}

export async function downloadReport(input: string) {
  const response = new Response(await openReport(input));
  return parseReport(await response.text());
}
