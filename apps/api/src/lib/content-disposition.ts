// A header value can only hold Latin-1, so a filename such as "简历.pdf" makes `new Response` throw
// if it is used as is. Browsers read the UTF-8 `filename*` form (RFC 6266) when it is present;
// `filename` is the plain ASCII fallback.
export function attachmentDisposition(filename: string): string {
  const name =
    filename
      // eslint-disable-next-line no-control-regex
      .replace(/["\\\u0000-\u001f\u007f]/g, '')
      // A lone half of a surrogate pair, which encodeURIComponent refuses.
      .replace(/[\ud800-\udfff]/gu, '_')
      .trim() || 'file';
  const ascii = name.replace(/[^\u0020-\u007e]/g, '_');
  if (ascii === name) return `attachment; filename="${name}"`;
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
