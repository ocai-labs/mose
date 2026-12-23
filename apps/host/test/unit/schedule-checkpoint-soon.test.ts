// The checkpoint after a kept scheduled run on fake timers: 180 s later when the conversation is idle;
// while it is busy, again every 60 s, at most 10 times; never for a gone conversation; one wait per conversation.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHECKPOINT_AFTER_RUN_MS,
  CHECKPOINT_RETRIES,
  CHECKPOINT_RETRY_MS,
  CheckpointSoon,
} from '../../src/schedules/checkpoint-soon.ts';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function setup(initial: 'gone' | 'busy' | 'idle' = 'idle') {
  const state = new Map<string, 'gone' | 'busy' | 'idle'>();
  const flushed: string[] = [];
  const soon = new CheckpointSoon({
    state: conversation => state.get(conversation) ?? initial,
    flush: conversation => void flushed.push(conversation),
  });
  return { soon, state, flushed };
}

describe('CheckpointSoon', () => {
  it('checkpoints an idle conversation 180 s after the run, once even for two runs close together', () => {
    const h = setup();
    h.soon.schedule('topic-1');
    vi.advanceTimersByTime(CHECKPOINT_AFTER_RUN_MS / 2);
    h.soon.schedule('topic-1');
    vi.advanceTimersByTime(CHECKPOINT_AFTER_RUN_MS / 2);
    expect(h.flushed).toEqual([]);
    vi.advanceTimersByTime(CHECKPOINT_AFTER_RUN_MS / 2);
    expect(h.flushed).toEqual(['topic-1']);
    vi.advanceTimersByTime(60 * CHECKPOINT_AFTER_RUN_MS);
    expect(h.flushed).toEqual(['topic-1']);
  });

  it('tries a busy conversation again every 60 s until it is idle', () => {
    const h = setup('busy');
    h.soon.schedule('main');
    vi.advanceTimersByTime(CHECKPOINT_AFTER_RUN_MS + 3 * CHECKPOINT_RETRY_MS);
    expect(h.flushed).toEqual([]);
    h.state.set('main', 'idle');
    vi.advanceTimersByTime(CHECKPOINT_RETRY_MS);
    expect(h.flushed).toEqual(['main']);
  });

  it('gives up after 10 tries, and never checkpoints a gone conversation', () => {
    const h = setup('busy');
    h.soon.schedule('main');
    vi.advanceTimersByTime(CHECKPOINT_AFTER_RUN_MS + CHECKPOINT_RETRIES * CHECKPOINT_RETRY_MS);
    h.state.set('main', 'idle');
    vi.advanceTimersByTime(10 * CHECKPOINT_RETRY_MS);
    expect(h.flushed).toEqual([]);

    h.state.set('topic-2', 'gone');
    h.soon.schedule('topic-2');
    vi.advanceTimersByTime(CHECKPOINT_AFTER_RUN_MS);
    h.state.set('topic-2', 'idle');
    vi.advanceTimersByTime(10 * CHECKPOINT_RETRY_MS);
    expect(h.flushed).toEqual([]);
  });

  it('stops waiting when closed', () => {
    const h = setup();
    h.soon.schedule('main');
    h.soon.close();
    vi.advanceTimersByTime(CHECKPOINT_AFTER_RUN_MS);
    expect(h.flushed).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});
