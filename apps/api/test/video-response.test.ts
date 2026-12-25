import { describe, expect, it } from 'vitest';

import { parseRange } from '../src/lib/video-response';

describe('parseRange', () => {
  it.each([
    [undefined, 'none'],
    ['bytes=0-', { start: 0, end: 99 }],
    ['bytes=0-1', { start: 0, end: 1 }],
    ['bytes=90-500', { start: 90, end: 99 }],
    ['bytes=-10', { start: 90, end: 99 }],
    ['bytes=-500', { start: 0, end: 99 }],
    ['bytes=100-', 'unsatisfiable'],
    ['bytes=-0', 'unsatisfiable'],
    ['bytes=5-2', 'none'],
    ['bytes=-', 'none'],
    ['bytes=0-1,5-6', 'none'],
    ['items=0-1', 'none'],
  ])('reads %s of a 100-byte file', (header, expected) => {
    expect(parseRange(header, 100)).toEqual(expected);
  });
});
