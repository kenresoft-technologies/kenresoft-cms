#!/usr/bin/env node
// Redeploys an *existing* Kenresoft CMS install after pulling in new CMS code — the safe subset
// of scripts/setup.mjs's first-install flow, deliberately leaving out everything that provisions
// new resources or touches secrets/config a running deployment already depends on:
//   - Does NOT create or re-provision D1/R2 (ensureD1/ensureR2 in setup.mjs are also skip-if-
//     present, so re-running full setup wouldn't have duplicated them either — but this script
//     never even calls them, since an update has nothing to provision in the first place).
//   - Does NOT touch BETTER_AUTH_SECRET at all. Applies even after setup.mjs's own fix to check
//     before overwriting it: an update should never even ask.
//   - Does NOT touch CORS_ORIGINS — the admin Worker's URL never changes between deploys of the
//     same Worker, so there's never a new origin to add on an update.
//   - Does NOT re-run the interactive email setup prompt.
// What it does do (bare `pnpm run update`, no flags): pull new code from the "upstream" git
// remote (see lib/git-cli.mjs), install dependencies, apply any new migrations (Drizzle only
// applies ones not yet recorded remotely — safe to run every time), and redeploy both Workers
// with the current code. This is the command an existing deployment should run instead of
// `pnpm run setup` to pick up new CMS changes, precisely because setup.mjs's ensureAuthSecret()
// used to (and other steps still do) prompt/act as if this were a first-ever install.
//
// Targeted reconfiguration: `pnpm run update -- --auth` / `--email` / `--storage` / `--database` /
// `--domain` / `--turnstile` modifies exactly that one configuration category (scripts/lib/
// configure.mjs) and
// does NOT pull code, install deps, or touch any other category — the two concerns (picking up
// new CMS code vs. changing this deployment's own configuration) are deliberately kept separate,
// per this project's non-negotiable rule that a value only ever changes when explicitly
// requested. Add `--ci` for non-interactive use (reads `*_NEW` environment variables instead of
// prompting; an omitted variable always means "leave unchanged" — see configure.mjs). `--domain`
// connects a custom domain to the API Worker via `[[routes]]`/`custom_domain = true` (Cloudflare
// creates the DNS record and route automatically on deploy — no dashboard step needed) and, only
// if explicitly confirmed afterward, disables the *.workers.dev fallback URL — run `--auth` right
// after to point BETTER_AUTH_URL at the new domain and rebuild the admin app against it.
// `--admin-domain` does the same for the Admin Worker's own, separate wrangler.toml, and also
// refreshes the ADMIN_URL secret (used to build password-reset/verification email links) and
// migrates the API's CORS_ORIGINS allow-list (old admin origin replaced in place, every unrelated
// origin preserved, redeploying the API only when CORS actually changed) — never BETTER_AUTH_URL,
// which is a separate, API-side concept (`--auth` changes that one). See scripts/lib/configure.mjs's
// configureAdminDomain for the full sequencing/failure-handling contract.
//
// What to pull: bare `pnpm run update` moves to the latest *release* (a `vX.Y.Z` tag, see
// docs/RELEASING.md), never the unreleased tip of a branch, and prints that release's notes.
// `--version <x>` pins a specific release instead. A deployment deliberately used for *testing*
// unreleased code (e.g. a staging install trying `develop`) can follow a branch per run with
// `--branch <name>`, or set it once via the `UPDATE_BRANCH` environment variable — an explicit
// `--branch` always wins over `UPDATE_BRANCH`. An upstream with no releases yet falls back to its
// default branch (lib/git-cli.mjs).
//
// Usage:
//   pnpm run update [--ci]
//   pnpm run update -- --auth [--ci]
//   pnpm run update -- --email [--ci]
//   pnpm run update -- --storage
//   pnpm run update -- --database
//   pnpm run update -- --domain [--ci]
//   pnpm run update -- --admin-domain [--ci]
//   pnpm run update -- --turnstile [--ci]
//   pnpm run update -- --version 0.9.1      # a specific release instead of the latest
//   pnpm run update -- --branch develop     # or: UPDATE_BRANCH=develop pnpm run update
//
// --ci on the bare (no-category) form specifically answers the one-time "unrelated histories"
// reconciliation prompt lib/git-cli.mjs's pullLatestCode can hit — required for any unattended
// run (a deployer's own CI/CD pipeline), which has no TTY to answer a y/N prompt with. Every
// other step of the bare update already runs with no prompts regardless of --ci.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { pullLatestCode } from './lib/git-cli.mjs';
import { runWranglerInherit } from './lib/wrangler-cli.mjs';
import { buildAndDeployAdmin, checkWorkerOwnership, deployApi, resolveAdminApiUrl } from './lib/deploy-helpers.mjs';
import { readDatabaseId, readWorkerName } from './lib/wrangler-toml.mjs';
import { readInstallStatus, summarizeInstallStatus } from './lib/config-status.mjs';
import {
  configureAdminDomain,
  configureAuth,
  configureDatabase,
  configureDomain,
  configureEmail,
  configureStorage,
  configureTurnstile,
} from './lib/configure.mjs';
import { closePrompt } from './lib/prompt.mjs';
import { parseUpdateArgs } from './lib/update-args.mjs';
import { changelogBetween } from './lib/versioning.mjs';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const RELEASES_URL = 'https://github.com/kenresoft-technologies/kenresoft-cms/releases';
const API_DIR = join(REPO_ROOT, 'apps', 'api');
const ADMIN_DIR = join(REPO_ROOT, 'apps', 'admin');
const WRANGLER_TOML_PATH = join(REPO_ROOT, 'wrangler.toml');
const ADMIN_WRANGLER_TOML_PATH = join(ADMIN_DIR, 'wrangler.toml');

