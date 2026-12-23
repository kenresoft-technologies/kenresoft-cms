import { SELF, env } from 'cloudflare:test';
import { createDb } from '@kenresoft-cms/database';
import type { FormField } from '@kenresoft-cms/database';
import { describe, expect, it } from 'vitest';

import { clearTestEmails, getTestEmails } from '../src/lib/email';
import { validateSubmission } from '../src/lib/form-submission-validation';
import { buildDedupeKey } from '../src/lib/submit-form';
import { createFormField } from '../src/repositories/form-fields';
import { createForm } from '../src/repositories/forms';

const db = createDb(env.DB);

function field(name: string, fieldType: string, required = false, config: Record<string, unknown> | null = null): FormField {
  return { id: name, formId: 'f', name, label: name, fieldType, required, sortOrder: 0, config } as unknown as FormField;
}

const validate = (fields: FormField[], input: unknown) => validateSubmission(fields, input, new Map());

describe('blank and awkward form values', () => {
  // A browser submits every text input, including the ones left empty.
  it('treats an optional field left blank as not answered, whatever its type', async () => {
    const fields = [
      field('text', 'text'),
      field('textarea', 'textarea'),
      field('email', 'email'),
      field('url', 'url'),
      field('number', 'number'),
      field('date', 'date'),
      field('select', 'select', false, { options: ['a', 'b'] }),
      field('freeSelect', 'select'),
    ];
    for (const blank of ['', '   ', null]) {
      const input = Object.fromEntries(fields.map((f) => [f.name, blank]));
      expect(await validate(fields, input), JSON.stringify(blank)).toEqual({ data: {}, files: {} });
    }
  });

  it.each(['text', 'textarea', 'email', 'url', 'number', 'date', 'select'])(
    'still requires a required %s field, blank or whitespace included',
    async (type) => {
      for (const blank of ['', '   ', null, undefined]) {
        const result = await validate([field('value', type, true)], { value: blank });
        expect(result.issues, JSON.stringify(blank)).toEqual([expect.objectContaining({ path: ['value'] })]);
      }
    },
  );

  it('does not accept text made only of removed characters for a required field', async () => {
    expect((await validate([field('name', 'text', true)], { name: ' <> ' })).issues).toHaveLength(1);
    expect((await validate([field('name', 'textarea', true)], { name: '<<>>' })).issues).toHaveLength(1);
  });

  it('reads an unticked checkbox sent as text as unticked', async () => {
    const fields = [field('agree', 'checkbox')];
    for (const off of ['false', 'FALSE', '0', 'off', '', false, 0]) {
      expect((await validate(fields, { agree: off })).data, JSON.stringify(off)).toEqual({ agree: false });
    }
    for (const on of ['true', 'on', '1', 'yes', 'I agree', true, 1]) {
      expect((await validate(fields, { agree: on })).data, JSON.stringify(on)).toEqual({ agree: true });
    }
    expect((await validate(fields, {})).data).toEqual({});
  });

  it('keeps ordinary answers exactly as before', async () => {
    const fields = [
      field('name', 'text', true),
      field('age', 'number'),
      field('when', 'date'),
      field('plan', 'select', true, { options: ['a', 'b'] }),
    ];
    const result = await validate(fields, { name: ' <b>Ada</b> ', age: '0', when: '2026-01-05', plan: 'b' });
    expect(result.data).toEqual({ name: 'bAda/b', age: 0, when: new Date('2026-01-05'), plan: 'b' });
    expect((await validate(fields, { name: 'Ada', plan: 'c' })).issues).toHaveLength(1);
  });
});

describe('duplicate rule on a date field', () => {
  it('tells different dates apart', () => {
    const key = (date: string) => buildDedupeKey(['email', 'date'], { email: 'a@b.test', date: new Date(date) }, false);
    expect(key('2026-01-05')).not.toBe(key('2026-01-06'));
    expect(key('2026-01-05')).toBe(key('2026-01-05'));
  });
});

describe('submission notification email', () => {
  it('names an attached file and shows a date as a date', async () => {
    const form = await createForm(db, { name: 'Jobs', slug: 'jobs' });
    await env.DB.prepare('UPDATE forms SET notification_emails = ? WHERE id = ?')
      .bind(JSON.stringify(['hr@example.test']), form.id)
      .run();
    await createFormField(db, { formId: form.id, name: 'cv', label: 'CV', fieldType: 'file', required: true, sortOrder: 0, config: null });
    await createFormField(db, { formId: form.id, name: 'start', label: 'Start date', fieldType: 'date', required: true, sortOrder: 1, config: null });
    clearTestEmails();

    const pdf = new Uint8Array(64);
    pdf.set([0x25, 0x50, 0x44, 0x46, 0x2d]);
    const body = new FormData();
    body.set('cv', new File([pdf], 'ada-cv.pdf'));
    body.set('start', '2026-01-05');
    const response = await SELF.fetch('https://example.com/api/v1/public/forms/jobs/submissions', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '198.51.100.77' },
      body,
    });
    expect(response.status).toBe(201);
    await response.json();

    const message = getTestEmails().find((email) => email.to === 'hr@example.test')!;
    for (const part of [message.text, message.html]) {
      expect(part).toContain('ada-cv.pdf');
      expect(part).toContain('2026-01-05');
      expect(part).not.toContain('[object Object]');
      expect(part).not.toContain('T00:00:00');
    }
  });
});
