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
  await Promise.all([
    cache.delete(publicCacheKey(`/api/v1/public/${contentTypeSlug}`)),
    // The list route caches per query string (routes/public/content.ts), and `featured=true` is
    // the only query it accepts. Without this, featuring or un-featuring an entry took up to the
    // full TTL to show up in a site's featured list.
    cache.delete(publicCacheKey(`/api/v1/public/${contentTypeSlug}?featured=true`)),
    cache.delete(publicCacheKey(`/api/v1/public/${contentTypeSlug}/${entrySlug}`)),
  ]);
}

// A file's bytes never change (§14), but its visibility and alt text can, and it can be deleted.
// cache.delete() only clears the data center that handled the write, and nothing can recall a copy a
// browser already holds, so the TTL is what bounds how long a withdrawn file stays reachable.
const PUBLIC_MEDIA_CACHE_TTL_SECONDS = 3600;

export function publicMediaCacheControlHeader(): string {
  return `public, max-age=${PUBLIC_MEDIA_CACHE_TTL_SECONDS}`;
}

// Clears both public representations of one item: the file and its metadata.
export async function invalidatePublicMediaCache(id: string): Promise<void> {
  const cache = caches.default;
  await Promise.all([
    cache.delete(publicCacheKey(`/api/v1/public/media/${id}`)),
    cache.delete(publicCacheKey(`/api/v1/public/media/${id}/file`)),
  ]);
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
// previous value, since either could otherwise keep serving a stale cached response. The
// by-route key must match exactly what routes/public/pages.ts's cache middleware stores it
// under (path + query string), not just the path.
export async function invalidatePublicPageCache(route: string): Promise<void> {
  const cache = caches.default;
  await Promise.all([
    cache.delete(publicCacheKey('/api/v1/public/pages')),
    cache.delete(publicCacheKey(`/api/v1/public/pages/by-route?route=${encodeURIComponent(route)}`)),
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
