import { describe, expect, it, vi } from 'vitest';

import { htmlToMarkdown, markdownToHtml, normalizeTaskListHtml, toStoredRichTextHtml } from '@/lib/rich-text-markdown';

// A custom element's constructor runs as soon as its tag is parsed into a live document, and never
// in an inert one — the same line that decides whether an image's onerror handler runs, which jsdom
// can't show directly because it doesn't load images.
const constructed = vi.fn();
class Probe extends HTMLElement {
  constructor() {
    super();
    constructed();
  }
}
customElements.define('x-probe', Probe);

describe('rich text and Markdown conversion', () => {
  it('never brings the HTML it converts to life', () => {
    const probe = '<x-probe></x-probe>';
    const taskList = `<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><label><input type="checkbox"></label><div><p>a${probe}</p></div></li></ul>`;
    markdownToHtml(`${probe}\n\n- [ ] todo ${probe}`);
    htmlToMarkdown(taskList);
    toStoredRichTextHtml(taskList);
    normalizeTaskListHtml(`<ul><li><input type="checkbox"> todo ${probe}</li></ul>`);
    expect(constructed).not.toHaveBeenCalled();

    // The probe does notice a live document.
    document.createElement('div').innerHTML = probe;
    expect(constructed).toHaveBeenCalledTimes(1);
  });

  it('keeps everything at the start of the content', () => {
    expect(markdownToHtml('Hello **there**').trim()).toBe('<p>Hello <strong>there</strong></p>');
    expect(normalizeTaskListHtml('plain <input type="checkbox"> text')).toBe('plain <input type="checkbox"> text');
    expect(normalizeTaskListHtml('<!-- note --><p>x</p><input type="checkbox">')).toBe('<!-- note --><p>x</p><input type="checkbox">');
  });
});
