import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, normalize, resolve, sep } from 'node:path';

// Where the API listens and which browser origin it trusts. With nothing set it
// stays the loopback development server. A public deployment names its one
// origin in RENOVAGENT_PUBLIC_URL; the site and API are then served from that
// origin, so the cookie and same-origin checks work without CORS.
export type HostingConfig = {
  listenHost: string;
  listenPort: number;
  publicUrl?: URL;
  staticDir?: string;
  extraHosts?: string[];
};

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

export function hostingConfigFromEnv(env: NodeJS.ProcessEnv = process.env): HostingConfig {
  const listenHost = env.RENOVAGENT_HOST || '127.0.0.1';
  const listenPort = Number(env.PORT || env.RENOVAGENT_PORT || 4000);
  if (!Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535)
    throw new Error('Invalid API port');
  let publicUrl: URL | undefined;
  const supplied = env.RENOVAGENT_PUBLIC_URL?.trim();
  if (supplied) {
    // Hosts show the bare domain ("app.up.railway.app"); it means https.
    publicUrl = new URL(
      /^[a-z][a-z0-9+.-]*:\/\//i.test(supplied) ? supplied : `https://${supplied}`,
    );
    if (publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash)
      throw new Error('RENOVAGENT_PUBLIC_URL must be an origin, like https://example.com');
    if (publicUrl.protocol !== 'https:' && !LOOPBACK.has(publicUrl.hostname))
      throw new Error('RENOVAGENT_PUBLIC_URL must use https');
  }
  if (!LOOPBACK.has(listenHost) && !publicUrl)
    throw new Error('Listening beyond loopback needs RENOVAGENT_PUBLIC_URL');
  const staticDir = env.RENOVAGENT_STATIC_DIR ? resolve(env.RENOVAGENT_STATIC_DIR) : undefined;
  const extraHosts = (env.RENOVAGENT_EXTRA_HOSTS || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return {
    listenHost,
    listenPort,
    ...(publicUrl ? { publicUrl } : {}),
    ...(staticDir ? { staticDir } : {}),
    ...(extraHosts.length ? { extraHosts } : {}),
  };
}

export const localHosting: HostingConfig = { listenHost: '127.0.0.1', listenPort: 4000 };

export const isPublic = (h: HostingConfig) =>
  Boolean(h.publicUrl && !LOOPBACK.has(h.publicUrl.hostname));

// The loopback dev origins always work; the public origin is added when set.
export function trustedOrigins(h: HostingConfig, port: number) {
  const origins = new Set([
    'http://127.0.0.1:8741',
    'http://localhost:8741',
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
  ]);
  if (h.publicUrl) origins.add(h.publicUrl.origin);
  return origins;
}

export function trustedHost(h: HostingConfig, port: number, host: string) {
  if (new RegExp(`^(127\\.0\\.0\\.1|localhost):(${port}|8741)$`).test(host)) return true;
  if (h.publicUrl && host === h.publicUrl.host) return true;
  return Boolean(h.extraHosts?.includes(host.toLowerCase()));
}

// Secure cookies whenever the public origin is https (TLS ends at the host's proxy).
export const secureCookies = (h: HostingConfig) => h.publicUrl?.protocol === 'https:';

export const oauthRedirect = (h: HostingConfig, provider: 'google' | 'meta') =>
  h.publicUrl ? `${h.publicUrl.origin}/api/workspace/auth/${provider}/callback` : undefined;

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
};

// Serves the built site (`npm run build` → dist/): the React app with the landing
// at /, as in development. Returns false
// for paths it does not own, so the API routes run as before. Hashed assets are
// cached for a year; pages are revalidated so a deploy shows up at once.
export async function serveStatic(dir: string, req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const pathname = decodeURIComponent(new URL(req.url || '/', 'http://x').pathname);
  if (pathname.startsWith('/api/') || pathname === '/mcp' || pathname.startsWith('/mcp/'))
    return false;
  const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = normalize(join(dir, relative));
  if (file !== dir && !file.startsWith(dir + sep)) return false;
  const type = TYPES[extname(file).toLowerCase()];
  const found = type && (await stat(file).catch(() => null))?.isFile();
  const target = found ? file : join(dir, '404.html');
  const body = await readFile(target).catch(() => null);
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  if (!found) {
    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : (body ?? 'Not found'));
    return true;
  }
  const headers: Record<string, string | number> = {
    'Content-Type': type,
    'Cache-Control':
      relative.startsWith('assets/') || /^ui-thumbnails\/[a-f0-9]{16}\.webp$/.test(relative)
        ? 'public, max-age=31536000, immutable'
        : 'no-cache',
    ...(body ? { 'Content-Length': body.length } : {}),
  };
  if (body) {
    const etag = `W/"${createHash('sha256').update(body).digest('hex')}"`;
    headers.ETag = etag;
    // Stable photo URLs can revalidate without downloading all their bytes again.
    if (
      !req.headers.range &&
      req.headers['if-none-match']
        ?.split(',')
        .some((value) => value.trim() === etag || value.trim() === '*')
    ) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': headers['Cache-Control'] });
      res.end();
      return true;
    }
  }
  // Safari and mobile players request individual byte ranges for MP4 playback.
  if (type === 'video/mp4' && body) {
    headers['Accept-Ranges'] = 'bytes';
    if (req.method === 'GET' && req.headers.range) {
      const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
      const suffix = range?.[1] === '';
      const first = Number(range?.[1]);
      const last = Number(range?.[2]);
      const start = suffix ? Math.max(0, body.length - last) : first;
      const end = suffix || range?.[2] === '' ? body.length - 1 : Math.min(last, body.length - 1);
      if (
        !range ||
        (!range[1] && !range[2]) ||
        !Number.isSafeInteger(first) ||
        !Number.isSafeInteger(last) ||
        (suffix && last <= 0) ||
        start >= body.length ||
        start > end
      ) {
        res.writeHead(416, {
          ...headers,
          'Content-Range': `bytes */${body.length}`,
          'Content-Length': 0,
        });
        res.end();
        return true;
      }
      res.writeHead(206, {
        ...headers,
        'Content-Range': `bytes ${start}-${end}/${body.length}`,
        'Content-Length': end - start + 1,
      });
      res.end(body.subarray(start, end + 1));
      return true;
    }
  }
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
  return true;
}
