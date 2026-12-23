import { describe, expect, it } from 'vitest';
import { type SituationInput, situation } from '@/lib/chat/situation.ts';
import { turnOf } from './helpers.tsx';

const open: SituationInput = { link: 'open', turn: turnOf('idle'), holder: 'none' };
const wait = (holder?: 'agent' | 'user') =>
  turnOf('working', { pending: { id: 'p', kind: 'browser', text: 'Sign in', ...(holder ? { holder } : {}) } });

describe('the situation', () => {
  it('is quiet when the page is online and the turn takes messages', () => {
    expect(situation(open)).toEqual({ status: null, bar: null, blocked: { send: false, actions: false } });
  });

  it('says when the host cannot be reached or the page is connecting, and then offers no bar', () => {
    const down = situation({ ...open, link: 'unreachable', turn: undefined, holder: 'user' });
    expect(down).toEqual({ status: 'unreachable', bar: null, blocked: { send: true, actions: true } });
    const connecting = situation({ link: 'connecting', turn: wait(), holder: 'none' });
    expect(connecting).toMatchObject({ status: 'connecting', bar: null, blocked: { send: true, actions: true } });
  });

  it('asks the user to hand the browser back before anything else', () => {
    expect(situation({ ...open, holder: 'user' }).bar).toBe('browserHeld');
    expect(situation({ ...open, turn: wait('user') }).bar).toBe('browserHeld');
    expect(situation({ ...open, turn: { ...wait('user'), blocked: 'noModel' } }).bar).toBe('browserHeld');
  });

  it('asks the user to take over the waiting browser, then says no model is set up', () => {
    expect(situation({ ...open, turn: wait('agent') }).bar).toBe('browserWait');
    expect(situation({ ...open, turn: { ...wait(), blocked: 'noModel' } }).bar).toBe('browserWait');
    expect(situation({ ...open, turn: turnOf('idle', { blocked: 'noModel', input: 'none' }) })).toEqual({
      status: null,
      bar: 'noModel',
      blocked: { send: true, actions: false },
    });
    // A reason a newer host sends that this page does not know is no reason.
    expect(situation({ ...open, turn: turnOf('idle', { blocked: 'quota' }) }).bar).toBeNull();
  });

  it('takes no message without a turn, or when the turn says none', () => {
    expect(situation({ ...open, turn: undefined }).blocked.send).toBe(true);
    expect(situation({ ...open, turn: turnOf('working', { input: 'none' }) }).blocked.send).toBe(true);
    expect(situation({ ...open, turn: turnOf('working') }).blocked.send).toBe(false);
  });
});
