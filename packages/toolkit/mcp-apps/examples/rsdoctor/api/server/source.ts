import { lookup } from 'node:dns/promises';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { promisify } from 'node:util';
import { inflate } from 'node:zlib';
import ipaddr from 'ipaddr.js';
import { z } from 'zod';
import { sample, sections, type Section } from '../../shared/report';

const MiB = 1024 * 1024;
const unzip = promisify(inflate);
const originAllowlist =
  process.env.RSDOCTOR_TRUSTED_ORIGINS?.split(',').map(s => s.trim()) ?? [];
export class ReportError extends Error {}

export function sourceUrl(input: string) {
  if (input === sample) return input;
  const url = URL.parse(input);
  // Accept links copied from the Rsdoctor client as well as raw manifest URLs.
  const param = url?.searchParams.get('manifest');
  const nested =
    param && /^https?%3a/i.test(param) ? decodeURIComponent(param) : param;
  const source =
    nested && /^https?:\/\//i.test(nested) ? URL.parse(nested) : url;
  if (
    !source ||
    !['https:', 'http:'].includes(source.protocol) ||
    source.username ||
    source.password
  )
    throw new ReportError(
      '请提供 HTTP(S) manifest 地址或带 ?manifest= 的 Rsdoctor 链接。',
    );
  source.hash = '';
  return source.href;
}

// Check every target, including cloud shards and redirects. Connect to the
// checked address without resolving the hostname a second time.
async function download(
  url: URL,
  limit: number,
  signal: AbortSignal,
  hops = 0,
): Promise<{ body: Buffer; url: URL }> {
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
      '报告或分片位于受限网络。仅可在服务端通过 RSDOCTOR_TRUSTED_ORIGINS 指定可信来源。',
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
      return download(
        new URL(res.headers.location, url),
        limit,
        signal,
        hops + 1,
      );
    throw new ReportError(
      `报告或分片返回 HTTP ${res.statusCode}，请检查访问权限和签名有效期。`,
    );
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res) {
    size += chunk.length;
    if (size > limit) throw new ReportError('报告或分片超过读取上限。');
    chunks.push(chunk);
  }
  return { body: Buffer.concat(chunks), url };
}

const indexSchema = z.object({
  data: z.record(z.string(), z.unknown()).optional(),
  cloudData: z.record(z.string(), z.unknown()).optional(),
});

export async function openSource(input: string) {
  const { url: base, body: raw } =
    input === sample
      ? { url: null, body: await readFile('.rsdoctor/manifest.json') }
      : await download(new URL(input), 8 * MiB, AbortSignal.timeout(15_000));
  const { data, cloudData } = indexSchema.parse(
    JSON.parse(raw.toString('utf8')),
  );
  const value = (key: string) => cloudData?.[key] ?? data?.[key];
  const available = sections.filter(k => value(k) != null);
  if (!available.length)
    throw new ReportError(
      '没有可分析的 Rsdoctor 数据，请提供单个 compiler 的 manifest。',
    );

  async function read(key: Section) {
    const raw = value(key);
    const refs = typeof raw === 'string' ? [raw] : raw;
    if (!Array.isArray(refs) || !refs.length || typeof refs[0] !== 'string')
      return refs;
    if (refs.length > 128 || !refs.every(s => typeof s === 'string'))
      throw new ReportError('分片索引无效或超过 128 个分片。');
    const signal = AbortSignal.timeout(30_000);
    // Rsdoctor splits a single base64 stream. Decode after joining the shards
    // in order, with separate caps on the transfer and inflated JSON.
    let remaining = 48 * MiB;
    const parts: Buffer[] = [];
    for (const ref of refs) {
      const path = ref.replaceAll('\\', '/');
      const tail = new RegExp(`(?:^|/)(${key}/[0-9]+)$`).exec(path)?.[1];
      let part: Buffer;
      if (base) {
        // Rebase paths from the build machine beside a copied manifest.
        const disk = /^(?:[a-z]:\/|\/(?!\/)|<root>\/)/i.test(path);
        const relative = disk && tail ? tail : path;
        part = (await download(new URL(relative, base), remaining, signal))
          .body;
      } else {
        if (!tail) throw new ReportError('示例分片路径不正确。');
        part = await readFile('.rsdoctor/' + tail);
      }
      remaining -= part.length;
      parts.push(part);
    }
    const bytes = Buffer.from(Buffer.concat(parts).toString('ascii'), 'base64');
    return JSON.parse(
      (await unzip(bytes, { maxOutputLength: 192 * MiB })).toString('utf8'),
    ) as unknown;
  }
  return { available, read };
}