const CONFIGURE_FNS = {
  auth: configureAuth,
  email: configureEmail,
  storage: configureStorage,
  database: configureDatabase,
  domain: configureDomain,
  turnstile: configureTurnstile,
};

async function runTargetedConfigure(configureFn, ci, category) {
  console.log('Kenresoft CMS — update configuration\n');
  const status = readInstallStatus({ apiDir: API_DIR, wranglerTomlPath: WRANGLER_TOML_PATH });
  if (!status.database.configured) {
    throw new Error('This install has not been set up yet — run `pnpm run setup` first.');
  }
  console.log(summarizeInstallStatus(status));

  let result;
  try {
    result = await configureFn({ wranglerTomlPath: WRANGLER_TOML_PATH, apiDir: API_DIR, status, ci });
  } finally {
    closePrompt();
  }
  if (!result.changed) {
    console.log('\nNo changes made.');
    return;
  }
  if (result.redeployNeeded) {
    console.log('\nRedeploying the API Worker with the updated configuration...');
    const apiUrl = deployApi({ apiDir: API_DIR, wranglerTomlPath: WRANGLER_TOML_PATH });
    console.log(`✓ Redeployed: ${apiUrl}`);
    // A Better Auth URL change is the one category the admin app's own build depends on
    // (VITE_API_URL) — see resolveAdminApiUrl's own comment. Every other category (email,
    // storage, database) has no bearing on what URL the admin app should call.
    if (category === 'auth') {
      console.log('Rebuilding and redeploying the admin app against the updated URL...');
      const adminApiUrl = resolveAdminApiUrl({ wranglerTomlPath: WRANGLER_TOML_PATH, deployedWorkerUrl: apiUrl });
      const adminUrl = buildAndDeployAdmin({ repoRoot: REPO_ROOT, adminDir: ADMIN_DIR, apiUrl: adminApiUrl });
      console.log(`✓ Admin redeployed: ${adminUrl}`);
    }
  } else {
    console.log('\n✓ Change applied (took effect immediately — no redeploy needed for this field).');
  }
}

// The Admin Worker's own domain configuration lives in a completely separate wrangler.toml
// (apps/admin/wrangler.toml) — configureAdminDomain deploys it directly and refreshes ADMIN_URL
// itself, so unlike every other category it never delegates to a caller-side redeploy step.
async function runAdminDomainConfigure(ci) {
  console.log('Kenresoft CMS — update configuration\n');
  let result;
  try {
    result = await configureAdminDomain({
      adminWranglerTomlPath: ADMIN_WRANGLER_TOML_PATH,
      adminDir: ADMIN_DIR,
      apiWranglerTomlPath: WRANGLER_TOML_PATH,
      apiDir: API_DIR,
      ci,
    });
  } finally {
    closePrompt();
  }
  console.log(result.changed ? '\n✓ Admin domain configuration updated.' : '\nNo changes made.');
}

const RELEASE_NOTES_MAX_LINES = 60;

// What the update brought: every CHANGELOG.md release section after the old version up to the
// new one. Long notes are cut short with a pointer to the full text, so the rest of the update's
// output (migrations, deploys) doesn't scroll away.
function printReleaseNotes(fromVersion, toVersion) {
  let notes = '';
  try {
    notes = changelogBetween(readFileSync(join(REPO_ROOT, 'CHANGELOG.md'), 'utf8').replace(/\r\n/g, '\n'), fromVersion, toVersion);
  } catch {
    return;
  }
  if (!notes) return;
  const lines = notes.split('\n');
  console.log(`\nWhat's new since v${fromVersion ?? '?'}:\n`);
  console.log(lines.slice(0, RELEASE_NOTES_MAX_LINES).map((line) => `  ${line}`).join('\n'));
  if (lines.length > RELEASE_NOTES_MAX_LINES) {
    console.log(`\n  … the rest is in CHANGELOG.md, or on GitHub: ${RELEASES_URL}`);
  }
  console.log('');
}

