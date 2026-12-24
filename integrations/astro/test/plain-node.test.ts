import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packageDir = dirname(dirname(fileURLToPath(import.meta.url)));

// Bundlers accept `from './auth'`, but Node doesn't. Astro's Node adapter leaves this package
// unbundled, so an import without an extension anywhere in the build answers every page with 500.
test('the published build loads in plain Node, without a bundler', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'kenresoft-astro-build-'));
  try {
    const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
    execFileSync(process.execPath, [tsc, '-p', 'tsconfig.build.json', '--outDir', outDir], { cwd: packageDir });
    writeFileSync(join(outDir, 'package.json'), '{"type":"module"}');

    const entry = pathToFileURL(join(outDir, 'index.js')).href;
    const script = `import(${JSON.stringify(entry)}).then((m) => console.log(typeof m.createKenresoftClient))`;
    // NODE_OPTIONS is cleared so the test runner's own `.ts` resolver can't hide a missing extension.
    const output = execFileSync(process.execPath, ['-e', script], {
      encoding: 'utf8',
      env: { ...process.env, NODE_OPTIONS: '' },
    });
    assert.equal(output.trim(), 'function');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});
