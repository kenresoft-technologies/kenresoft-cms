import { expect, OWNER, signIn, signOut, test } from './helpers';

// Runs after 01-admin-flows.spec.ts, which creates the owner account used here.
test('signs in, shows the user on their profile, then signs out back to /login', async ({ page }) => {
  await signIn(page);
  await page.goto('/profile');
  await expect(page.locator('#profile-email')).toHaveValue(OWNER.email);
  await signOut(page, OWNER.name);
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
});

test('rejects a wrong password with a visible error, not a stuck spinner', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('Email').fill(OWNER.email);
  await page.getByLabel('Password', { exact: true }).fill('definitely the wrong password');
  await page.getByRole('button', { name: 'Sign in' }).click();

  await expect(page.getByText(/sign in failed|invalid/i)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeEnabled();
});