async function main() {
  const { ci, branch, version, category } = parseUpdateArgs(process.argv.slice(2));
  if (category === 'admin-domain') {
    await runAdminDomainConfigure(ci);
    return;
  }
  if (category) {
    await runTargetedConfigure(CONFIGURE_FNS[category], ci, category);
    return;
  }

  console.log('Kenresoft CMS — update an existing install\n');
  console.log('This never touches your secrets, D1/R2 resources, CORS config, or other application configuration.\n');
  if (branch) console.log(`Pulling explicitly requested branch: ${branch}\n`);

  const { fromVersion, toVersion } = await pullLatestCode(REPO_ROOT, { branch, version, ci });
  if (toVersion && fromVersion !== toVersion) printReleaseNotes(fromVersion, toVersion);

  console.log('\nInstalling dependencies...');
  execFileSync('pnpm', ['install'], { cwd: REPO_ROOT, stdio: 'inherit', shell: true });

  // Both checks read wrangler.toml *after* the pull above — its own tracked template content
  // could in principle have changed upstream (a merge conflict resolved the "wrong" way), and
  // what matters here is the config about to actually be deployed, not a pre-pull snapshot of it.
  //
  // A never-set-up clone's wrangler.toml has no database_id (ensureD1() in setup.mjs is what
  // writes it in) — reported by a real user who ran this before ever running `pnpm run setup`.
  // Without this check, migrations-apply below would fail confusingly (no D1 database configured
  // for the "DB" binding at all), or — worse, if it got past that — `wrangler deploy`'s own
  // automatic provisioning would silently kick in and half-provision a deployment missing every
  // other step setup.mjs is responsible for (BETTER_AUTH_SECRET never set, CORS never wired,
  // admin origin never added), leaving a broken, confusing, and insecure deployment behind.
  const databaseId = readDatabaseId(WRANGLER_TOML_PATH);
  if (!databaseId) {
    throw new Error(
      'wrangler.toml has no database_id. Usually this means the install has not been set up yet ' +
        '— run `pnpm run setup` first, then use `pnpm run update` for future updates. If this is ' +
        "an already-live deployment, wrangler.toml's own values may instead have just been reset " +
        'by the code pull above (a known issue for installs scaffolded before this project\'s ' +
        'create-tool switched to a real `git clone` — see docs/DEPLOYMENT.md\'s "Updating an ' +
        'existing install" section): check `git log -p -- wrangler.toml` for a merge commit that ' +
        'replaced your real values with the generic template\'s placeholders, and restore your ' +
        'own database_id/bucket_name/BETTER_AUTH_URL from there rather than re-running `setup`, ' +
        'which would provision new resources instead of recovering the old ones.',
    );
  }

  // The other real, reported incident this guards against: `wrangler deploy` has no "already
  // exists" failure mode, so redeploying to a Worker name shared by a *different* deployment in
  // this same Cloudflare account (every fork of this template ships the same default name)
  // would silently overwrite it — this already happened for real. See checkWorkerOwnership's own
  // comment (scripts/lib/deploy-helpers.mjs) for the full reasoning. Deliberately hard-refuses
  // rather than prompting — unlike scripts/setup.mjs, this script is meant to run with zero
  // prompts, and there's no safe automatic choice to make on the update path (only setup.mjs's
  // interactive collision handling can pick a new name).
  const apiWorkerName = readWorkerName(WRANGLER_TOML_PATH);
  const ownership = checkWorkerOwnership({ workerName: apiWorkerName, cwd: API_DIR, expectedDatabaseId: databaseId });
  if (ownership.status === 'foreign') {
    throw new Error(
      `Refusing to deploy: the Worker "${apiWorkerName}" in this Cloudflare account is currently ` +
        `bound to a different D1 database (${ownership.liveDatabaseId}) than this install's own ` +
        `wrangler.toml (${databaseId}) — it belongs to a different deployment, and redeploying ` +
        'would silently overwrite it. If this install\'s Worker was genuinely renamed on ' +
        'purpose, update wrangler.toml\'s top-level `name` field to match reality; otherwise ' +
        'investigate before running this again.',
    );
  }

  console.log('\nApplying any new database migrations...');
  // "DB" (the binding, not the database's own name) — stays correct even for an install whose
  // database_name differs from the default (e.g. after setup.mjs's collision-driven rename when
  // an "already exists" conflict came up during provisioning).
  runWranglerInherit(
    ['d1', 'migrations', 'apply', 'DB', '--remote', '--config', WRANGLER_TOML_PATH],
    { cwd: API_DIR },
  );

  const apiUrl = deployApi({ apiDir: API_DIR, wranglerTomlPath: WRANGLER_TOML_PATH });
  console.log(`\n✓ API redeployed: ${apiUrl}`);

  // deployApi() reports the *.workers.dev address whenever that is still enabled, even when the
  // install uses a custom domain, so the admin app must not be built against it directly.
  const adminApiUrl = resolveAdminApiUrl({ wranglerTomlPath: WRANGLER_TOML_PATH, deployedWorkerUrl: apiUrl });
  const adminUrl = buildAndDeployAdmin({ repoRoot: REPO_ROOT, adminDir: ADMIN_DIR, apiUrl: adminApiUrl });
  console.log(`\n✓ Admin redeployed: ${adminUrl}`);

  console.log('\n✓ Update complete — no secrets, resources, or CORS config were touched.');
  console.log('  Update guide:    https://docs.kenresoft.com/cms/deployment/updates/');
  console.log('  Troubleshooting: https://docs.kenresoft.com/cms/troubleshooting/updates/');
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
