import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import ipaddr from 'ipaddr.js';
import { LIMITS } from './config';
import { ServiceError } from './errors';
// ipaddr.js calls anything outside its table 'unicast', including IPv4-compatible
// ::/96 (::7f00:1) and unallocated space (4000::1), so IPv6 must also be in 2000::/3.
const GLOBAL_V6 = ipaddr.parseCIDR('2000::/3');
export function publicAddress(value: string) {
  try {
    let ip = ipaddr.parse(value.trim().replace(/^\[|\]$/g, ''));
    if (ip.kind() === 'ipv6' && (ip as ipaddr.IPv6).isIPv4MappedAddress())
      ip = (ip as ipaddr.IPv6).toIPv4Address();
    // Permit globally routed unicast only (blocks loopback, private, CGNAT, reserved,
    // multicast, metadata, IPv4-mapped private IPv6, 6to4, Teredo, NAT64).
    if (ip.kind() === 'ipv6' && !(ip as ipaddr.IPv6).match(GLOBAL_V6)) return false;
    return ip.range() === 'unicast';
  } catch {
    return false;
  }
}
export async function resolvePublic(url: URL, timeoutMs = 10_000) {
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
    throw new ServiceError(
      'blocked_url',
      'Only public HTTP(S) URLs without credentials are allowed',
    );
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  let addresses;
  try {
    addresses = ipaddr.isValid(hostname)
      ? [{ address: hostname, family: ipaddr.parse(hostname).kind() === 'ipv6' ? 6 : 4 }]
      : await timedLookup(hostname, timeoutMs);
  } catch {
    throw new ServiceError('blocked_url', 'URL hostname is unavailable or blocked');
  }
  if (!addresses.length || addresses.some((a) => !publicAddress(a.address)))
    throw new ServiceError('blocked_url', 'URL hostname is unavailable or blocked');
  return addresses[0];
}
async function timedLookup(hostname: string, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      lookup(hostname, { all: true }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('DNS timeout')), Math.max(1, ms));
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
export type FetchValidators = {
  etag?: string | null;
  lastModified?: string | null;
};
export type Fetched = {
  bytes: Buffer;
  mediaType: string;
  url: string;
  etag?: string | null;
  lastModified?: string | null;
  notModified?: boolean;
};
const ALLOWED_MEDIA_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'text/plain',
  'text/markdown',
  'application/pdf',
]);
function headerValue(raw: string | string[] | undefined): string | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, 512) : null;
}
export async function fetchUrl(input: string, validators?: FetchValidators): Promise<Fetched> {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new ServiceError('invalid_input', 'Invalid URL');
  }
  const deadline = Date.now() + 10_000;
  for (let redirects = 0; redirects <= 5; redirects++) {
    const address = await resolvePublic(url, deadline - Date.now());
    if (Date.now() >= deadline) throw new ServiceError('fetch_failed', 'URL fetch timed out', true);
    const result = await new Promise<{
      status: number;
      location?: string;
      mediaType: string;
      bytes: Buffer;
      etag: string | null;
      lastModified: string | null;
    }>((resolve, reject) => {
      const headers: Record<string, string> = {
        'User-Agent': 'Retriever/1.0',
        Accept: 'text/html,text/plain,text/markdown,application/pdf',
        'Accept-Encoding': 'identity',
      };
      if (validators?.etag) headers['If-None-Match'] = validators.etag;
      if (validators?.lastModified) headers['If-Modified-Since'] = validators.lastModified;
      const req = (url.protocol === 'https:' ? https : http).request(
        url,
        {
          method: 'GET',
          agent: false,
          family: address.family,
          headers,
          // Pin resolution while preserving Host and TLS SNI. No proxy, connection pool or automatic redirects.
          // With autoSelectFamily Node asks for all addresses ({ all: true }) and wants an array.
          lookup: (_host, options, callback) =>
            options?.all
              ? callback(null, [{ address: address.address, family: address.family }])
              : callback(null, address.address, address.family),
        },
        (res) => {
          const status = res.statusCode ?? 0,
            mediaType = String(res.headers['content-type'] ?? '')
              .split(';')[0]
              .trim()
              .toLowerCase(),
            etag = headerValue(res.headers.etag),
            lastModified = headerValue(res.headers['last-modified']);
          if (status === 304) {
            res.destroy();
            resolve({ status, mediaType, bytes: Buffer.alloc(0), etag, lastModified });
            return;
          }
          if (status >= 300 && status < 400) {
            res.destroy();
            resolve({
              status,
              location: res.headers.location,
              mediaType,
              bytes: Buffer.alloc(0),
              etag,
              lastModified,
            });
            return;
          }
          if (status < 200 || status >= 300) {
            res.destroy();
            reject(new ServiceError('fetch_failed', `URL returned HTTP ${status}`, status >= 500));
            return;
          }
          if (!ALLOWED_MEDIA_TYPES.has(mediaType)) {
            res.destroy();
            reject(
              new ServiceError('unsupported_type', 'URL must contain HTML, text, Markdown or PDF'),
            );
            return;
          }
          if (Number(res.headers['content-length'] ?? 0) > LIMITS.upload) {
            res.destroy();
            reject(new ServiceError('too_large', 'URL exceeds 20 MiB'));
            return;
          }
          const buffers: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > LIMITS.upload) {
              res.destroy();
              reject(new ServiceError('too_large', 'URL exceeds 20 MiB'));
            } else buffers.push(chunk);
          });
          res.on('end', () =>
            resolve({ status, mediaType, bytes: Buffer.concat(buffers), etag, lastModified }),
          );
          res.on('error', () =>
            reject(new ServiceError('fetch_failed', 'URL response interrupted', true)),
          );
        },
      );
      const timer = setTimeout(
        () => req.destroy(new Error('timeout')),
        Math.max(1, deadline - Date.now()),
      );
      req.on('close', () => clearTimeout(timer));
      req.on('error', () =>
        reject(new ServiceError('fetch_failed', 'URL fetch failed or timed out', true)),
      );
      req.end();
    });
    if (result.status === 304) {
      return {
        bytes: Buffer.alloc(0),
        mediaType: '',
        url: url.href,
        etag: result.etag ?? validators?.etag ?? null,
        lastModified: result.lastModified ?? validators?.lastModified ?? null,
        notModified: true,
      };
    }
    if (result.status >= 300 && result.status < 400) {
      if (!result.location || redirects === 5)
        throw new ServiceError('fetch_failed', 'URL exceeded 5 redirects or omitted Location');
      try {
        url = new URL(result.location, url);
      } catch {
        throw new ServiceError('fetch_failed', 'URL redirect has invalid Location');
      }
      continue;
    }
    return {
      bytes: result.bytes,
      mediaType: result.mediaType,
      url: url.href,
      etag: result.etag,
      lastModified: result.lastModified,
    };
  }
  throw new ServiceError('fetch_failed', 'Too many redirects');
}
