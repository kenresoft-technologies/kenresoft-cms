// Edge caching for the public content API (§12): the Cloudflare Cache API only — Workers KV
// as a secondary read-through layer is documented (§12) but not implemented yet (cross-colo
// consistency isn't a concern at a typical single-region deployment's traffic, so the simpler
// single-layer cache is the right V1 scope; see CLAUDE.md).
const PUBLIC_CACHE_TTL_SECONDS = 300;

// The Cache API keys entries by full request URL (scheme + host + path), but the real host a
// request arrives on can vary (custom domains, workers.dev, local dev) and the scheduled
// auto-publish trigger has no incoming request to read a host from at all. Cache reads,
// writes, and invalidations all construct keys against this fixed internal origin instead of
// the request's real one, so they always agree with each other regardless of how the worker
// was actually reached.
const CACHE_KEY_ORIGIN = 'https://public-cache.internal';

export function publicCacheKey(pathname: string): Request {
  return new Request(`${CACHE_KEY_ORIGIN}${pathname}`, { method: 'GET' });
}

// The paths a request may be cached under, and the ones every purge clears, all come from the
// functions below, so a stored copy can always be found again.
export function publicEntryPaths(contentTypeSlug: string, entrySlug?: string): string[] {
  const list = `/api/v1/public/${contentTypeSlug}`;
  return [list, `${list}?featured=true`, ...(entrySlug === undefined ? [] : [`${list}/${entrySlug}`])];
}

export const PUBLIC_PAGES_PATH = '/api/v1/public/pages';

export function publicPagePath(route: string): string {
  return `${PUBLIC_PAGES_PATH}/by-route?route=${encodeURIComponent(route)}`;
}

// The one cache path for a public GET whose only meaningful query parameter is `param` (null when
// it takes none), or null when the request must not be cached. Anything else in the query string (a tracking tag, a
// `?t=` cache-buster) or an escaped path would store an extra copy that no purge knows about and
// that would keep serving old content, so those requests always get a fresh answer instead.
export function cacheablePath(url: URL, param: string | null): string | null {
  if (url.pathname.includes('%')) return null;
  const entries = [...url.searchParams];
  if (entries.length === 0) return url.pathname;
  if (entries.length > 1 || entries[0]![0] !== param) return null;
  return `${url.pathname}?${param}=${encodeURIComponent(entries[0]![1])}`;
}

export function publicCacheControlHeader(): string {
  return `public, max-age=${PUBLIC_CACHE_TTL_SECONDS}`;
}

// Invalidated on every write that could change what a published-content GET returns (§13) —
// called from the admin entries routes and the scheduled auto-publish sweep — rather than
// left to expire blindly, so editors see their changes reflected promptly.
export async function invalidatePublicEntryCache(
  contentTypeSlug: string,
  entrySlug: string,
): Promise<void> {
  const cache = caches.default;
  await Promise.all(publicEntryPaths(contentTypeSlug, entrySlug).map((path) => cache.delete(publicCacheKey(path))));
}

// A file's bytes never change (§14), but its visibility and alt text can, and it can be deleted.
// cache.delete() only clears the data center that handled the write, and nothing can recall a copy a
// browser already holds, so the TTL is what bounds how long a withdrawn file stays reachable.
const PUBLIC_MEDIA_CACHE_TTL_SECONDS = 3600;

export function publicMediaCacheControlHeader(): string {
  return `public, max-age=${PUBLIC_MEDIA_CACHE_TTL_SECONDS}`;
}

// Every public representation of one item that can be cached: its metadata, the image itself, and a
// video's still picture. A video's own bytes are never cached.
export function publicMediaPaths(id: string, { poster = true } = {}): string[] {
  const item = `/api/v1/public/media/${id}`;
  return poster ? [item, `${item}/file`, `${item}/poster`] : [item, `${item}/file`];
}

export async function invalidatePublicMediaCache(id: string): Promise<void> {
  const cache = caches.default;
  await Promise.all(publicMediaPaths(id).map((path) => cache.delete(publicCacheKey(path))));
}

// A media folder's public listing (routes/public/media.ts's GET .../media/folders/:slug) is
// invalidated on rename/delete and whenever media moves in or out of it — cheap since it's one
// key per folder, unlike the media file route's own per-item, effectively-permanent cache.
export async function invalidatePublicMediaFolderCache(slug: string): Promise<void> {
  const cache = caches.default;
  await cache.delete(publicCacheKey(`/api/v1/public/media/folders/${slug}`));
}

// Global variables are a single list response (no per-key sub-resource), so there's exactly
// one cache key to invalidate on any create/update/delete.
export async function invalidatePublicGlobalVariablesCache(): Promise<void> {
  const cache = caches.default;
  await cache.delete(publicCacheKey('/api/v1/public/global-variables'));
}

// Phase 2 of the schema-driven frontend work (docs/SITE_BUILDER.md) — like global variables,
// this is a single list response with no per-item sub-resource, invalidated on any content
// type create/update that could change its routePattern.
export async function invalidatePublicRoutePatternsCache(): Promise<void> {
  const cache = caches.default;
  await cache.delete(publicCacheKey('/api/v1/public/route-patterns'));
}

// Phase 3 of the schema-driven frontend work (docs/SITE_BUILDER.md §8) — called from every Page
// write route and the scheduled sweep, for the route's current value AND (on a rename) its
// previous value, since either could otherwise keep serving a stale cached response.
export async function invalidatePublicPageCache(route: string): Promise<void> {
  const cache = caches.default;
  await Promise.all([
    cache.delete(publicCacheKey(PUBLIC_PAGES_PATH)),
    cache.delete(publicCacheKey(publicPagePath(route))),
  ]);
}

// Phase 7 of the schema-driven frontend work (docs/SITE_BUILDER.md) — a reusable block has
// exactly one public cache key (its own `GET /public/reusable-blocks/:id`), unlike Pages'
// invalidateAllPageCaches() sweep, since rendering a `reusableBlockRef` only ever reads this
// one resource directly, never joined into a page's own cached response.
export async function invalidatePublicReusableBlockCache(id: string): Promise<void> {
  const cache = caches.default;
  await cache.delete(publicCacheKey(`/api/v1/public/reusable-blocks/${id}`));
}
