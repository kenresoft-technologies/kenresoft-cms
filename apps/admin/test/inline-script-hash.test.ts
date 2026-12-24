import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

// @ts-expect-error -- a plain build script, with no type declarations
import { inlineScriptHash } from '../scripts/inline-script-hash.mjs';

const lf = '<html>\n<script>\n  start();\n</script>\n</html>';
const hashOf = (text: string) => `sha256-${createHash('sha256').update(text).digest('base64')}`;

describe('inlineScriptHash', () => {
  it('hashes the script the way a browser does, whatever line endings the build has', () => {
    const expected = hashOf('\n  start();\n');
    expect(inlineScriptHash(lf)).toBe(expected);
    expect(inlineScriptHash(lf.replace(/\n/g, '\r\n'))).toBe(expected);
    expect(inlineScriptHash(lf.replace(/\n/g, '\r'))).toBe(expected);
  });

  it('returns null when there is no inline script', () => {
    expect(inlineScriptHash('<html><script src="/app.js"></script></html>')).toBeNull();
  });
});
