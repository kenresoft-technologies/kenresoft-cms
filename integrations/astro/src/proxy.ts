// A same-origin proxy for the CMS API, so a site's session cookie is first-party to the site.
//
// Without it, the API's session cookie belongs to the API's own origin: the site's server never
// sees it (no SSR session checks) and browsers that block third-party cookies drop it entirely.
// With it, the browser talks only to the site (`/cms/*`), the site forwards to the API, and the
// API's Set-Cookie lands on the site's own host — so both the browser and SSR see it, whatever
// the domain layout (the site and API on unrelated domains, or on subdomains of one).
//
// Framework-agnostic: a plain (Request) => Response handler. In Astro:
//
//   // src/pages/cms/[...path].ts
//   import { createCmsProxy } from '@kenresoft-cms/astro';
//   const proxy = createCmsProxy({ url: import.meta.env.PUBLIC_KENRESOFT_CMS_URL, trustedProxySecret: import.meta.env.TRUSTED_PROXY_SECRET });
//   export const ALL = ({ request }) => proxy(request);
//
// Security: only the public, auth and signed-in-account surfaces are forwarded, never
// /api/v1/admin/* — the proxy is a door for visitors, not a way to expose the admin API through
// the site. Account routes only ever return the signed-in visitor's own data.

export interface CmsProxyOptions {
  /** The CMS API's real base URL, e.g. "https://api.example.com". */
  url: string;
  /** The path prefix this proxy is mounted at on your site. Defaults to "/cms". */
  basePath?: string;
  /**
   * Must equal the API's `TRUSTED_PROXY_SECRET` Worker secret. Lets the API rate-limit real
   * visitors individually instead of lumping everyone behind the proxy's own address. Keep it
   * server-only (never a PUBLIC_ variable). Without it everything still works, but per-IP rate
   * limits then see one shared client.
   */
  trustedProxySecret?: string;
  /** Override for testing — defaults to the global fetch. */
  fetch?: typeof fetch;
}

const FORWARDED_REQUEST_HEADERS = ['cookie', 'content-type', 'accept', 'accept-language', 'idempotency-key', 'origin', 'user-agent', 'x-turnstile-token'];
// Videos also need the part asked for, and what the browser wants it for: the API refuses to hand a
// video to anything but a player. Only for public routes, because sign-in reads these headers too.
const FORWARDED_PUBLIC_HEADERS = ['range', 'sec-fetch-dest'];
const STRIPPED_RESPONSE_HEADERS = ['content-encoding', 'content-length', 'transfer-encoding', 'connection'];

export function isProxiedPathAllowed(path: string): boolean {
  return (
    path.startsWith('/api/v1/auth/') ||
    path.startsWith('/api/v1/public/') ||
    path.startsWith('/api/v1/account/') ||
    /^\/api\/plugins\/[^/]+\/public\//.test(path)
  );
}

export function createCmsProxy(options: CmsProxyOptions): (request: Request) => Promise<Response> {
  // A missing URL is a deployment setting, not a visitor error: say so in the logs and answer 503,
  // rather than crashing on undefined (which frameworks can turn into a bare 404).
  if (typeof options.url !== 'string' || !options.url) {
    return async () => {
      console.error(
        '[kenresoft] The /cms proxy has no CMS URL. Set PUBLIC_KENRESOFT_CMS_URL for the build and/or as a runtime variable.',
      );
      return Response.json({ error: 'The CMS connection is not configured' }, { status: 503 });
    };
  }
  const upstreamBase = options.url.replace(/\/$/, '');
  const basePath = (options.basePath ?? '/cms').replace(/\/$/, '');
  const doFetch = options.fetch ?? fetch;

  return async (request) => {
    const incoming = new URL(request.url);
    if (!incoming.pathname.startsWith(`${basePath}/`)) return new Response('Not found', { status: 404 });

    // URL parsing already collapsed any `..` segments, so this can't climb out of the allow-list.
    // A site with Astro's `trailingSlash: 'always'` redirects /cms/api/v1/x to /cms/api/v1/x/, and the
    // API's routes reject the trailing slash, so drop it before forwarding.
    const upstreamPath = incoming.pathname.slice(basePath.length).replace(/\/+$/, '');
    if (!isProxiedPathAllowed(upstreamPath)) return new Response('Not found', { status: 404 });

    const headers = new Headers();
    const isPublic = upstreamPath.startsWith('/api/v1/public/');
    for (const name of isPublic ? [...FORWARDED_REQUEST_HEADERS, ...FORWARDED_PUBLIC_HEADERS] : FORWARDED_REQUEST_HEADERS) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    if (options.trustedProxySecret) {
      const clientIp = request.headers.get('cf-connecting-ip') ?? request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
      if (clientIp) {
        headers.set('x-kenresoft-proxy-secret', options.trustedProxySecret);
        headers.set('x-kenresoft-client-ip', clientIp);
      }
    }

    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    const upstream = await doFetch(`${upstreamBase}${upstreamPath}${incoming.search}`, {
      method: request.method,
      headers,
      body: hasBody ? await request.arrayBuffer() : null,
      // Pass redirects (e.g. the email-verification link's callback) to the browser untouched.
      redirect: 'manual',
    });

    // Headers (including every Set-Cookie) pass straight through; fetch has already decoded the
    // body, so the encoding/length headers describing the original bytes must go.
    const responseHeaders = new Headers(upstream.headers);
    for (const name of STRIPPED_RESPONSE_HEADERS) responseHeaders.delete(name);
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: responseHeaders });
  };
}
