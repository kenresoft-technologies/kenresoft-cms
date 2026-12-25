import { signToken, verifyToken } from './signed-token';

// A video plays through a link that carries one of these, so a copied link stops working. Two hours
// outlasts any video that fits the upload limit, pauses included.

const PURPOSE = 'kenresoft-cms:media-playback:v1';
const TTL_SECONDS = 2 * 60 * 60;

export function signPlaybackToken(authSecret: string, mediaId: string, ttlSeconds: number = TTL_SECONDS) {
  return signToken(authSecret, PURPOSE, mediaId, ttlSeconds);
}

export function verifyPlaybackToken(authSecret: string, token: string, mediaId: string): Promise<boolean> {
  return verifyToken(authSecret, PURPOSE, token, mediaId);
}
