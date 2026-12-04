// Prepares a clean, isolated environment for the E2E suite before Playwright starts its
// webServers. Runs as a plain script (not Playwright's globalSetup) specifically so the D1
// reset below happens BEFORE any wrangler dev process exists to hold its files open — Windows
// can't delete a file another process has open, and Playwright's globalSetup/webServer start
// ordering isn't something worth depending on to get that right.
import { createHash } from 'node:crypto';
import { existsSync, copyFileSync, rmSync } from 'node:fs';
import { execSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { e2eSql } from './db.mjs';

const adminDir = path.dirname(fileURLToPath(import.meta.url)).replace(/[\\/]e2e$/, '');
const repoRoot = path.resolve(adminDir, '../..');

const envFile = path.join(adminDir, '.env.e2e');
if (!existsSync(envFile)) {
  copyFileSync(path.join(adminDir, '.env.e2e.example'), envFile);
}

// A dedicated persist-to location — never the developer's normal `wrangler dev` local D1
// (which may hold real-ish content they're working with) — reset on every run so the E2E
// installation is uninitialized every time, ready for the first-owner bootstrap.
rmSync(path.join(repoRoot, 'apps/api/.wrangler/e2e-state'), { recursive: true, force: true });

execSync('pnpm --filter @kenresoft-cms/database migrate:e2e', {
  stdio: 'inherit',
  cwd: repoRoot,
});

// The real bootstrap token only ever appears in the Worker's logs, so the suite plants a known one.
const tokenHash = createHash('sha256').update('e2e-bootstrap-token').digest('hex');
e2eSql(
  `INSERT INTO installation_bootstrap (id, token_hash, expires_at) VALUES ('singleton', '${tokenHash}', ${Date.now() + 3_600_000})`,
);
