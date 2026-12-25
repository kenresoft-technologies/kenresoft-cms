import { signToken, verifyToken } from './signed-token';

// Tokens that let one specific draft entry be fetched through the preview-only public route
// (routes/public/preview.ts) without loosening the normal public API's "drafts are
// indistinguishable from nonexistent slugs" guarantee (docs/ARCHITECTURE.md Phase 6/§13) — a
// request with no token, or an invalid/expired/mismatched one, 404s exactly like the normal route
// always has.

const PURPOSE = 'kenresoft-cms:preview-token:v1';
const DEFAULT_TTL_SECONDS = 15 * 60;

export function signPreviewToken(authSecret: string, entryId: string, ttlSeconds: number = DEFAULT_TTL_SECONDS) {
  return signToken(authSecret, PURPOSE, entryId, ttlSeconds);
}

export function verifyPreviewToken(authSecret: string, token: string, expectedEntryId: string): Promise<boolean> {
  return verifyToken(authSecret, PURPOSE, token, expectedEntryId);
}
