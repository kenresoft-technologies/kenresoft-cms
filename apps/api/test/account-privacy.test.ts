import { SELF, env } from 'cloudflare:test';
import { auditLog, createDb } from '@kenresoft-cms/database';
import { describe, expect, it } from 'vitest';

import { clearTestEmails, getTestEmails } from '../src/lib/email';
import { listAuditLog } from '../src/repositories/audit-log';
import { consumePasswordResetToken, createPasswordResetToken } from '../src/repositories/password-reset';
import { consumeRecoveryCode, replaceRecoveryCodes } from '../src/repositories/recovery-codes';
import { getUserByEmail, updateUserInternalNotes } from '../src/repositories/users';
import { signUpVerifiedAndGetCookie, withExpectedInternalRejection } from './helpers/auth';

const db = createDb(env.DB);
const ADMIN = 'https://example.com/api/v1/admin';
const OWNER = 'privacy-owner@example.test';

const post = (url: string, body: unknown, cookie?: string) =>
  SELF.fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body),
  });

describe('staff notes about an account (real D1)', () => {
  it('are never returned to the person they are about', async () => {
    const ownerCookie = await signUpVerifiedAndGetCookie(OWNER);
    const cookie = await signUpVerifiedAndGetCookie('noted@example.test');
    const noted = (await getUserByEmail(db, 'noted@example.test'))!;
    await updateUserInternalNotes(db, noted.id, 'SECRET-NOTE');

    const session = await SELF.fetch('https://example.com/api/v1/auth/get-session', { headers: { Cookie: cookie } });
    const sessionText = await session.text();
    expect(sessionText).toContain('noted@example.test');
    expect(sessionText).not.toContain('SECRET-NOTE');

    const own = await (await SELF.fetch(`${ADMIN}/users`, { headers: { Cookie: cookie } })).text();
    expect(own).toContain('noted@example.test');
    expect(own).not.toContain('SECRET-NOTE');

    // Other staff still see it.
    expect(await (await SELF.fetch(`${ADMIN}/users`, { headers: { Cookie: ownerCookie } })).text()).toContain('SECRET-NOTE');
  });
});

describe('email addresses typed with different letter case (real D1)', () => {
  it('still finds the account for password reset, recovery codes and Add User', async () => {
    const ownerCookie = await signUpVerifiedAndGetCookie(OWNER);
    const owner = (await getUserByEmail(db, OWNER))!;
    clearTestEmails();

    await (await post('https://example.com/api/v1/public/password-reset/request', { email: 'Privacy-Owner@Example.test' })).json();
    expect(getTestEmails().map((email) => email.to)).toEqual([OWNER]);

    const duplicate = await post(`${ADMIN}/users`, { name: 'Again', email: 'PRIVACY-OWNER@example.test' }, ownerCookie);
    expect(duplicate.status).toBe(400);
    expect(await duplicate.json()).toEqual({ error: 'A user with that email already exists' });

    const [code] = await replaceRecoveryCodes(db, owner.id, 1);
    const redeem = await post('https://example.com/api/v1/public/recovery/redeem', {
      email: 'PRIVACY-owner@example.test',
      code,
      newPassword: 'a completely different passphrase',
    });
    expect(redeem.status).toBe(200);
    await redeem.json();
  });
});

describe('single-use secrets used twice at the same moment (real D1)', () => {
  it('lets a password-reset token through once', async () => {
    await signUpVerifiedAndGetCookie(OWNER);
    const owner = (await getUserByEmail(db, OWNER))!;
    const token = await createPasswordResetToken(db, owner.id);

    const results = await Promise.all(Array.from({ length: 5 }, () => consumePasswordResetToken(db, token)));
    expect(results.filter((id) => id !== null)).toEqual([owner.id]);
  });

  it('lets a recovery code through once', async () => {
    await signUpVerifiedAndGetCookie(OWNER);
    const owner = (await getUserByEmail(db, OWNER))!;
    const [code] = await replaceRecoveryCodes(db, owner.id);

    const results = await Promise.all(Array.from({ length: 5 }, () => consumeRecoveryCode(db, owner.id, code!)));
    expect(results.filter(Boolean)).toHaveLength(1);
  });
});

describe('the Owner stays hidden from admins (real D1)', () => {
  it("404s revoking one of the Owner's sessions, and leaves it signed in", async () => {
    await signUpVerifiedAndGetCookie(OWNER);
    const adminCookie = await signUpVerifiedAndGetCookie('privacy-admin@example.test', { role: 'admin' });
    const owner = (await getUserByEmail(db, OWNER))!;
    const sessionId = (await env.DB.prepare('SELECT id FROM session WHERE user_id = ?').bind(owner.id).first<{ id: string }>())!.id;

    const response = await SELF.fetch(`${ADMIN}/users/${owner.id}/sessions/${sessionId}`, {
      method: 'DELETE',
      headers: { Cookie: adminCookie },
    });
    expect(response.status).toBe(404);
    expect(await env.DB.prepare('SELECT id FROM session WHERE id = ?').bind(sessionId).first()).not.toBeNull();
  });

  it('shows admins system events and failed sign-ins, but not ones naming the Owner', async () => {
    await signUpVerifiedAndGetCookie(OWNER);
    await env.DB.exec('DELETE FROM audit_log');
    const owner = (await getUserByEmail(db, OWNER))!;
    const rows = [
      { action: 'system.event' },
      { action: 'auth.sign_in_failed', targetType: 'user', actorLabel: 'someone@example.test' },
      { action: 'auth.sign_in_failed.owner', targetType: 'user', actorLabel: OWNER.toUpperCase() },
      { action: 'password.reset.owner', targetType: 'user', targetId: owner.id, actorLabel: 'password-reset' },
      { action: 'owner.acted', actorUserId: owner.id },
    ];
    for (const row of rows) await db.insert(auditLog).values(row);

    const visible = await listAuditLog(db, { hideOwner: true });
    expect(visible.map((row) => row.action).sort()).toEqual(['auth.sign_in_failed', 'system.event']);
    expect(await listAuditLog(db)).toHaveLength(rows.length);
  });
});

describe('failed sign-in audit entries (real D1)', () => {
  it('do not store an unbounded address from an anonymous caller', async () => {
    const email = `${'a'.repeat(5000)}@example.test`;
    await withExpectedInternalRejection(async () => {
      const response = await post('https://example.com/api/v1/auth/sign-in/email', { email, password: 'wrong password here' });
      expect(response.status).toBeGreaterThanOrEqual(400);
      await response.text();
    });
    const { results } = await env.DB.prepare("SELECT actor_label FROM audit_log WHERE action = 'auth.sign_in_failed'").all<{ actor_label: string }>();
    for (const row of results) expect(row.actor_label.length).toBeLessThanOrEqual(320);
  });
});
