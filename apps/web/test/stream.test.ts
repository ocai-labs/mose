import type { TaskReport } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import {
  chatEntries,
  conversationEntries,
  groupStatus,
  hostOf,
  replyBubble,
  stepStatus,
  stepsPicture,
  stepsReport,
  stepsState,
  stepsUrl,
  stepTitle,
} from '@/lib/chat/stream.ts';
import { agent, renderMessages, step, turnOf, user } from './helpers.tsx';

describe('conversation grouping', () => {
  it('keeps messages and collapses each run of steps into one group', () => {
    const entries = chatEntries([
      user('u', 'hi'),
      step('t1', 'memory_search'),
      step('t2', 'browser_navigate'),
      agent('a', 'done'),
      step('t3', 'memory_search'),
      { id: 'n', kind: 'notice', text: 'The browser restarted' },
      step('t4', 'browser.click'),
    ]);
    expect(
      entries.map(entry => (entry.type === 'steps' ? `steps:${entry.items.length}:${entry.browser}` : entry.item.id)),
    ).toEqual(['u', 'steps:2:true', 'a', 'steps:1:false', 'n', 'steps:1:true']);
    // A group is named by its first step, so it keeps its key as steps join it.
    expect(entries[1]).toMatchObject({ type: 'steps', id: 't1' });
  });

  it("keeps one task's steps in one card: narration between them joins the run, the answer does not", () => {
    const narrate = (id: string, text: string, turnId: string) => ({
      ...agent(id, text),
      phase: 'commentary' as const,
      turnId,
    });
    const inTurn = (id: string, turnId: string) => ({ ...step(id, 'browser_navigate'), turnId });
    const entries = chatEntries([
      user('u', 'three cities'),
      narrate('c0', 'One by one.', 'T1'),
      inTurn('s1', 'T1'),
      narrate('c1', 'Denver done, Phoenix next.', 'T1'),
      inTurn('s2', 'T1'),
      narrate('c2', 'Phoenix done, Miami next.', 'T1'),
      inTurn('s3', 'T1'),
      agent('a', 'All three.', { phase: 'final_answer', turnId: 'T1' }),
      // The next turn's narration and steps start their own card.
      user('u2', 'and Boston'),
      inTurn('s4', 'T2'),
    ]);
    expect(
      entries.map(entry =>
        entry.type === 'steps' ? `steps:${entry.items.length}:${entry.notes.length}` : entry.item.id,
      ),
    ).toEqual(['u', 'c0', 'steps:3:2', 'a', 'u2', 'steps:1:0']);
  });

  it('draws a run that used the browser, not one that did not, whose narration shows as replies', () => {
    const entries = conversationEntries([
      user('u', 'draw a cat'),
      { ...step('s1', 'image_generate'), turnId: 'T1' },
      agent('c1', 'Drawing it now.', { phase: 'commentary', turnId: 'T1' }),
      { ...step('s2', 'image_generate'), turnId: 'T1' },
      agent('a', 'Here it is.', { phase: 'final_answer', turnId: 'T1' }),
      user('u2', 'open python.org'),
      { ...step('s3', 'web_search'), turnId: 'T2' },
      { ...step('s4', 'browser_navigate'), turnId: 'T2' },
    ]);
    expect(entries.map(entry => (entry.type === 'steps' ? `steps:${entry.items.length}` : entry.item.id))).toEqual([
      'u',
      'c1',
      'a',
      'u2',
      'steps:2',
    ]);
  });

  it('draws no step line in the conversation for a search or a picture, only the replies', () => {
    const html = renderMessages(turnOf('idle'), [
      user('u', 'draw a cat'),
      step('s1', 'image_generate', { turnId: 'T1', presentation: { title: 'Make an image' } }),
      agent('a', 'Here it is.', { phase: 'final_answer', turnId: 'T1', done: true }),
    ]);
    expect(html).toContain('Here it is.');
    expect(html).not.toContain('Make an image');
    expect(html).not.toContain('trace-collapsible');
  });

  it('starts a new card for a step of another turn, even with nothing between', () => {
    const entries = chatEntries([
      { ...step('s1', 'browser_navigate'), turnId: 'T1' },
      { ...step('s2', 'browser_navigate'), turnId: 'T2' },
    ]);
    expect(entries.filter(entry => entry.type === 'steps')).toHaveLength(2);
  });

  it("skips kinds this page does not know (a newer host's)", () => {
    const entries = chatEntries([user('u', 'hi'), { id: 'x', kind: 'hologram' } as never, agent('a', 'ok')]);
    expect(entries.map(entry => (entry.type === 'message' ? entry.item.id : 'steps'))).toEqual(['u', 'a']);
  });
});

