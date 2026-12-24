import { createHash } from 'node:crypto';

// The CSP hash source for the first inline <script> in an HTML document, or null without one.
//
// Browsers turn CRLF and CR into LF while parsing HTML, before they hash an inline script. A
// Windows checkout builds an index.html with CRLF, so hashing the file as it is on disk gives a
// value no browser ever computes, and the script is blocked.
export function inlineScriptHash(html) {
  const match = html.match(/<script>([\s\S]*?)<\/script\s*>/i);
  if (!match) return null;
  return `sha256-${createHash('sha256').update(match[1].replace(/\r\n?/g, '\n'), 'utf8').digest('base64')}`;
}
