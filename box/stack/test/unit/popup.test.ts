import { expect, it } from 'vitest';
import { shouldFollowPopup } from '../../src/console-rules.ts';

it('follows a popup from the viewed page only when no agent lease is active', () => {
  const page = { targetId: 'current' };
  const popup = { type: 'page', openerId: 'current' };
  expect(shouldFollowPopup(popup, page, true)).toBe(false);
  expect(shouldFollowPopup(popup, page, false)).toBe(true);
  for (const lease of [true, false]) {
    expect(shouldFollowPopup(popup, undefined, lease)).toBe(false);
    expect(shouldFollowPopup({ ...popup, openerId: 'other' }, page, lease)).toBe(false);
    expect(shouldFollowPopup({ ...popup, type: 'worker' }, page, lease)).toBe(false);
    expect(shouldFollowPopup({ type: 'page' }, page, lease)).toBe(false);
  }
});
