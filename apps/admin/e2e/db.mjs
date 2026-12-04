// Direct access to the throwaway E2E database, for the two things a browser can't do: read a
// bootstrap token from server logs and click an emailed verification link.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

export function e2eSql(sql) {
  // `sql` is only ever built from this suite's own constants; no double quotes allowed.
  execFileSync(
    `pnpm --filter @kenresoft-cms/database exec wrangler d1 execute DB --local --config ../../wrangler.toml --persist-to ../../apps/api/.wrangler/e2e-state --command "${sql}"`,
    { cwd: repoRoot, shell: true, stdio: 'pipe' },
  );
}