describe('a step', () => {
  it('runs, succeeds or fails; a stopped one counts as finished', () => {
    expect(stepStatus(step('a', 'browser_click', { done: false }))).toBe('running');
    expect(stepStatus(step('b', 'browser_click', { success: false }))).toBe('failed');
    expect(stepStatus(step('c', 'browser_click', { presentation: { status: 'error' } }))).toBe('failed');
    expect(stepStatus(step('d', 'browser_click', { done: false, presentation: { status: 'cancelled' } }))).toBe('ok');
    expect(stepStatus(step('e', 'browser_click'))).toBe('ok');
    expect(groupStatus([step('f', 'x'), step('g', 'y', { done: false })])).toBe('running');
    expect(groupStatus([step('f', 'x'), step('g', 'y', { success: false })])).toBe('failed');
  });

  it("is titled by the host, else by its tool's label", () => {
    expect(stepTitle(step('a', 'browser_click', { presentation: { title: 'Click Sign in' } }))).toBe('Click Sign in');
    expect(stepTitle(step('b', 'browser_read_page'))).toBe('Read page');
    expect(stepTitle(step('c', 'browser.navigate'))).toBe('Open page');
    expect(stepTitle(step('d', 'browser_pdf_save'))).toBe('Browser · pdf save');
    expect(stepTitle(step('e', 'memory_search'))).toBe('memory search');
  });
});

describe('a run of browser steps', () => {
  const run = [
    step('a', 'browser_navigate', { presentation: { url: 'https://www.opentable.com/', thumbnail: 'data:one' } }),
    step('b', 'browser_click', { presentation: { url: 'https://www.opentable.com/r/1' } }),
    step('c', 'browser_read_page', { done: false }),
  ];

  it("shows its last step's status, else what its steps add up to", () => {
    expect(stepsState(run)).toBe('running');
    expect(stepsState([run[0]!, run[1]!])).toBe('done');
    expect(stepsState([run[0]!, step('x', 'browser_click', { success: false })])).toBe('error');
    expect(stepsState([run[0]!, step('y', 'browser_click', { presentation: { status: 'cancelled' } })])).toBe(
      'cancelled',
    );
  });

  it('shows its newest picture and page', () => {
    expect(stepsPicture(run)).toBe('data:one');
    expect(stepsUrl(run)).toBe('https://www.opentable.com/r/1');
    expect(hostOf(stepsUrl(run))).toBe('opentable.com');
    expect(hostOf(undefined)).toBe('');
    expect(hostOf('not a url')).toBe('not a url');
  });
});

describe("a run's task report", () => {
  const report = (taskId: string): TaskReport => ({
    taskId,
    kind: 'browser',
    status: 'done',
    findings: [{ id: 'f1', fact: 'Open', url: 'https://a.test/' }],
  });
  const task = (id: string, taskId?: string) =>
    step(id, 'browser_task', taskId ? { presentation: { report: report(taskId) } } : {});

  it("is its latest task's, through that task's own steps", () => {
    expect(stepsReport([task('t'), step('t.1', 'browser_navigate')])).toBeUndefined();
    expect(stepsReport([task('t', 'one'), step('t.1', 'browser_navigate')])?.taskId).toBe('one');
    expect(stepsReport([task('t', 'one'), task('u', 'two')])?.taskId).toBe('two');
  });

  it('gives way to a newer task that has none yet', () => {
    expect(stepsReport([task('t', 'one'), step('t.1', 'browser_click'), task('u')])).toBeUndefined();
  });
});

describe("a reply's bubble", () => {
  it('is the typing dots until its first words show', () => {
    expect(replyBubble('', true)).toEqual({ text: '', dots: true });
    expect(replyBubble('  ', true).dots).toBe(true);
    expect(replyBubble('Booked', true)).toEqual({ text: 'Booked', dots: false });
    expect(replyBubble('', false).dots).toBe(false);
  });
});
