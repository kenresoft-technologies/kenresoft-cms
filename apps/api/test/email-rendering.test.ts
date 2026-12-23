import { describe, expect, it } from 'vitest';

import { renderEmailTemplate } from '../src/lib/email-templates/render';
import { buildBodies } from '../src/lib/email/compose';
import { sanitizeReplyHtml } from '../src/lib/html-sanitizer';
import { sanitizeEmailHtml } from '../src/lib/raw-html-sanitizer';

describe('composed email and reply HTML', () => {
  // The admin editor already writes `&` as `&amp;`, so escaping it again showed "&amp;" to readers.
  it('keeps the references the editor produces instead of escaping them twice', () => {
    expect(sanitizeReplyHtml('<p>Tom &amp; Jerry&nbsp;&lt;3 &#39;hi&#39;</p>')).toBe('<p>Tom &amp; Jerry&nbsp;&lt;3 &#39;hi&#39;</p>');
    expect(sanitizeReplyHtml('<a href="https://x.test/?a=1&amp;b=2">x</a>')).toBe('<a href="https://x.test/?a=1&amp;b=2">x</a>');
    expect(buildBodies('<p>Tom &amp; Jerry</p>').text).toBe('Tom & Jerry');
  });

  it('still escapes a bare ampersand, and is stable when applied twice', () => {
    expect(sanitizeReplyHtml('<p>a & b</p>')).toBe('<p>a &amp; b</p>');
    const once = sanitizeReplyHtml('<p title="x">a & b &amp; c <a href="/a?b=1&c=2">d</a></p>');
    expect(sanitizeReplyHtml(once)).toBe(once);
  });

  it.each([
    'javascript&colon;alert(1)',
    'javascript&#58;alert(1)',
    'javascript&#x3a;alert(1)',
    '&#106;avascript:alert(1)',
    'java&Tab;script:alert(1)',
    'java&NewLine;script&colon;alert(1)',
    'data&colon;text/html,x',
    '&sol;&sol;evil.test',
    '&#47;&#47;evil.test',
  ])('drops a link whose unsafe address is hidden behind references: %s', (href) => {
    expect(sanitizeReplyHtml(`<a href="${href}">x</a>`)).toBe('<a>x</a>');
  });

  it('cannot turn a reference in text into markup', () => {
    expect(sanitizeReplyHtml('&lt;script&gt;alert(1)&lt;/script&gt;')).toBe('&lt;script&gt;alert(1)&lt;/script&gt;');
  });
});

describe('email template subject', () => {
  const template = { subject: 'Hello {{user.name}}', bodyHtml: '<p>{{user.name}}</p>', plainText: null };

  it('shows names as typed, because a subject is not HTML', () => {
    const rendered = renderEmailTemplate(template, { 'user.name': "Ada O'Brien & Co <x>" });
    expect(rendered.subject).toBe("Hello Ada O'Brien & Co <x>");
    expect(rendered.html).toContain('Ada O&#39;Brien &amp; Co &lt;x&gt;');
  });

  it('can never be split into a second header line', () => {
    const rendered = renderEmailTemplate(template, { 'user.name': 'Ada\r\nBcc: all@example.test\u0000' });
    expect(rendered.subject).toBe('Hello Ada Bcc: all@example.test');
  });
});

describe('tracking pixels in designed emails', () => {
  it.each([
    'style="width: 1px; height: 1px"',
    'style="display:block; width : 1px ;"',
    'style="height: 0"',
    'width=" 1 "',
    'width="1px"',
  ])('drops an image sized with %s', (attrs) => {
    expect(sanitizeEmailHtml(`<p>a<img src="https://t.test/p.gif" ${attrs}>b</p>`)).toBe('<p>ab</p>');
  });

  it.each(['style="width: 100px"', 'style="max-width: 1px"', 'width="10"', 'style="border-width: 1px; width: 20px"'])(
    'keeps an image sized with %s',
    (attrs) => {
      expect(sanitizeEmailHtml(`<img src="https://t.test/p.gif" ${attrs}>`)).toContain('<img');
    },
  );
});
