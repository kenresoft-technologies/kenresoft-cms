import { randomInt } from 'node:crypto';
import { expect, test as base, type Page } from '@playwright/test';

export const API_URL = 'http://localhost:8788';
export const PASSWORD = 'correct horse battery staple';
export const OWNER = { name: 'E2E Admin', email: 'e2e-owner@kenresoft.test' };

// Every test gets its own rate-limit bucket (lib/client-ip.ts's trusted-proxy headers), so the
// suite's many sign-ins don't trip the real 10-per-minute auth limit.
export const test = base.extend({
  context: async ({ context }, provide) => {
    await context.route(`${API_URL}/api/v1/auth/**`, async (route) => {
      await route.continue({
        headers: {
          ...route.request().headers(),
          'x-kenresoft-proxy-secret': 'e2e-proxy-secret',
          'x-kenresoft-client-ip': ip,
        },
      });
    });
    const ip = `10.${randomInt(255)}.${randomInt(255)}.${randomInt(255)}`;
    await provide(context);
  },
});

export async function signIn(page: Page, email = OWNER.email, password = PASSWORD) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL('/');
}

export async function signOut(page: Page, name: string) {
  // The account menu button's accessible name is the avatar initials followed by the name.
  await page.getByRole('button', { name: new RegExp(`^[A-Z]{1,2} ${name}$`) }).click();
  await page.getByRole('menuitem', { name: 'Sign out' }).click();
  await page.waitForURL('/login');
}

export { expect };
