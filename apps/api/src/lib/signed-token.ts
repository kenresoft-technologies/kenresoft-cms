// Signed, time-limited tokens that give access to one thing by its id.
//
// Signed with a key derived from BETTER_AUTH_SECRET via HMAC, not the raw secret itself and not
// a new required deployment secret — deriving keeps this zero-config for every existing deployment
// while keeping each purpose's key distinct from the session-signing one and from each other. A
// token made for one `purpose` never verifies for another.

function base64UrlEncode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function base64UrlDecode(value: string): Uint8Array {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

async function deriveKey(authSecret: string, purpose: string): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(authSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const derivedBytes = await crypto.subtle.sign('HMAC', baseKey, new TextEncoder().encode(purpose));
  return crypto.subtle.importKey('raw', derivedBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

interface TokenPayload {
  // Named for the first thing these tokens were made for; it holds whatever id the token is for.
  entryId: string;
  exp: number;
}

export async function signToken(
  authSecret: string,
  purpose: string,
  id: string,
  ttlSeconds: number,
): Promise<{ token: string; expiresAt: Date }> {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const payload: TokenPayload = { entryId: id, exp };
  const encodedPayload = base64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));

  const key = await deriveKey(authSecret, purpose);
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(encodedPayload));
  const encodedSignature = base64UrlEncode(new Uint8Array(signature));

  return { token: `${encodedPayload}.${encodedSignature}`, expiresAt: new Date(exp * 1000) };
}

// Every failure mode (malformed, bad signature, wrong id, expired) collapses to the same `false` so
// a caller can't accidentally tell someone which check failed.
export async function verifyToken(authSecret: string, purpose: string, token: string, expectedId: string): Promise<boolean> {
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [encodedPayload, encodedSignature] = parts;

  try {
    const key = await deriveKey(authSecret, purpose);
    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      base64UrlDecode(encodedSignature!),
      new TextEncoder().encode(encodedPayload),
    );
    if (!valid) return false;

    const payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(encodedPayload!))) as TokenPayload;
    if (payload.entryId !== expectedId) return false;
    if (payload.exp < Math.floor(Date.now() / 1000)) return false;
    return true;
  } catch {
    return false;
  }
}
