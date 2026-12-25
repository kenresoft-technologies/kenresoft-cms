import type { Media } from '@kenresoft-cms/database';

// 'none' = no usable Range, send the whole file; 'unsatisfiable' = it starts past the end (416).
export type ByteRange = { start: number; end: number } | 'none' | 'unsatisfiable';

// One range only ("bytes=0-1", "bytes=500-", "bytes=-500"). Anything else, several ranges included,
// may be answered with the whole file (RFC 9110 §14.2), which every player accepts.
export function parseRange(header: string | undefined, size: number): ByteRange {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? '');
  if (!match || (!match[1] && !match[2])) return 'none';

  if (!match[1]) {
    const length = Number(match[2]);
    return length === 0 ? 'unsatisfiable' : { start: Math.max(0, size - length), end: size - 1 };
  }
  const start = Number(match[1]);
  if (start >= size) return 'unsatisfiable';
  const end = match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return end < start ? 'none' : { start, end };
}

// Streams a video out of R2 a part at a time. Players need this: an iPhone won't start a video from a
// server that ignores Range, and no browser can skip forward without it.
export async function streamVideo(
  bucket: R2Bucket,
  row: Pick<Media, 'key' | 'size' | 'contentType'>,
  rangeHeader: string | undefined,
  cacheControl: string,
): Promise<Response | null> {
  const range = parseRange(rangeHeader, row.size);
  const headers: Record<string, string> = { 'Accept-Ranges': 'bytes', 'Cache-Control': cacheControl };

  if (range === 'unsatisfiable') {
    return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${row.size}` } });
  }

  const part = range === 'none' ? null : { offset: range.start, length: range.end - range.start + 1 };
  const object = part ? await bucket.get(row.key, { range: part }) : await bucket.get(row.key);
  if (!object) return null;

  headers['Content-Type'] = row.contentType;
  headers['Content-Disposition'] = 'inline';
  headers['Content-Length'] = String(part ? part.length : row.size);
  if (range !== 'none') headers['Content-Range'] = `bytes ${range.start}-${range.end}/${row.size}`;
  return new Response(object.body, { status: part ? 206 : 200, headers });
}
