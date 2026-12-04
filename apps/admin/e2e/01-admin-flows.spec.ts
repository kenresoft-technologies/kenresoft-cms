import { e2eSql } from './db.mjs';
import { API_URL, expect, OWNER, PASSWORD, signIn, signOut, test } from './helpers';

// Numbered so this file runs first (single worker, playwright.config.ts): it creates the
// deployment's owner, which 02-login.spec.ts signs in as.
test.describe.configure({ mode: 'serial' });

test.describe('admin flows (owner)', () => {
  test.beforeAll(async ({ request }) => {
    const response = await request.post(`${API_URL}/api/v1/system/bootstrap/complete`, {
      data: { token: 'e2e-bootstrap-token', email: OWNER.email, password: PASSWORD, name: OWNER.name },
    });
    expect(response.status()).toBe(201);
  });

  test('creates a content type, adds a field, and publishes an entry', async ({ page }) => {
    await signIn(page);

    await page.goto('/content-types');
    await page.getByRole('button', { name: 'New content type' }).click();
    await page.getByLabel('Name').fill('E2E Blog Post');
    await page.getByLabel('Slug').fill('e2e-blog-post');
    await page.getByRole('button', { name: 'Create content type' }).click();
    await expect(page.getByText('Content type created')).toBeVisible();

    // Creating one lands on its schema editor.
    await page.waitForURL(/\/content-types\/[^/]+\/schema$/);

    await page.getByRole('button', { name: 'Add field' }).click();
    await page.getByLabel('Name', { exact: true }).fill('title');
    await page.getByLabel('Label').fill('Title');
    await page.getByRole('button', { name: 'Add field' }).click();
    await expect(page.getByText('Field added')).toBeVisible();

    // A throwaway second field, added just to prove edit and delete both work end-to-end
    // (docs/ARCHITECTURE.md — the field-editing gap this whole suite addition traces back to).
    await page.getByRole('button', { name: 'Add field' }).click();
    await page.getByLabel('Name', { exact: true }).fill('subtitle');
    await page.getByLabel('Label').fill('Subtitle');
    await page.getByRole('button', { name: 'Add field' }).click();

    const subtitleRow = page.getByRole('row', { name: /subtitle/ });
    await subtitleRow.getByRole('button', { name: 'Edit Subtitle' }).click();
    await page.getByLabel('Label').fill('Byline');
    await page.getByRole('button', { name: 'Save field' }).click();
    await expect(page.getByText('Field updated')).toBeVisible();
    await expect(page.getByRole('row', { name: /byline/i })).toBeVisible();

    await page.getByRole('row', { name: /byline/i }).getByRole('button', { name: /^Delete/ }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
    await expect(page.getByText('Field deleted')).toBeVisible();
    await expect(page.getByRole('row', { name: /byline/i })).toHaveCount(0);

    // Renaming the content type itself — the other half of the same gap (only fields were
    // uneditable before; the content type's own name/slug had no PATCH route either).
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await page.getByLabel('Name', { exact: true }).fill('E2E Blog Post (renamed)');
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.getByText('Content type updated')).toBeVisible();
    await expect(page.getByText('E2E Blog Post (renamed)').first()).toBeVisible();

    await page.getByRole('tab', { name: 'Entries' }).click();
    await page.getByRole('link', { name: 'New entry' }).click();

    await page.getByLabel('Slug', { exact: true }).fill('e2e-hello-world');
    await page.getByRole('textbox', { name: 'Title', exact: true }).fill('Hello from Playwright');
    await page.getByRole('button', { name: 'Save & publish' }).click();

    // A new entry stays open in its own editor; the published status is asserted on the list.
    await expect(page.getByText('Entry created')).toBeVisible();
    await page.waitForURL(/\/entries\/(?!new)[^/]+$/);
    await page.goto(page.url().replace(/\/entries\/[^/]+$/, ''));
    const row = page.getByRole('row', { name: /e2e-hello-world/ });
    await expect(row.getByText('published')).toBeVisible();
  });

  test('creates a form, adds a field, and sees a public submission in the inbox', async ({ page, request }) => {
    await signIn(page);

    await page.goto('/forms');
    await page.getByRole('button', { name: 'New form' }).click();
    await page.getByLabel('Name').fill('E2E Contact');
    await page.getByLabel('Slug').fill('e2e-contact');
    await page.getByRole('button', { name: 'Create form' }).click();

    await page.getByRole('row', { name: /E2E Contact/ }).click();
    await page.waitForURL(/\/forms\/[^/]+$/);
    const formId = page.url().split('/forms/')[1];

    await page.getByRole('button', { name: 'Add field' }).click();
    await page.getByLabel('Name', { exact: true }).fill('message');
    await page.getByLabel('Label').fill('Message');
    await page.getByRole('button', { name: 'Add field' }).click();
    await expect(page.getByText('Field added')).toBeVisible();

    // The public submission endpoint is unauthenticated — submitted via a plain HTTP request
    // (Playwright's request fixture, not the page's cookies), the same way a real visitor's
    // browser would call it.
    const response = await request.post(`${API_URL}/api/v1/public/forms/e2e-contact/submissions`, {
      data: { message: 'Hello from Playwright' },
    });
    expect(response.status()).toBe(201);

    await page.goto(`/forms/${formId}/submissions`);
    await expect(page.getByText('No submissions yet')).not.toBeVisible();
    await expect(page.locator('table tbody tr')).toHaveCount(1);
  });

  test('adds a user with a temporary password, then removes them', async ({ page }) => {
    await signIn(page);

    const inviteeEmail = `e2e-invitee-${Date.now()}@kenresoft.test`;

    await page.goto('/users');
    await page.getByRole('button', { name: 'Add user' }).click();
    await page.getByLabel('Name').fill('E2E Invitee');
    await page.getByLabel('Email').fill(inviteeEmail);
    await page.getByRole('button', { name: 'Create user' }).click();
    await expect(page.getByText('User created')).toBeVisible();

    // The one-time temporary password dialog — a real random value, not a placeholder.
    await expect(page.getByRole('heading', { name: 'E2E Invitee was added' })).toBeVisible();
    const temporaryPassword = await page.getByLabel('Temporary password').inputValue();
    expect(temporaryPassword.length).toBeGreaterThan(16);
    await page.getByRole('button', { name: 'Done' }).click();

    const inviteeRow = page.getByRole('row', { name: /E2E Invitee/ });
    await expect(inviteeRow).toBeVisible();

    // The actual bug report this covers: sign out of the admin session, then sign in through
    // the real login UI as the just-created user with the copied temporary password — not just
    // asserting the password's shape, or that the API accepts it directly.
    await signOut(page, OWNER.name);

    // Stands in for clicking the emailed verification link, which sign-in requires.
    e2eSql(`UPDATE user SET email_verified = 1 WHERE email = '${inviteeEmail}'`);
    await signIn(page, inviteeEmail, temporaryPassword);
    await expect(page.getByRole('button', { name: /^[A-Z]{1,2} E2E Invitee$/ })).toBeVisible();

    // Back to the owner to clean up.
    await signOut(page, 'E2E Invitee');
    await signIn(page);

    await page.goto('/users');
    await expect(inviteeRow).toBeVisible();
    await inviteeRow.getByRole('button', { name: /^Remove/ }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Remove' }).click();
    await expect(page.getByText('User removed')).toBeVisible();
    await expect(page.getByRole('row', { name: /E2E Invitee/ })).toHaveCount(0);
  });

  test('creates a global variable, edits its value, sees it on the public API, then deletes it', async ({
    page,
    request,
  }) => {
    await signIn(page);

    await page.goto('/global-variables');
    await page.getByRole('button', { name: 'New variable' }).click();
    await page.getByLabel('Key').fill('phone_number');
    await page.getByLabel('Value').fill('555-0100');
    await page.getByRole('button', { name: 'Create variable' }).click();
    await expect(page.getByText('Variable created')).toBeVisible();

    const publicRes = await request.get(`${API_URL}/api/v1/public/global-variables`);
    expect(await publicRes.json()).toMatchObject({ phone_number: '555-0100' });

    const row = page.getByRole('row', { name: /phone_number/ });
    await row.getByRole('button', { name: 'Edit phone_number' }).click();
    await page.getByLabel('Value').fill('555-0199');
    await page.getByRole('button', { name: 'Save value' }).click();
    await expect(page.getByText('Variable updated')).toBeVisible();
    await expect(row.getByText('555-0199')).toBeVisible();

    await row.getByRole('button', { name: 'Delete phone_number' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
    await expect(page.getByText('Variable deleted')).toBeVisible();
    await expect(page.getByRole('row', { name: /phone_number/ })).toHaveCount(0);
  });

  test('creates a form from the Examples template with its fields pre-added', async ({ page }) => {
    await signIn(page);

    await page.goto('/forms');
    await page.getByRole('button', { name: 'Examples' }).click();
    await page.getByRole('button', { name: 'Use template' }).first().click();
    await expect(page.getByText('Contact form created')).toBeVisible();

    await page.waitForURL(/\/forms\/[^/]+$/);
    await expect(page.getByRole('row', { name: /name/ })).toBeVisible();
    await expect(page.getByRole('row', { name: /email/ })).toBeVisible();
    await expect(page.getByRole('row', { name: /message/ })).toBeVisible();
  });
});
