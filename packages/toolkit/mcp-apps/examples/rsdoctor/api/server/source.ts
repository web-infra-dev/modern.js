import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { parseReport } from '../../shared/data';
import { maxBytes, ReportError } from '../../shared/report';

const originAllowlist =
  process.env.RSDOCTOR_TRUSTED_ORIGINS?.split(',').map(s => s.trim()) ?? [];

// Check every target, including redirects. Connect to the
// checked address without resolving the hostname a second time.
async function download(
  url: URL,
  signal: AbortSignal,
  hops = 0,
): Promise<Buffer> {
  if (
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    hops > 3
  )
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
      return download(new URL(res.headers.location, url), signal, hops + 1);
    throw new ReportError(
      `报告返回 HTTP ${res.statusCode}，请检查访问权限和签名有效期。`,
    );
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res) {
    size += chunk.length;
    if (size > maxBytes) throw new ReportError('报告超过 128 MiB。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function downloadReport(dataUrl: string) {
  const body = await download(new URL(dataUrl), AbortSignal.timeout(30_000));
  return parseReport(body.toString('utf8'));
}
